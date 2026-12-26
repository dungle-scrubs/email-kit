/**
 * An invented JMAP server for the tests: invented accounts and messages,
 * on 127.0.0.1, with a verbatim log of every method call it receives. It
 * serves only what the sessions use and changes state only on Email/set.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeEmail {
  readonly id: string;
  mailboxIds: Record<string, true>;
  keywords: Record<string, true>;
  readonly receivedAt: string;
  readonly messageId: string | null;
  readonly subject: string;
  readonly from: { readonly name: string; readonly email: string }[];
  readonly to: { readonly name: string | null; readonly email: string }[];
  readonly headers: { readonly name: string; readonly value: string }[];
  readonly plain: string | null;
  readonly html: string | null;
  readonly calendar: string | null;
}

export interface FakeMailbox {
  readonly id: string;
  readonly name: string;
  readonly role: string | null;
}

export const TOKEN = "invented-token";

export interface FakeServer {
  readonly sessionUrl: string;
  readonly emails: Map<string, FakeEmail>;
  /** Every method call received, verbatim. */
  readonly log: (readonly [string, Record<string, unknown>])[];
  /** Adds a message and pushes a state change to waiting clients. */
  deliver(email: FakeEmail): void;
  /** Forget the change history, so any older state cannot be calculated. */
  forgetHistory(): void;
  snapshot(): string;
  close(): Promise<void>;
}

interface Change {
  readonly state: number;
  readonly id: string;
  readonly kind: "created" | "updated" | "destroyed";
}

export function invented(id: string, overrides: Partial<FakeEmail> = {}): FakeEmail {
  return {
    calendar: null,
    from: [{ email: "sarah@example.test", name: "Sarah Example" }],
    headers: [
      {
        name: "Authentication-Results",
        value: " mx.example.test; dkim=pass; spf=pass; dmarc=pass",
      },
    ],
    html: null,
    id,
    keywords: {},
    mailboxIds: { inbox: true },
    messageId: `${id}@example.test`,
    plain: `Invented text of ${id}.`,
    receivedAt: "2026-12-20T10:00:00Z",
    subject: `Invented subject ${id}`,
    to: [{ email: "kevin@work.example", name: null }],
    ...overrides,
  };
}

function bodyStructure(email: FakeEmail): Record<string, unknown> {
  const parts: Record<string, unknown>[] = [];
  if (email.plain !== null)
    parts.push({ partId: "1", size: email.plain.length, type: "text/plain" });
  if (email.html !== null) parts.push({ partId: "2", size: email.html.length, type: "text/html" });
  if (email.calendar !== null) {
    parts.push({
      blobId: `cal-${email.id}`,
      partId: "3",
      size: email.calendar.length,
      type: "text/calendar",
    });
  }
  return { subParts: parts, type: "multipart/mixed" };
}

function raw(email: FakeEmail): string {
  const head = email.headers.map((h) => `${h.name}:${h.value}`).join("\r\n");
  return `${head}\r\nSubject: ${email.subject}\r\n\r\n${email.plain ?? ""}`;
}

export async function startFakeJmap(options: {
  readonly mailboxes?: readonly FakeMailbox[];
  readonly emails?: readonly FakeEmail[];
  readonly push?: boolean;
  /** How the push stream ends its lines; server-sent events allow all three. */
  readonly lineEnding?: "\n" | "\r\n" | "\r";
  /** Keep the push stream open after a state event instead of ending it. */
  readonly pushKeepsOpen?: boolean;
  /** Hold the push stream's headers this long before sending them. */
  readonly pushHeadersDelayMs?: number;
  /** Send the API's headers and part of its body, then never finish. */
  readonly stallApiBody?: boolean;
  /** Answer every Email/set update or destroy with this refusal, or with nothing for the id. */
  readonly refuseSet?: { readonly type: string } | "silent";
}): Promise<FakeServer> {
  const eol = options.lineEnding ?? "\n";
  const mailboxes = options.mailboxes ?? [
    { id: "inbox", name: "Inbox", role: "inbox" },
    { id: "archive", name: "Archive", role: "archive" },
    { id: "trash", name: "Trash", role: "trash" },
    { id: "junk", name: "Spam", role: "junk" },
  ];
  const emails = new Map<string, FakeEmail>((options.emails ?? []).map((e) => [e.id, e]));
  const log: (readonly [string, Record<string, unknown>])[] = [];
  let state = 1;
  let oldest = 1;
  const changes: Change[] = [];
  const waiting = new Set<ServerResponse>();
  let base = "";

  const push = () => {
    for (const res of waiting) {
      const event = `event: state${eol}data: {"@type":"StateChange","changed":{}}${eol}${eol}`;
      if (options.pushKeepsOpen === true) res.write(event);
      else res.end(event);
    }
    if (options.pushKeepsOpen !== true) waiting.clear();
  };
  const change = (id: string, kind: Change["kind"]) => {
    state += 1;
    changes.push({ id, kind, state });
  };

  const methods: Record<
    string,
    (args: Record<string, unknown>) => [string, Record<string, unknown>]
  > = {
    "Email/changes": (args) => {
      const since = Number(args.sinceState);
      if (!Number.isInteger(since) || since < oldest || since > state) {
        return ["error", { type: "cannotCalculateChanges" }];
      }
      const max = typeof args.maxChanges === "number" ? args.maxChanges : 500;
      const pending = changes.filter((c) => c.state > since);
      const page = pending.slice(0, max);
      const last = page.at(-1)?.state ?? since;
      const pick = (kind: Change["kind"]) => page.filter((c) => c.kind === kind).map((c) => c.id);
      return [
        "Email/changes",
        {
          created: pick("created"),
          destroyed: pick("destroyed"),
          hasMoreChanges: pending.length > page.length,
          newState: String(pending.length > page.length ? last : state),
          oldState: String(since),
          updated: pick("updated"),
        },
      ];
    },
    "Email/get": (args) => {
      const ids = Array.isArray(args.ids) ? (args.ids as string[]) : [...emails.keys()];
      const props = Array.isArray(args.properties) ? (args.properties as string[]) : null;
      const list = ids
        .map((id) => emails.get(id))
        .filter((e): e is FakeEmail => e !== undefined)
        .map((e) => {
          const full: Record<string, unknown> = {
            blobId: `blob-${e.id}`,
            bodyStructure: bodyStructure(e),
            bodyValues: {
              ...(e.plain !== null ? { "1": { value: e.plain } } : {}),
              ...(e.html !== null ? { "2": { value: e.html } } : {}),
            },
            from: e.from,
            headers: e.headers,
            htmlBody: e.html !== null ? [{ partId: "2" }] : [],
            id: e.id,
            keywords: e.keywords,
            mailboxIds: e.mailboxIds,
            messageId: e.messageId === null ? null : [e.messageId],
            receivedAt: e.receivedAt,
            size: raw(e).length,
            subject: e.subject,
            textBody: e.plain !== null ? [{ partId: "1" }] : [],
            to: e.to,
          };
          return props === null ? full : Object.fromEntries(props.map((p) => [p, full[p]]));
        });
      const notFound = ids.filter((id) => !emails.has(id));
      return ["Email/get", { accountId: "acc", list, notFound, state: String(state) }];
    },
    "Email/query": (args) => {
      const filter = (args.filter ?? {}) as { inMailbox?: string };
      const found = [...emails.values()]
        .filter((e) => filter.inMailbox === undefined || e.mailboxIds[filter.inMailbox])
        .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt))
        .map((e) => e.id);
      const position = typeof args.position === "number" ? args.position : 0;
      const limit = typeof args.limit === "number" ? args.limit : found.length;
      return ["Email/query", { ids: found.slice(position, position + limit), total: found.length }];
    },
    "Email/set": (args) => {
      // Entries, then objects: an id may be spelled "__proto__".
      const updated: [string, null][] = [];
      const notUpdated: [string, { type: string }][] = [];
      for (const [id, patch] of Object.entries(
        (args.update ?? {}) as Record<string, Record<string, unknown>>,
      )) {
        if (options.refuseSet === "silent") continue;
        if (options.refuseSet !== undefined) {
          notUpdated.push([id, { type: options.refuseSet.type }]);
          continue;
        }
        const email = emails.get(id);
        if (!email) {
          notUpdated.push([id, { type: "notFound" }]);
          continue;
        }
        for (const [key, value] of Object.entries(patch)) {
          const [field, name] = key.split("/");
          if (name === undefined || (field !== "keywords" && field !== "mailboxIds")) continue;
          const target = field === "keywords" ? email.keywords : email.mailboxIds;
          if (value === true) target[name] = true;
          else delete target[name];
        }
        updated.push([id, null]);
        change(id, "updated");
      }
      const destroyed: string[] = [];
      const notDestroyed: [string, { type: string }][] = [];
      for (const id of Array.isArray(args.destroy) ? (args.destroy as string[]) : []) {
        if (options.refuseSet === "silent") continue;
        if (options.refuseSet !== undefined) {
          notDestroyed.push([id, { type: options.refuseSet.type }]);
          continue;
        }
        if (!emails.delete(id)) {
          notDestroyed.push([id, { type: "notFound" }]);
          continue;
        }
        destroyed.push(id);
        change(id, "destroyed");
      }
      return [
        "Email/set",
        {
          destroyed,
          notDestroyed: Object.fromEntries(notDestroyed),
          notUpdated: Object.fromEntries(notUpdated),
          updated: Object.fromEntries(updated),
        },
      ];
    },
    "Mailbox/get": () => [
      "Mailbox/get",
      {
        list: mailboxes.map((m) => ({
          ...m,
          parentId: null,
          totalEmails: [...emails.values()].filter((e) => e.mailboxIds[m.id]).length,
          unreadEmails: [...emails.values()].filter((e) => e.mailboxIds[m.id] && !e.keywords.$seen)
            .length,
        })),
        state: "1",
      },
    ],
  };

  const authorized = (req: IncomingMessage) => req.headers.authorization === `Bearer ${TOKEN}`;

  const server = createServer((req, res) => {
    if (!authorized(req)) {
      res.writeHead(401).end();
      return;
    }
    const url = new URL(req.url ?? "/", base);
    if (url.pathname === "/session") {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          apiUrl: `${base}/api`,
          capabilities: { "urn:ietf:params:jmap:core": {}, "urn:ietf:params:jmap:mail": {} },
          downloadUrl: `${base}/download/{accountId}/{blobId}/{name}?type={type}`,
          eventSourceUrl:
            options.push === false
              ? undefined
              : `${base}/events?types={types}&closeafter={closeafter}&ping={ping}`,
          primaryAccounts: { "urn:ietf:params:jmap:mail": "acc" },
        }),
      );
      return;
    }
    if (url.pathname === "/api" && req.method === "POST" && options.stallApiBody === true) {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"methodResponses":[');
      return;
    }
    if (url.pathname === "/api" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk: Buffer) => {
        body += chunk.toString("utf8");
      });
      req.on("end", () => {
        const parsed = JSON.parse(body) as {
          methodCalls: [string, Record<string, unknown>, string][];
        };
        const methodResponses = parsed.methodCalls.map(([name, args, id]) => {
          log.push([name, args]);
          const handler = methods[name];
          const [answer, result] = handler ? handler(args) : ["error", { type: "unknownMethod" }];
          return [answer, result, id];
        });
        if (parsed.methodCalls.some(([n]) => n === "Email/set")) push();
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ methodResponses, sessionState: "1" }));
      });
      return;
    }
    if (url.pathname.startsWith("/download/")) {
      const blobId = decodeURIComponent(url.pathname.split("/")[3] ?? "");
      const id = blobId.replace(/^(blob|cal)-/, "");
      const email = emails.get(id);
      if (!email) {
        res.writeHead(404).end();
        return;
      }
      res.end(blobId.startsWith("cal-") ? (email.calendar ?? "") : raw(email));
      return;
    }
    if (url.pathname === "/events") {
      const answer = () => {
        if (res.destroyed) return;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.flushHeaders();
        waiting.add(res);
      };
      req.on("close", () => waiting.delete(res));
      setTimeout(answer, options.pushHeadersDelayMs ?? 0);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    close: () =>
      new Promise<void>((resolve) => {
        for (const res of waiting) res.end();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
    deliver(email) {
      emails.set(email.id, email);
      change(email.id, "created");
      push();
    },
    emails,
    forgetHistory() {
      oldest = state;
      changes.length = 0;
    },
    log,
    sessionUrl: `${base}/session`,
    snapshot: () => JSON.stringify([...emails.values()]),
  };
}
