/**
 * The one way a JMAP session talks to the server. Every request goes
 * through `call`, `submit`, `upload`, `download` or `events`, and each
 * tells the session's sink what it sends before sending it, so a job check
 * reads the whole record; the request for the session itself is not told.
 * The token is revealed only into the Authorization header.
 */

import type { JmapAccount, JmapCall, JmapCallSink } from "./account.ts";

export class JmapError extends Error {
  readonly code = "JMAP_ERROR";

  readonly status?: number;
  readonly type?: string;

  constructor(reason: string, status?: number, type?: string) {
    super(`jmap error: ${reason}`);
    this.name = "JmapError";
    this.status = status;
    this.type = type;
  }
}

export const MAIL = "urn:ietf:params:jmap:mail";
export const SUBMISSION = "urn:ietf:params:jmap:submission";
const CORE = "urn:ietf:params:jmap:core";

interface SessionResource {
  readonly accountId: string;
  readonly apiUrl: string;
  readonly downloadUrl: string;
  readonly eventSourceUrl: string | null;
  /** The most ids one `/get` may ask for; null when the server names no limit. */
  readonly maxObjectsInGet: number | null;
  readonly maxSizeUpload: number | null;
  readonly maxSizeAttachmentsPerEmail: number | null;
  readonly maySubmit: boolean;
  readonly maxSizeRequest: number | null;
  readonly uploadUrl: string | null;
}

export type MethodCall = readonly [name: string, args: Record<string, unknown>, callId: string];
export type MethodResponse = readonly [name: string, args: Record<string, unknown>, callId: string];

/**
 * What became of a request whose loss matters. `refused`: JMAP itself
 * turned the whole request down before it ran any of it. `unknown`:
 * anything else, a bare status or a redirect included, which can come from
 * a proxy after the server did all of it.
 */
export type SubmitAnswer =
  /** Every method's answer in order, a method's `error` included. */
  | { readonly kind: "answered"; readonly responses: readonly MethodResponse[] }
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "unknown" };

export interface Transport {
  readonly accountId: string;
  /** The most ids one `/get` may ask for; null when the server names no limit. */
  readonly maxObjectsInGet: number | null;
  readonly maxSizeUpload: number | null;
  readonly maxSizeAttachmentsPerEmail: number | null;
  readonly maySubmit: boolean;
  call(calls: readonly MethodCall[]): Promise<readonly MethodResponse[]>;
  download(blobId: string, type: string): Promise<Buffer | null>;
  /**
   * Resolves true on the first state event, false at the deadline or when the
   * server ends the stream before one. A server may greet each stream with the
   * state it is in: that counts when it differs from the last state this
   * transport heard, so the first greeting always does. One wait at a time:
   * a second one is refused, since two could not tell whose state came last.
   */
  events(types: readonly string[], deadlineMs: number): Promise<boolean>;
  /** Only preparation can throw. Once sent, a lost answer is unknown. */
  submit(
    calls: readonly MethodCall[],
    beforeSubmit?: () => Promise<string | null>,
  ): Promise<SubmitAnswer>;
  /** Stores bytes at the server and resolves with their blob id. */
  upload(bytes: Uint8Array, type: string, deadlineMs: number): Promise<string>;
  close(): void;
}

/** The problem types that say a request was turned down before it ran (RFC 8620 section 3.6.1). */
const NOT_RUN = /^urn:ietf:params:jmap:error:(limit|notJSON|notRequest|unknownCapability)$/;

/** The blank line that ends a server-sent event; a line ends with CRLF, LF or CR alone. */
const EVENT_END = /(?:\r\n|\n|\r(?!\n)){2}/;

/** What a server-sent event's lines give one field. */
function fieldOf(block: string, name: "data" | "event"): string[] {
  return block
    .split(/\r\n|\n|\r/)
    .filter((line) => line === name || line.startsWith(`${name}:`))
    .map((line) => line.slice(name.length + 1).replace(/^ /, ""));
}

/**
 * The account's states in a push event by type, or null when it cannot be read.
 * Fastmail marks the event it greets a new stream with as `connect`.
 */
function pushedStates(
  data: string,
  accountId: string,
): { readonly greeting: boolean; readonly states: Readonly<Record<string, unknown>> } | null {
  let event: unknown;
  try {
    event = JSON.parse(data);
  } catch {
    return null;
  }
  if (!isRecord(event) || !isRecord(event.changed)) return null;
  const states = event.changed[accountId];
  return { greeting: event.type === "connect", states: isRecord(states) ? states : {} };
}

const ERROR_TYPES = new Set([
  "accountNotFound",
  "accountNotSupportedByMethod",
  "accountReadOnly",
  "forbidden",
  "invalidArguments",
  "invalidResultReference",
  "requestTooLarge",
  "serverFail",
  "serverPartialFail",
  "serverUnavailable",
  "stateMismatch",
  "unknownMethod",
  "cannotCalculateChanges",
  "tooManyChanges",
  "unsupportedFilter",
  "unsupportedSort",
  "anchorNotFound",
]);

function errorType(type: unknown): string | undefined {
  if (type === "urn:ietf:params:jmap:error:limit") return "request-limit";
  return typeof type === "string" && ERROR_TYPES.has(type) ? type : undefined;
}

async function httpError(response: Response, operation: string): Promise<JmapError> {
  const body: unknown = await response.json().catch(() => null);
  return new JmapError(
    `${operation} answered ${response.status}`,
    response.status,
    isRecord(body) ? errorType(body.type) : undefined,
  );
}

function byteLimit(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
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
export function recordCall(name: string, args: Record<string, unknown>, request = 1): JmapCall {
  const ids = [
    ...strings(args.ids),
    ...strings(args.destroy),
    ...strings(args.onSuccessDestroyEmail),
  ];
  const patch: [string, string, true | null | "other"][] = [];
  for (const update of [args.update, args.onSuccessUpdateEmail]) {
    if (!isRecord(update)) continue;
    for (const [id, changes] of Object.entries(update)) {
      ids.push(id);
      if (!isRecord(changes)) continue;
      for (const [key, value] of Object.entries(changes)) {
        patch.push([id, key, value === true || value === null ? value : "other"]);
      }
    }
  }
  const made: [string, string[]][] = [];
  if (isRecord(args.create)) {
    for (const [id, record] of Object.entries(args.create)) {
      ids.push(id);
      made.push([id, isRecord(record) ? Object.keys(record).sort() : []]);
      // The message a submission sends, so a law can tell which one it is.
      if (isRecord(record) && "emailId" in record) ids.push(...strings([record.emailId]));
    }
  }
  return { args: Object.keys(args).sort(), ids, kind: "method", made, name, patch, request };
}

function fill(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(/\{([a-zA-Z]+)\}/g, (_, name: string) =>
    encodeURIComponent(values[name] ?? ""),
  );
}

/** Whether a request to this address uses TLS, read as `fetch` reads it. */
function isTls(address: string): boolean {
  return URL.canParse(address) && new URL(address).protocol === "https:";
}

/** An address a server may leave out; one spelled as empty text is left out too. */
function optionalUrl(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/** The most redirects one request follows. */
const MAX_REDIRECTS = 5;

/**
 * A GET that follows redirects itself, as `fetch` does, but never from TLS
 * to an address without it. The token stays with the origin it was sent to.
 */
async function get(
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<Response> {
  let from = new URL(url);
  let sent = headers;
  for (let followed = 0; ; followed += 1) {
    const response = await fetch(from.href, {
      headers: sent,
      redirect: "manual",
      signal,
    });
    const location = response.headers.get("location");
    if (![301, 302, 303, 307, 308].includes(response.status) || location === null) return response;
    await response.body?.cancel();
    if (followed === MAX_REDIRECTS) throw new JmapError("a request was redirected too often");
    const to = new URL(location, from);
    if (from.protocol === "https:" && to.protocol !== "https:") {
      throw new JmapError("a request was redirected to an address without TLS");
    }
    if (to.origin !== from.origin) {
      const { authorization: _, ...rest } = sent;
      sent = rest;
    }
    from = to;
  }
}

/** Reads the session. When it was asked for over TLS, every address it names must use TLS. */
function parseSession(body: unknown, sessionUrl: string): SessionResource {
  if (!isRecord(body) || typeof body.apiUrl !== "string" || typeof body.downloadUrl !== "string") {
    throw new JmapError("the session resource has no apiUrl or downloadUrl");
  }
  const eventSourceUrl = optionalUrl(body.eventSourceUrl);
  const uploadUrl = optionalUrl(body.uploadUrl);
  const addresses = [body.apiUrl, body.downloadUrl, eventSourceUrl, uploadUrl];
  if (isTls(sessionUrl) && addresses.some((address) => address !== null && !isTls(address))) {
    throw new JmapError("the session names an address without TLS");
  }
  const primary = isRecord(body.primaryAccounts) ? body.primaryAccounts[MAIL] : undefined;
  if (typeof primary !== "string") throw new JmapError("the session names no mail account");
  if (!isRecord(body.capabilities) || !isRecord(body.capabilities[CORE])) {
    throw new JmapError("the session lacks the core capability");
  }
  // RFC 8620 section 2: what an account may do is in its own capabilities;
  // `primaryAccounts` only names a default.
  const accounts = isRecord(body.accounts) ? body.accounts : {};
  const own = Object.hasOwn(accounts, primary) ? accounts[primary] : undefined;
  const able = isRecord(own) ? own.accountCapabilities : undefined;
  const { maxObjectsInGet, maxSizeRequest, maxSizeUpload } = body.capabilities[CORE];
  const mail = isRecord(able) ? able[MAIL] : undefined;
  return {
    accountId: primary,
    apiUrl: body.apiUrl,
    downloadUrl: body.downloadUrl,
    eventSourceUrl,
    maxObjectsInGet:
      typeof maxObjectsInGet === "number" &&
      Number.isSafeInteger(maxObjectsInGet) &&
      maxObjectsInGet > 0
        ? maxObjectsInGet
        : null,
    maxSizeRequest: byteLimit(maxSizeRequest),
    maxSizeUpload: byteLimit(maxSizeUpload),
    maxSizeAttachmentsPerEmail: isRecord(mail) ? byteLimit(mail.maxSizeAttachmentsPerEmail) : null,
    maySubmit:
      isRecord(body.capabilities[MAIL]) &&
      isRecord(body.capabilities[SUBMISSION]) &&
      isRecord(mail) &&
      isRecord(able) &&
      isRecord(able[SUBMISSION]),
    uploadUrl,
  };
}

/** The method answers of an API body, each as it came; throws when it is not one. */
function responsesOf(body: unknown): readonly unknown[] {
  if (!isRecord(body) || !Array.isArray(body.methodResponses)) {
    throw new JmapError("the API answer has no methodResponses");
  }
  return body.methodResponses;
}

function parseResponse(entry: unknown): MethodResponse {
  if (!Array.isArray(entry) || typeof entry[0] !== "string" || !isRecord(entry[1])) {
    throw new JmapError("a method response is malformed");
  }
  return [entry[0], entry[1], String(entry[2] ?? "")];
}

/** The same, for an answer that must say which call it answers. */
function parseMatched(entry: unknown): MethodResponse {
  if (!Array.isArray(entry) || typeof entry[2] !== "string") {
    throw new JmapError("a method response names no call");
  }
  return parseResponse(entry);
}

export async function openTransport(
  account: JmapAccount,
  sink: JmapCallSink,
  timeoutMs: number,
  /** What the session's calls need beyond mail. */
  capabilities: readonly string[] = [],
): Promise<Transport> {
  const open = new Set<AbortController>();
  /** The last state heard over push, by type; empty before the first. */
  const heard = new Map<string, unknown>();
  let listening = false;
  const headers = (): Record<string, string> => ({
    authorization: `Bearer ${account.token.reveal()}`,
  });
  // One clock covers the whole exchange, body included: the read runs
  // before the timer is cleared, and the abort also stops a body read.
  const exchange = async <T>(
    url: string,
    init: {
      readonly headers: Record<string, string>;
      readonly post?: string | Uint8Array<ArrayBuffer>;
    },
    read: (response: Response) => Promise<T>,
    deadlineMs = timeoutMs,
  ): Promise<T> => {
    const controller = new AbortController();
    open.add(controller);
    const timer = setTimeout(() => controller.abort(), deadlineMs);
    try {
      const { signal } = controller;
      // Only a GET follows a redirect: a second POST could repeat the calls or
      // carry a message to an address without TLS.
      const response =
        init.post === undefined
          ? await get(url, init.headers, signal)
          : await fetch(url, {
              body: init.post,
              headers: init.headers,
              method: "POST",
              redirect: "error",
              signal,
            });
      return await read(response);
    } finally {
      clearTimeout(timer);
      open.delete(controller);
    }
  };

  const session = await exchange(account.sessionUrl, { headers: headers() }, async (response) => {
    if (!response.ok) throw await httpError(response, "the session request");
    return parseSession(await response.json(), account.sessionUrl);
  });

  const using = [CORE, MAIL, ...capabilities];
  let requests = 0;
  const serialize = (calls: readonly MethodCall[]) => JSON.stringify({ methodCalls: calls, using });
  const post = <T>(
    calls: readonly MethodCall[],
    read: (response: Response) => Promise<T>,
    body = serialize(calls),
  ): Promise<T> => {
    requests += 1;
    for (const [name, args] of calls) sink(recordCall(name, args, requests));
    return exchange(
      session.apiUrl,
      {
        headers: { ...headers(), "content-type": "application/json" },
        post: body,
      },
      read,
    );
  };

  return {
    accountId: session.accountId,
    maxObjectsInGet: session.maxObjectsInGet,
    maxSizeAttachmentsPerEmail: session.maxSizeAttachmentsPerEmail,
    maxSizeUpload: session.maxSizeUpload,
    maySubmit: session.maySubmit,
    async call(calls) {
      const body = await post(calls, async (response): Promise<unknown> => {
        if (!response.ok) throw await httpError(response, "the API");
        return response.json();
      });
      return responsesOf(body).map((entry) => {
        const response = parseResponse(entry);
        if (response[0] === "error") {
          const type = errorType(response[1].type);
          throw new JmapError(`method error ${type ?? "unknown"}`, undefined, type);
        }
        return response;
      });
    },
    async submit(calls, beforeSubmit) {
      const payload = serialize(calls);
      if (session.maxSizeRequest !== null && Buffer.byteLength(payload) > session.maxSizeRequest) {
        return { kind: "refused", reason: "request-limit" };
      }
      if (beforeSubmit !== undefined) {
        const reason = await beforeSubmit();
        if (reason !== null) return { kind: "refused", reason };
      }
      try {
        return await post(
          calls,
          async (response): Promise<SubmitAnswer> => {
            const body: unknown = await response.json();
            if (response.ok) {
              return { kind: "answered", responses: responsesOf(body).map(parseMatched) };
            }
            const turnedDown = response.status >= 400 && response.status < 500;
            const problem =
              turnedDown && isRecord(body) && typeof body.type === "string"
                ? NOT_RUN.exec(body.type)?.[1]
                : undefined;
            return problem === undefined
              ? { kind: "unknown" }
              : { kind: "refused", reason: problem };
          },
          payload,
        );
      } catch {
        return { kind: "unknown" };
      }
    },
    async upload(bytes, type, deadlineMs) {
      if (session.uploadUrl === null) throw new JmapError("the server takes no uploads");
      sink({ kind: "upload" });
      return exchange(
        fill(session.uploadUrl, { accountId: session.accountId }),
        {
          headers: { ...headers(), "content-type": type },
          post: new Uint8Array(bytes),
        },
        async (response) => {
          if (!response.ok) throw await httpError(response, "an upload");
          const stored: unknown = await response.json();
          if (!isRecord(stored) || typeof stored.blobId !== "string") {
            throw new JmapError("an upload answer names no blob");
          }
          if (stored.accountId !== session.accountId) {
            throw new JmapError("an upload went to another account");
          }
          if (stored.size !== bytes.length) throw new JmapError("an upload arrived incomplete");
          return stored.blobId;
        },
        deadlineMs,
      );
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
      if (listening) throw new JmapError("a wait for changes is already open");
      const url = fill(session.eventSourceUrl, {
        closeafter: "state",
        ping: "0",
        types: types.join(","),
      });
      const isChange = (block: string): boolean => {
        const data = fieldOf(block, "data").join("\n");
        // An event without data is none: a client does not act on it.
        if (data === "" || fieldOf(block, "event").at(-1) !== "state") return false;
        const pushed = pushedStates(data, session.accountId);
        if (pushed === null) return true;
        const named = types.filter((type) => Object.hasOwn(pushed.states, type));
        const news = named.some((type) => heard.get(type) !== pushed.states[type]);
        for (const type of named) heard.set(type, pushed.states[type]);
        return !pushed.greeting || news;
      };
      // closeafter=state: the server ends the response after one change, which
      // brings it through a proxy that holds a response back until its end.
      // One clock covers the handshake and the stream; when it runs out the
      // abort rejects the pending read.
      listening = true;
      try {
        sink({ kind: "eventsource" });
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
                // An event the stream ends in the middle of does not count.
                if (next.done) return false;
                text += decoder.decode(next.value, { stream: true });
                for (let end = EVENT_END.exec(text); end !== null; end = EVENT_END.exec(text)) {
                  const block = text.slice(0, end.index);
                  text = text.slice(end.index + end[0].length);
                  if (isChange(block)) return true;
                }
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
      } finally {
        listening = false;
      }
    },
    close() {
      for (const controller of open) controller.abort();
      open.clear();
    },
  };
}
