/**
 * The one way a JMAP session talks to the server. Every request goes
 * through `call`, `download` or `events`, and each tells the session's
 * sink what it sends before sending it, so a job check reads the whole
 * record. The token is revealed only into the Authorization header.
 */

import type { JmapAccount, JmapCall, JmapCallSink } from "./account.ts";

export class JmapError extends Error {
  readonly code = "JMAP_ERROR";

  constructor(reason: string) {
    super(`jmap error: ${reason}`);
    this.name = "JmapError";
  }
}

export const MAIL = "urn:ietf:params:jmap:mail";
const CORE = "urn:ietf:params:jmap:core";

interface SessionResource {
  readonly accountId: string;
  readonly apiUrl: string;
  readonly downloadUrl: string;
  readonly eventSourceUrl: string | null;
}

export type MethodCall = readonly [name: string, args: Record<string, unknown>, callId: string];
export type MethodResponse = readonly [name: string, args: Record<string, unknown>, callId: string];

export interface Transport {
  readonly accountId: string;
  call(calls: readonly MethodCall[]): Promise<readonly MethodResponse[]>;
  download(blobId: string, type: string): Promise<Buffer | null>;
  /** Resolves true on the first state event, false at the deadline. */
  events(types: readonly string[], deadlineMs: number): Promise<boolean>;
  close(): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** What the record keeps for a listed id that is not a string; no law takes it for an id. */
const NOT_AN_ID = "(not an id)";

/** The ids a list argument names. An entry that is not a string is kept as a mark, not dropped. */
function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.map((v) => (typeof v === "string" ? v : NOT_AN_ID)) : [];
}

/** What the sink hears for one method call. */
export function recordCall(name: string, args: Record<string, unknown>): JmapCall {
  const ids = [...strings(args.ids), ...strings(args.destroy)];
  const patch: [string, string, true | null | "other"][] = [];
  if (isRecord(args.update)) {
    for (const [id, changes] of Object.entries(args.update)) {
      ids.push(id);
      if (!isRecord(changes)) continue;
      for (const [key, value] of Object.entries(changes)) {
        patch.push([id, key, value === true || value === null ? value : "other"]);
      }
    }
  }
  if (isRecord(args.create)) ids.push(...Object.keys(args.create));
  return { args: Object.keys(args).sort(), ids, kind: "method", name, patch };
}

function fill(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(/\{([a-zA-Z]+)\}/g, (_, name: string) =>
    encodeURIComponent(values[name] ?? ""),
  );
}

function parseSession(body: unknown): SessionResource {
  if (!isRecord(body) || typeof body.apiUrl !== "string" || typeof body.downloadUrl !== "string") {
    throw new JmapError("the session resource has no apiUrl or downloadUrl");
  }
  const primary = isRecord(body.primaryAccounts) ? body.primaryAccounts[MAIL] : undefined;
  if (typeof primary !== "string") throw new JmapError("the session names no mail account");
  if (!isRecord(body.capabilities) || !isRecord(body.capabilities[CORE])) {
    throw new JmapError("the session lacks the core capability");
  }
  return {
    accountId: primary,
    apiUrl: body.apiUrl,
    downloadUrl: body.downloadUrl,
    eventSourceUrl: typeof body.eventSourceUrl === "string" ? body.eventSourceUrl : null,
  };
}

export async function openTransport(
  account: JmapAccount,
  sink: JmapCallSink,
  timeoutMs: number,
): Promise<Transport> {
  const open = new Set<AbortController>();
  const headers = (): Record<string, string> => ({
    authorization: `Bearer ${account.token.reveal()}`,
  });
  // One clock covers the whole exchange, body included: the read runs
  // before the timer is cleared, and the abort also stops a body read.
  const exchange = async <T>(
    url: string,
    init: RequestInit,
    read: (response: Response) => Promise<T>,
    deadlineMs = timeoutMs,
  ): Promise<T> => {
    const controller = new AbortController();
    open.add(controller);
    const timer = setTimeout(() => controller.abort(), deadlineMs);
    try {
      return await read(await fetch(url, { ...init, signal: controller.signal }));
    } finally {
      clearTimeout(timer);
      open.delete(controller);
    }
  };

  const session = await exchange(account.sessionUrl, { headers: headers() }, async (response) => {
    if (!response.ok) throw new JmapError(`the session request answered ${response.status}`);
    return parseSession(await response.json());
  });

  return {
    accountId: session.accountId,
    async call(calls) {
      for (const [name, args] of calls) sink(recordCall(name, args));
      const body = await exchange(
        session.apiUrl,
        {
          body: JSON.stringify({ methodCalls: calls, using: [CORE, MAIL] }),
          headers: { ...headers(), "content-type": "application/json" },
          method: "POST",
        },
        async (response): Promise<unknown> => {
          if (!response.ok) throw new JmapError(`the API answered ${response.status}`);
          return response.json();
        },
      );
      if (!isRecord(body) || !Array.isArray(body.methodResponses)) {
        throw new JmapError("the API answer has no methodResponses");
      }
      return body.methodResponses.map((entry): MethodResponse => {
        if (!Array.isArray(entry) || typeof entry[0] !== "string" || !isRecord(entry[1])) {
          throw new JmapError("a method response is malformed");
        }
        if (entry[0] === "error") {
          throw new JmapError(`method error ${String(entry[1].type ?? "unknown")}`);
        }
        return [entry[0], entry[1], String(entry[2] ?? "")];
      });
    },
    async download(blobId, type) {
      sink({ kind: "download" });
      const url = fill(session.downloadUrl, {
        accountId: session.accountId,
        blobId,
        name: "message",
        type,
      });
      return exchange(url, { headers: headers() }, async (response) => {
        if (response.status === 404) return null;
        if (!response.ok) throw new JmapError(`a download answered ${response.status}`);
        return Buffer.from(await response.arrayBuffer());
      });
    },
    async events(types, deadlineMs) {
      if (session.eventSourceUrl === null) throw new JmapError("the server offers no push");
      sink({ kind: "eventsource" });
      const url = fill(session.eventSourceUrl, {
        closeafter: "state",
        ping: "0",
        types: types.join(","),
      });
      // closeafter=state: the server ends the response after one state
      // event. One clock covers the handshake and the stream; when it runs
      // out the abort rejects the pending read.
      try {
        return await exchange(
          url,
          { headers: { ...headers(), accept: "text/event-stream" } },
          async (response) => {
            if (!response.ok || response.body === null) {
              throw new JmapError(`the push stream answered ${response.status}`);
            }
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let text = "";
            try {
              for (;;) {
                const next = await reader.read();
                if (!next.done) text += decoder.decode(next.value, { stream: true });
                // Server-sent events end a line with CRLF, LF or CR alone.
                const lines = text.replace(/\r\n?/g, "\n");
                const sawState = /^event: ?state$/m.test(lines);
                if (next.done) return sawState;
                if (sawState && /\n\n/.test(lines)) return true;
              }
            } finally {
              await reader.cancel().catch(() => {});
            }
          },
          deadlineMs,
        );
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") return false;
        throw error;
      }
    },
    close() {
      for (const controller of open) controller.abort();
      open.clear();
    },
  };
}
