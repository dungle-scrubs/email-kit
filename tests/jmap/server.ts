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
/** The one token that may submit mail; the session tells `TOKEN` nothing of submission. */
export const SEND_TOKEN = "invented-send-token";

/** One message the server took for delivery, as it was made. */
export interface FakeSubmission {
  readonly email: Record<string, unknown>;
  readonly emailId: string;
  readonly identityId: string;
}

export interface FakeServer {
  readonly sessionUrl: string;
  readonly emails: Map<string, FakeEmail>;
  /** Every method call received, verbatim. */
  readonly log: (readonly [string, Record<string, unknown>])[];
  /** Every message submitted for delivery. */
  readonly submissions: FakeSubmission[];
  /** Uploaded files by blob id. */
  readonly blobs: Map<string, { readonly bytes: Buffer; readonly type: string }>;
  /** Adds a message and pushes a state change to waiting clients. */
  deliver(email: FakeEmail): void;
  /** Adds a message while no client hears of it. */
  deliverUnheard(email: FakeEmail): void;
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
  /** Send the current state as each push stream opens and leave it open, as Fastmail does. */
  readonly pushGreets?: boolean;
  /** Hold the push stream's headers this long before sending them. */
  readonly pushHeadersDelayMs?: number;
  /** Send the API's headers and part of its body, then never finish. */
  readonly stallApiBody?: boolean;
  /** Take a send and all it does, then never finish the answer. */
  readonly stallSendAnswer?: boolean;
  /** The most ids one Email/get may ask for, told in the session and held to. */
  readonly maxObjectsInGet?: number;
  readonly httpFailure?: {
    readonly path: "/session" | "/api" | "/upload/acc/";
    readonly status: number;
    readonly type: string;
  };
  readonly malformedAccountCapability?: "mail" | "submission";
  readonly identityError?: string;
  readonly maxSizeRequest?: number;
  readonly maxSizeUpload?: number;
  readonly maxSizeAttachmentsPerEmail?: number;
  readonly onSubmit?: (body: string) => void;
  /** Always say there are more changes: from the same state, or from one further on. */
  readonly endlessChanges?: "moving" | "stuck";
  /** Answer every Email/set update or destroy with this refusal, or with nothing for the id. */
  readonly refuseSet?: { readonly type: string } | "silent";
  /** The addresses the send token may send as; one invented address by default. */
  readonly identities?: readonly {
    readonly id: string;
    readonly email: string;
    readonly name?: string;
  }[];
  /**
   * What goes wrong with a send: a refusal of the message or of its
   * submission, a method error, an HTTP status before or after everything
   * ran, with or without a JMAP problem, a redirect or a cut connection
   * after everything ran, a file cut short or stored elsewhere, or a copy
   * that could not be moved.
   */
  readonly sendFault?:
    | { readonly at: "message" | "method" | "submission"; readonly type: string }
    | {
        readonly at: "http";
        readonly status: number;
        readonly problem?: string;
        readonly after?: boolean;
      }
    | {
        readonly at:
          | "answer"
          | "filing"
          | "redirect"
          | "upload"
          | "upload-account"
          | "upload-limit";
      };
  /** Changes what a send is answered, after everything ran. */
  readonly rewriteAnswer?: (responses: unknown[]) => unknown[];
}): Promise<FakeServer> {
  const fault = options.sendFault;
  const identities = options.identities ?? [{ email: "kevin@work.example", id: "id-own" }];
  const submissions: FakeSubmission[] = [];
  const blobs = new Map<string, { readonly bytes: Buffer; readonly type: string }>();
  /** The messages made here, as they were asked for, and the ids given in the request under way. */
  const made = new Map<string, Record<string, unknown>>();
  let created: Record<string, string> = {};
  /** The capabilities the request under way asked for. */
  let using: readonly string[] = [];
  const eol = options.lineEnding ?? "\n";
  const mailboxes = options.mailboxes ?? [
    { id: "inbox", name: "Inbox", role: "inbox" },
    { id: "archive", name: "Archive", role: "archive" },
    { id: "trash", name: "Trash", role: "trash" },
    { id: "junk", name: "Spam", role: "junk" },
    { id: "drafts", name: "Drafts", role: "drafts" },
    { id: "sent", name: "Sent", role: "sent" },
  ];
  const emails = new Map<string, FakeEmail>((options.emails ?? []).map((e) => [e.id, e]));
  const log: (readonly [string, Record<string, unknown>])[] = [];
  let state = 1;
  let oldest = 1;
  const changes: Change[] = [];
  const waiting = new Set<ServerResponse>();
  let base = "";

  // Fastmail names the types in no fixed order.
  let greetings = 0;
  const stateEvent = (type: "change" | "connect") => {
    const states = [
      ["Email", String(state)],
      ["Mailbox", "7"],
    ];
    if (type === "connect" && ++greetings % 2 === 0) states.reverse();
    const changed = { acc: Object.fromEntries(states) };
    const data = JSON.stringify({ "@type": "StateChange", changed, type });
    return `event: state${eol}data: ${data}${eol}${eol}`;
  };
  const push = () => {
    for (const res of waiting) {
      const event = stateEvent("change");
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
      if (options.endlessChanges !== undefined) {
        const newState = String(options.endlessChanges === "stuck" ? since : since + 1);
        return ["Email/changes", { hasMoreChanges: true, newState }];
      }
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
      if (ids.length > (options.maxObjectsInGet ?? ids.length)) {
        return ["error", { type: "requestTooLarge" }];
      }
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
      const madeNow: [string, { id: string }][] = [];
      const notCreated: [string, { type: string }][] = [];
      for (const [key, email] of Object.entries(
        (args.create ?? {}) as Record<string, Record<string, unknown>>,
      )) {
        if (fault?.at === "message") {
          notCreated.push([key, { type: fault.type }]);
          continue;
        }
        const files = (email.attachments ?? []) as { blobId: string }[];
        if (files.some(({ blobId }) => !blobs.has(blobId))) {
          notCreated.push([key, { type: "blobNotFound" }]);
          continue;
        }
        const id = `made-${made.size + 1}`;
        made.set(id, email);
        created[key] = id;
        emails.set(
          id,
          invented(id, {
            keywords: { ...(email.keywords as Record<string, true>) },
            mailboxIds: { ...(email.mailboxIds as Record<string, true>) },
            messageId: (email.messageId as string[])[0] ?? null,
            subject: String(email.subject),
          }),
        );
        madeNow.push([key, { id }]);
        change(id, "created");
      }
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
          accountId: "acc",
          created: Object.fromEntries(madeNow),
          destroyed,
          notCreated: Object.fromEntries(notCreated),
          notDestroyed: Object.fromEntries(notDestroyed),
          notUpdated: Object.fromEntries(notUpdated),
          updated: Object.fromEntries(updated),
        },
      ];
    },
    "EmailSubmission/set": (args) => {
      if (fault?.at === "method") return ["error", { type: fault.type }];
      const [[key, asked] = ["", { emailId: "", identityId: "" }]] = Object.entries(
        args.create as Record<string, { emailId: string; identityId: string }>,
      );
      // Only "#" and a creation id names a message made in the same request.
      const emailId = asked.emailId.startsWith("#") ? created[asked.emailId.slice(1)] : undefined;
      const email = emailId === undefined ? undefined : made.get(emailId);
      const refused =
        fault?.at === "submission"
          ? fault.type
          : email === undefined || !identities.some(({ id }) => id === asked.identityId)
            ? "invalidProperties"
            : null;
      if (refused !== null || emailId === undefined || email === undefined) {
        return [
          "EmailSubmission/set",
          { accountId: "acc", created: null, notCreated: { [key]: { type: refused } } },
        ];
      }
      submissions.push({ email, emailId, identityId: asked.identityId });
      return [
        "EmailSubmission/set",
        { accountId: "acc", created: { [key]: { id: `sub-${submissions.length}` } } },
      ];
    },
    "Identity/get": () =>
      options.identityError
        ? ["error", { type: options.identityError }]
        : ["Identity/get", { list: identities }],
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

  const maySend = (req: IncomingMessage) => req.headers.authorization === `Bearer ${SEND_TOKEN}`;
  const authorized = (req: IncomingMessage) =>
    maySend(req) || req.headers.authorization === `Bearer ${TOKEN}`;

  /** The implicit Email/set a submission that worked makes, or null when it made none. */
  const fileSent = (args: Record<string, unknown>): Record<string, unknown> | null => {
    const id = submissions.at(-1)?.emailId;
    if (id === undefined) return null;
    if (fault?.at === "filing") {
      return { accountId: "acc", notUpdated: { [id]: { type: "serverFail" } } };
    }
    const updates = args.onSuccessUpdateEmail as
      | Record<string, Record<string, unknown>>
      | undefined;
    const patch = updates?.["#send"];
    const destroys = args.onSuccessDestroyEmail as readonly string[] | undefined;
    const set = methods["Email/set"];
    if (patch !== undefined) return set?.({ update: { [id]: patch } })[1] ?? null;
    return destroys?.includes("#send") ? (set?.({ destroy: [id] })[1] ?? null) : null;
  };

  const server = createServer((req, res) => {
    if (!authorized(req)) {
      res.writeHead(401).end();
      return;
    }
    const url = new URL(req.url ?? "/", base);
    const failure = options.httpFailure;
    if (failure?.path === url.pathname) {
      res.writeHead(failure.status, { "content-type": "application/problem+json" });
      res.end(JSON.stringify({ type: failure.type, detail: "sender@example.test" }));
      return;
    }
    if (url.pathname === "/session") {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          accounts: {
            acc: {
              accountCapabilities: {
                "urn:ietf:params:jmap:mail":
                  options.malformedAccountCapability === "mail"
                    ? []
                    : {
                        maxSizeAttachmentsPerEmail: options.maxSizeAttachmentsPerEmail,
                      },
                ...(maySend(req)
                  ? {
                      "urn:ietf:params:jmap:submission":
                        options.malformedAccountCapability === "submission" ? "bad" : {},
                    }
                  : {}),
              },
            },
          },
          apiUrl: `${base}/api`,
          capabilities: {
            "urn:ietf:params:jmap:core": {
              maxObjectsInGet: options.maxObjectsInGet,
              maxSizeRequest: options.maxSizeRequest,
              maxSizeUpload: options.maxSizeUpload,
            },
            "urn:ietf:params:jmap:mail": {},
            ...(maySend(req) ? { "urn:ietf:params:jmap:submission": {} } : {}),
          },
          downloadUrl: `${base}/download/{accountId}/{blobId}/{name}?type={type}`,
          eventSourceUrl:
            options.push === false
              ? undefined
              : `${base}/events?types={types}&closeafter={closeafter}&ping={ping}`,
          primaryAccounts: { "urn:ietf:params:jmap:mail": "acc" },
          uploadUrl: `${base}/upload/{accountId}/`,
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
          using: string[];
        };
        const sends = parsed.methodCalls.some(([name]) => name === "EmailSubmission/set");
        if (sends) options.onSubmit?.(body);
        const answerStatus = () => {
          if (fault?.at !== "http") return;
          res.writeHead(fault.status, { "content-type": "application/problem+json" });
          res.end(fault.problem === undefined ? "" : JSON.stringify({ type: fault.problem }));
        };
        if (sends && fault?.at === "http" && fault.after !== true) {
          answerStatus();
          return;
        }
        created = {};
        using = parsed.using;
        const methodResponses = parsed.methodCalls.flatMap(([name, args, id]) => {
          log.push([name, args]);
          const handler =
            /^(EmailSubmission|Identity)\//.test(name) &&
            !(maySend(req) && using.includes("urn:ietf:params:jmap:submission"))
              ? undefined
              : methods[name];
          const before = submissions.length;
          const [answer, result] = handler ? handler(args) : ["error", { type: "unknownMethod" }];
          const filed = submissions.length > before ? fileSent(args) : null;
          return [[answer, result, id], ...(filed === null ? [] : [["Email/set", filed, id]])];
        });
        if (sends && options.stallSendAnswer === true) {
          res.writeHead(200, { "content-type": "application/json" });
          res.write('{"methodResponses":[');
          return;
        }
        if (sends && fault?.at === "answer") {
          res.destroy();
          return;
        }
        if (sends && fault?.at === "redirect") {
          res.writeHead(307, { location: `${base}/api` }).end();
          return;
        }
        if (sends && fault?.at === "http") {
          answerStatus();
          return;
        }
        if (parsed.methodCalls.some(([n]) => n === "Email/set")) push();
        const said = sends ? (options.rewriteAnswer?.(methodResponses) ?? methodResponses) : null;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ methodResponses: said ?? methodResponses, sessionState: "1" }));
      });
      return;
    }
    if (url.pathname === "/upload/acc/" && req.method === "POST") {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        if (fault?.at === "upload-limit") {
          res.writeHead(413);
          res.end();
          return;
        }
        const bytes = Buffer.concat(chunks);
        const blobId = `up-${blobs.size + 1}`;
        const type = String(req.headers["content-type"]);
        blobs.set(blobId, { bytes, type });
        const size = fault?.at === "upload" ? bytes.length - 1 : bytes.length;
        res.setHeader("content-type", "application/json");
        const accountId = fault?.at === "upload-account" ? "elsewhere" : "acc";
        res.end(JSON.stringify({ accountId, blobId, size, type }));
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
        if (options.pushGreets === true) res.write(`: hello${eol}${eol}${stateEvent("connect")}`);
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
    blobs,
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
    deliverUnheard(email) {
      emails.set(email.id, email);
      change(email.id, "created");
    },
    emails,
    forgetHistory() {
      oldest = state;
      changes.length = 0;
    },
    log,
    sessionUrl: `${base}/session`,
    snapshot: () => JSON.stringify([...emails.values()]),
    submissions,
  };
}
