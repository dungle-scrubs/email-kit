/**
 * The send session against the invented server: one submission, one copy
 * in Sent or none, a reason for each refusal, and nothing sent again when
 * the answer is lost.
 */

import { afterEach, expect, it, vi } from "vitest";
import {
  findJmapSendViolation,
  type JmapCall,
  type JmapSendMessage,
  jmapCallSink,
  openJmapReadOnly,
  openJmapSend,
} from "../src/jmap/index.ts";
import { recordCall } from "../src/jmap/transport.ts";
import { type FakeServer, invented, SEND_TOKEN, startFakeJmap, TOKEN } from "./jmap/server.ts";

const servers: FakeServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function start(options: Parameters<typeof startFakeJmap>[0] = {}): Promise<FakeServer> {
  const server = await startFakeJmap(options);
  servers.push(server);
  return server;
}

const message: JmapSendMessage = {
  attachments: [],
  bcc: [{ email: "quiet@example.test", name: null }],
  cc: [{ email: "copy@example.test", name: "Copy Example" }],
  from: { email: "kevin@work.example", name: "Kevin Example" },
  html: "<p>Invented</p>\r\n<p>reply.</p>",
  inReplyTo: ["<asked@example.test>"],
  messageId: "<sent-1@work.example>",
  references: ["<first@example.test>", "not an id", "<asked@example.test>"],
  sentAt: new Date("2026-12-28T10:00:00.250Z"),
  subject: "Re: Invented subject",
  text: "Invented\r\nreply.",
  to: [{ email: "sarah@example.test", name: "Sarah Example" }],
};

async function send(
  server: FakeServer,
  options: {
    beforeSubmit?: () => Promise<string | null>;
    exactIdentity?: boolean;
    message?: Partial<JmapSendMessage>;
    saveSent?: boolean;
    timeoutMs?: number;
  } = {},
) {
  const record = jmapCallSink();
  const session = await openJmapSend(
    { name: "work", sessionUrl: server.sessionUrl, token: { reveal: () => SEND_TOKEN } },
    { sink: record.sink, timeoutMs: options.timeoutMs ?? 5_000 },
  );
  try {
    const outcome = await session.send(
      { ...message, ...options.message },
      {
        beforeSubmit: options.beforeSubmit,
        exactIdentity: options.exactIdentity,
        saveSent: options.saveSent ?? true,
      },
    );
    return { calls: record.calls, outcome };
  } finally {
    await session.close();
    expect(findJmapSendViolation(record.calls)).toBeNull();
  }
}
const madeOnServer = (server: FakeServer) =>
  [...server.emails.values()].filter(({ id }) => id.startsWith("made-"));

it("sends a message with a file once and keeps one copy in Sent", async () => {
  const server = await start({ emails: [invented("other")] });
  const bytes = Buffer.from([0, 255, 13, 10, 128]);
  const { outcome } = await send(server, {
    message: { attachments: [{ bytes, name: "Plan – März.pdf", type: "application/pdf" }] },
  });
  expect(outcome).toEqual({
    emailId: "made-1",
    filed: true,
    kind: "accepted",
    submissionId: "sub-1",
  });
  expect(server.submissions).toHaveLength(1);
  const [submission] = server.submissions;
  expect(submission?.identityId).toBe("id-own");
  expect(submission?.email).toEqual({
    attachments: [
      {
        blobId: "up-1",
        disposition: "attachment",
        name: "Plan – März.pdf",
        type: "application/pdf",
      },
    ],
    bcc: [{ email: "quiet@example.test", name: null }],
    bodyValues: {
      html: { value: "<p>Invented</p>\n<p>reply.</p>" },
      text: { value: "Invented\nreply." },
    },
    cc: [{ email: "copy@example.test", name: "Copy Example" }],
    from: [{ email: "kevin@work.example", name: "Kevin Example" }],
    htmlBody: [{ partId: "html", type: "text/html" }],
    inReplyTo: ["asked@example.test"],
    keywords: { $draft: true, $seen: true },
    mailboxIds: { drafts: true },
    messageId: ["sent-1@work.example"],
    references: ["first@example.test", "asked@example.test"],
    sentAt: "2026-12-28T10:00:00Z",
    subject: "Re: Invented subject",
    textBody: [{ partId: "text", type: "text/plain" }],
    to: [{ email: "sarah@example.test", name: "Sarah Example" }],
  });
  expect(server.blobs.get("up-1")).toEqual({ bytes, type: "application/pdf" });
  const kept = madeOnServer(server);
  expect(kept.map(({ keywords, mailboxIds }) => ({ keywords, mailboxIds }))).toEqual([
    { keywords: { $seen: true }, mailboxIds: { sent: true } },
  ]);
  expect(server.emails.get("other")).toEqual(invented("other"));
});

const pdf = { bytes: Buffer.from("pdf"), name: "invoice.pdf", type: "application/pdf" };
const logo = {
  bytes: Buffer.from("logo"),
  cid: "business-logo@invoicing",
  name: "logo.png",
  type: "image/png",
};

it("sends an inline logo with an ordinary file at both byte limits", async () => {
  const server = await start({ maxSizeUpload: 4, maxSizeAttachmentsPerEmail: 7 });
  await send(server, { message: { attachments: [pdf, logo] } });
  expect(server.submissions[0]?.email.attachments).toEqual([
    { blobId: "up-1", disposition: "attachment", name: pdf.name, type: pdf.type },
    { blobId: "up-2", disposition: "inline", cid: logo.cid, name: logo.name, type: logo.type },
  ]);
});

it.each(["", "logo", "a b@c", "a\x00@b", "a@b\r\n", "<a@b>"])(
  "checks Content-ID %j before any upload",
  async (cid) => {
    const server = await start();
    await expect(
      send(server, { message: { attachments: [pdf, { ...logo, cid }] } }),
    ).rejects.toThrow("Content-ID");
    expect(server.blobs.size).toBe(0);
  },
);

it.each([
  [{ maxSizeUpload: 3 }, "upload-limit"],
  [{ maxSizeAttachmentsPerEmail: 6 }, "attachment-limit"],
  [{ sendFault: { at: "upload-limit" } }, "upload-limit"],
] as const)("rejects oversized files for %o", async (options, reason) => {
  const server = await start(options);
  const { outcome } = await send(server, { message: { attachments: [pdf, logo] } });
  expect(outcome).toEqual({ kind: "rejected", reason });
  expect(server.blobs.size).toBe(0);
  expect(server.submissions).toEqual([]);
});

it("checks the exact UTF-8 request size before recording or submitting it", async () => {
  const options = { message: { subject: "月" } };
  let size = 0;
  await send(
    await start({
      onSubmit: (body) => {
        size = Buffer.byteLength(body);
      },
    }),
    options,
  );
  expect(size).toBeGreaterThan(0);
  expect((await send(await start({ maxSizeRequest: size }), options)).outcome.kind).toBe(
    "accepted",
  );
  const server = await start({ maxSizeRequest: size - 1 });
  const beforeSubmit = vi.fn(async () => null);
  const { calls, outcome } = await send(server, { ...options, beforeSubmit });
  expect(beforeSubmit).not.toHaveBeenCalled();
  expect(outcome).toEqual({ kind: "rejected", reason: "request-limit" });
  expect(calls).toHaveLength(2);
  expect(server.submissions).toEqual([]);
});

it("allows only the sender's own address in exact mode, ignoring case", async () => {
  const wildcard = { id: "domain", email: "*@work.example" };
  const server = await start({ identities: [wildcard] });
  expect((await send(server, { exactIdentity: true })).outcome).toEqual({
    kind: "rejected",
    reason: "no-identity",
  });
  expect(server.submissions).toEqual([]);
  const matching = await start({
    identities: [wildcard, { id: "own", email: message.from.email.toUpperCase() }],
  });
  await send(matching, { exactIdentity: true });
  expect(matching.submissions[0]?.identityId).toBe("own");
});

it("lists sender identities without consuming the send", async () => {
  const own = { id: "own", name: "Kevin", email: message.from.email };
  const alias = { id: "alias", email: "alias@example.test" };
  const server = await start({ identities: [own, alias] });
  const record = jmapCallSink();
  const session = await openJmapSend(
    { name: "work", sessionUrl: server.sessionUrl, token: { reveal: () => SEND_TOKEN } },
    { sink: record.sink },
  );
  try {
    expect(await session.listIdentities()).toEqual([own, { ...alias, name: null }]);
    expect(server.log.map(([name]) => name)).toEqual(["Identity/get"]);
    expect((await session.send(message, { saveSent: true })).kind).toBe("accepted");
    expect(findJmapSendViolation(record.calls)).toBeNull();
  } finally {
    await session.close();
  }
});

it.each(["/session", "/api", "/upload/acc/"] as const)(
  "exposes only known HTTP error types at %s",
  async (path) => {
    for (const [status, type, expected] of [
      [401, "Sensitive", undefined],
      [500, "serverFail", "serverFail"],
      [400, "urn:ietf:params:jmap:error:limit", "request-limit"],
    ] as const) {
      const server = await start({ httpFailure: { path, status, type } });
      const sending = send(server, { message: { attachments: [pdf] } });
      await expect(sending).rejects.toMatchObject({ status, type: expected });
      await expect(sending).rejects.not.toThrow(/Sensitive|sender@example/);
      expect(server.submissions).toEqual([]);
    }
  },
);

it.each(["serverFail", "serverPartialFail"])("reports %s before submission", async (type) => {
  const server = await start({ identityError: type });
  await expect(send(server)).rejects.toMatchObject({ type });
});

it.each(["mail", "submission"] as const)(
  "refuses malformed %s account capabilities",
  async (malformedAccountCapability) => {
    const server = await start({ malformedAccountCapability });
    await expect(send(server)).rejects.toThrow("may not send");
    expect(server.log).toEqual([]);
  },
);

it("propagates a beforeSubmit error and sends nothing", async () => {
  const server = await start();
  const error = new Error("cancel");
  const beforeSubmit = vi.fn(async () => {
    throw error;
  });
  await expect(send(server, { beforeSubmit })).rejects.toBe(error);
  expect(beforeSubmit).toHaveBeenCalledTimes(1);
  expect(server.submissions).toEqual([]);
});

it("keeps no copy when none is wanted", async () => {
  const server = await start({
    mailboxes: [{ id: "drafts", name: "Drafts", role: "drafts" }],
  });
  const { outcome } = await send(server, { saveSent: false });
  expect(outcome).toEqual({
    emailId: "made-1",
    filed: true,
    kind: "accepted",
    submissionId: "sub-1",
  });
  expect(server.submissions).toHaveLength(1);
  expect(server.emails.size).toBe(0);
});

it("sends to blind copies alone", async () => {
  const server = await start();
  const { outcome } = await send(server, {
    message: { cc: [], inReplyTo: [], references: [], to: [] },
  });
  expect(outcome.kind).toBe("accepted");
  const made = Object.keys(server.submissions[0]?.email ?? {});
  expect(made).toContain("bcc");
  for (const absent of ["to", "cc", "inReplyTo", "references", "attachments"]) {
    expect(made).not.toContain(absent);
  }
});

it.each([
  ["the address's own identity first", "kevin@work.example", "id-own"],
  ["the address in another case before one that covers the domain", "KEVIN@work.example", "id-up"],
  ["one that covers the domain", "news@work.example", "id-any"],
])("sends as %s", async (_name, email, identity) => {
  const server = await start({
    identities: [
      { email: "*@work.example", id: "id-any" },
      { email: "Kevin@work.example", id: "id-up" },
      { email: "kevin@work.example", id: "id-own" },
    ],
  });
  await send(server, { message: { from: { email, name: null } } });
  expect(server.submissions[0]?.identityId).toBe(identity);
});

it.each(["kevin@other.example", "kevin@evilwork.example", "work.example"])(
  "refuses to send as %s, which no identity covers",
  async (email) => {
    const server = await start({ identities: [{ email: "*@work.example", id: "id-any" }] });
    const { outcome } = await send(server, {
      message: {
        attachments: [{ bytes: Buffer.from("x"), name: "x.txt", type: "text/plain" }],
        from: { email, name: null },
      },
    });
    expect(outcome).toEqual({ kind: "rejected", reason: "no-identity" });
    expect(server.submissions).toEqual([]);
    expect(server.blobs.size).toBe(0);
  },
);

it.each([
  ["no-drafts-mailbox", "sent"],
  ["no-sent-mailbox", "drafts"],
])("refuses with %s", async (reason, role) => {
  const server = await start({ mailboxes: [{ id: "only", name: "Only", role }] });
  const { outcome } = await send(server);
  expect(outcome).toEqual({ kind: "rejected", reason });
  expect(server.emails.size).toBe(0);
});

it("asks last whether it may go on, and leaves no message when it may not", async () => {
  const server = await start();
  const { outcome } = await send(server, {
    beforeSubmit: async () => {
      expect(server.blobs.size).toBe(1);
      expect(server.log.map(([name]) => name)).toEqual(["Identity/get", "Mailbox/get"]);
      return "identity-gone";
    },
    message: { attachments: [{ bytes: Buffer.from("x"), name: "x.txt", type: "text/plain" }] },
  });
  expect(outcome).toEqual({ kind: "rejected", reason: "identity-gone" });
  expect(server.emails.size).toBe(0);
  expect(server.submissions).toEqual([]);
});

it.each([
  [{ at: "message", type: "overQuota" }, "overQuota"],
  [{ at: "submission", type: "forbiddenFrom" }, "forbiddenFrom"],
  [{ at: "submission", type: "tooManyRecipients" }, "tooManyRecipients"],
  [{ at: "message", type: "550 for sarah@example.test" }, "unknown"],
  [{ at: "method", type: "accountReadOnly" }, "accountReadOnly"],
  [{ at: "http", problem: "urn:ietf:params:jmap:error:limit", status: 400 }, "limit"],
] as const)("says why a send was refused, and leaves no draft: %o", async (sendFault, reason) => {
  const server = await start({ emails: [invented("other")], sendFault });
  const { outcome } = await send(server);
  expect(outcome).toEqual({ kind: "rejected", reason });
  expect(server.submissions).toEqual([]);
  expect([...server.emails.keys()]).toEqual(["other"]);
});

it("stays refused when the draft it left could not be removed", async () => {
  const server = await start({
    refuseSet: { type: "serverFail" },
    sendFault: { at: "submission", type: "forbiddenToSend" },
  });
  const { outcome } = await send(server);
  expect(outcome).toEqual({ kind: "rejected", reason: "forbiddenToSend" });
  expect(madeOnServer(server)).toMatchObject([{ mailboxIds: { drafts: true } }]);
});

it.each([
  [{ at: "answer" }, 1],
  [{ at: "redirect" }, 1],
  [{ after: true, at: "http", status: 404 }, 1],
  [{ after: true, at: "http", problem: "about:blank", status: 413 }, 1],
  [{ at: "http", status: 401 }, 0],
  [{ at: "http", status: 500 }, 0],
  [{ at: "method", type: "serverFail" }, 0],
  [{ at: "method", type: "serverPartialFail" }, 0],
  [{ at: "method", type: "serverUnavailable" }, 0],
  [{ at: "http", problem: "urn:ietf:params:jmap:error:limit", status: 503 }, 0],
  [{ at: "submission", type: "serverFail" }, 0],
  [{ at: "submission", type: "550 for sarah@example.test" }, 0],
] as const)(
  "calls a send uncertain, asks once and removes nothing: %o",
  async (sendFault, taken) => {
    const server = await start({ sendFault });
    const { calls, outcome } = await send(server);
    expect(outcome).toEqual({ kind: "uncertain" });
    expect(server.submissions).toHaveLength(taken);
    const names = calls.map((call) => (call.kind === "method" ? call.name : call.kind));
    expect(names).toEqual(["Identity/get", "Mailbox/get", "Email/set", "EmailSubmission/set"]);
  },
);

it("calls a send uncertain when its answer never ends", async () => {
  const server = await start({ stallSendAnswer: true });
  const { calls, outcome } = await send(server, { timeoutMs: 300 });
  expect(outcome).toEqual({ kind: "uncertain" });
  expect(server.submissions).toHaveLength(1);
  expect(calls).toHaveLength(4);
});

const accepted = [
  ["Email/set", { accountId: "acc", created: { draft: { id: "made-1" } } }, "e"],
  ["EmailSubmission/set", { accountId: "acc", created: { send: { id: "sub-1" } } }, "s"],
  ["Email/set", { accountId: "acc", updated: { "made-1": null } }, "s"],
] as const;
const [madeIt, sentIt, filedIt] = accepted;
const notSent = [
  "EmailSubmission/set",
  { accountId: "acc", notCreated: { send: { type: "forbiddenToSend" } } },
  "s",
];

it.each<[string, unknown[]]>([
  ["no answers", []],
  [
    "a submission without an id",
    [madeIt, [sentIt[0], { accountId: "acc", created: { send: {} } }, "s"]],
  ],
  ["the submission's answer alone", [sentIt]],
  ["another account's submission", [madeIt, [sentIt[0], { ...sentIt[1], accountId: "x" }, "s"]]],
  ["another account's message", [[madeIt[0], { ...madeIt[1], accountId: "x" }, "e"], sentIt]],
  ["a call id of another kind", [madeIt, [sentIt[0], sentIt[1], ["s"]]]],
  ["a refusal, then an acceptance", [madeIt, ["error", { type: "forbidden" }, "s"], sentIt]],
  ["a refusal, then a filing", [madeIt, notSent, filedIt]],
  ["one more answer than there can be", [...accepted, filedIt]],
  [
    "both made and refused",
    [madeIt, [sentIt[0], { ...sentIt[1], notCreated: { send: { type: "forbidden" } } }, "s"]],
  ],
])("calls a send uncertain when its answer is %s", async (_name, answer) => {
  const server = await start({ rewriteAnswer: () => answer });
  const { calls, outcome } = await send(server);
  expect(outcome).toEqual({ kind: "uncertain" });
  expect(calls).toHaveLength(4);
  expect(madeOnServer(server)).toHaveLength(1);
});

it.each([
  ["destroyed", true, { destroyed: ["made-1"] }],
  ["updated", false, { updated: { "made-1": null } }],
])("does not take a copy %s for one filed as asked", async (_name, saveSent, filing) => {
  const server = await start({
    rewriteAnswer: () => [madeIt, sentIt, ["Email/set", { accountId: "acc", ...filing }, "s"]],
  });
  const { outcome } = await send(server, { saveSent });
  expect(outcome).toEqual({
    emailId: "made-1",
    filed: false,
    kind: "accepted",
    submissionId: "sub-1",
  });
});

it.each<[string, Partial<Parameters<typeof invented>[1]>]>([
  [
    "a letter with another Message-ID",
    { keywords: { $draft: true }, mailboxIds: { drafts: true } },
  ],
  ["one filed elsewhere", { keywords: { $draft: true }, messageId: "sent-1@work.example" }],
  [
    "one filed elsewhere too",
    {
      keywords: { $draft: true },
      mailboxIds: { drafts: true, inbox: true },
      messageId: "sent-1@work.example",
    },
  ],
  ["one that is no draft", { mailboxIds: { drafts: true }, messageId: "sent-1@work.example" }],
])("never removes %s when a refusal names it as the draft", async (_name, fields) => {
  const server = await start({
    emails: [invented("older", fields)],
    rewriteAnswer: () => [
      ["Email/set", { accountId: "acc", created: { draft: { id: "older" } } }, "e"],
      notSent,
    ],
  });
  const { outcome } = await send(server);
  expect(outcome).toEqual({ kind: "rejected", reason: "forbiddenToSend" });
  expect(server.emails.has("older")).toBe(true);
});

it("names a file's media type without its parameters", async () => {
  const server = await start();
  const type = "Text/Plain; charset=utf-8";
  await send(server, { message: { attachments: [{ bytes: Buffer.from("x"), name: "x", type }] } });
  expect(server.submissions[0]?.email.attachments).toMatchObject([{ type: "text/plain" }]);
  expect(server.blobs.get("up-1")?.type).toBe(type);
});

it("sends nothing without a usable Message-ID", async () => {
  const server = await start();
  const sending = send(server, { message: { messageId: "(a note) <a@b.example>" } });
  await expect(sending).rejects.toThrow("Message-ID");
  expect(server.log).toEqual([]);
});

it("says when the message left but its copy stayed in Drafts", async () => {
  const server = await start({ sendFault: { at: "filing" } });
  const { outcome } = await send(server);
  expect(outcome).toEqual({
    emailId: "made-1",
    filed: false,
    kind: "accepted",
    submissionId: "sub-1",
  });
  expect(server.submissions).toHaveLength(1);
  expect(madeOnServer(server)).toHaveLength(1);
});

it.each([
  ["did not arrive whole", "upload", "arrived incomplete"],
  ["went to another account", "upload-account", "another account"],
] as const)("sends nothing when a file %s", async (_name, at, why) => {
  const server = await start({ sendFault: { at } });
  const attachments = [{ bytes: Buffer.from("xyz"), name: "x.txt", type: "text/plain" }];
  await expect(send(server, { message: { attachments } })).rejects.toThrow(why);
  expect(server.submissions).toEqual([]);
  expect(server.emails.size).toBe(0);
});

it("does not open on the token that only reads", async () => {
  const server = await start();
  const { sink } = jmapCallSink();
  const account = { name: "work", sessionUrl: server.sessionUrl, token: { reveal: () => TOKEN } };
  await expect(openJmapSend(account, { sink })).rejects.toThrow("may not send");
  const reading = await openJmapReadOnly(account, { sink });
  expect("send" in reading).toBe(false);
  await reading.close();
  expect(server.log).toEqual([]);
});

it("sends once per session", async () => {
  const server = await start();
  const session = await openJmapSend(
    { name: "work", sessionUrl: server.sessionUrl, token: { reveal: () => SEND_TOKEN } },
    { sink: () => {} },
  );
  const first = session.send(message, { saveSent: true });
  await expect(session.send(message, { saveSent: true })).rejects.toThrow("sends once");
  expect((await first).kind).toBe("accepted");
  await session.close();
  expect(server.submissions).toHaveLength(1);
});

type Method = Extract<JmapCall, { kind: "method" }>;
const method = (
  name: string,
  args: string[],
  ids: string[],
  patch: Method["patch"] = [],
  made: Method["made"] = [],
): Method => ({
  args: ["accountId", ...args],
  ids,
  kind: "method",
  made,
  name,
  patch,
  request: 2,
});
const making = (...keys: string[]) =>
  method("Email/set", ["create"], ["draft"], [], [["draft", keys]]);
const make = making("bcc", "from", "to");
const sending: Method["made"] = [["send", ["emailId", "identityId"]]];
const filing: Method["patch"] = [
  ["#send", "keywords/$draft", null],
  ["#send", "mailboxIds/drafts", null],
  ["#send", "mailboxIds/sent", true],
];
const submitting = (patch = filing, ids = ["#send", "send", "#draft"]) =>
  method("EmailSubmission/set", ["create", "onSuccessUpdateEmail"], ids, patch, sending);
const destroying = method(
  "EmailSubmission/set",
  ["create", "onSuccessDestroyEmail"],
  ["#send", "send", "#draft"],
  [],
  sending,
);
const clean = method("Email/set", ["destroy"], ["made-1"]);

it.each<[string, JmapCall[]]>([
  ["a send that files its message", [make, submitting()]],
  ["a send that destroys its message", [make, destroying]],
  ["a refused send and its cleanup", [{ kind: "upload" }, make, submitting(), clean]],
])("the law allows %s", (_name, calls) => {
  expect(findJmapSendViolation(calls)).toBeNull();
});

it.each<[string, JmapCall[]]>([
  ["a message made and not sent", [make]],
  ["a submission alone", [submitting()]],
  ["a call between the two", [make, method("Mailbox/get", ["ids"], []), submitting()]],
  ["a second send", [make, submitting(), make, submitting()]],
  ["another message submitted", [make, submitting(filing, ["#send", "send", "older"])]],
  ["another message filed", [make, submitting([["older", "mailboxIds/a", null]])]],
  ["a copy that stays a draft", [make, submitting(filing.slice(1))]],
  [
    "a copy put back where it was",
    [
      make,
      submitting([
        ["#send", "keywords/$draft", null],
        ["#send", "mailboxIds/a", null],
        ["#send", "mailboxIds/a", true],
      ]),
    ],
  ],
  [
    "a copy marked in another way",
    [make, submitting([...filing, ["#send", "keywords/$flagged", true]])],
  ],
  [
    "a submission that sets nothing",
    [make, method("EmailSubmission/set", ["create"], ["send", "#draft"], [], sending)],
  ],
  [
    "a submission that names its own recipients",
    [make, { ...submitting(), made: [["send", ["emailId", "envelope", "identityId"]]] }],
  ],
  ["a submission in a later request", [make, { ...submitting(), request: 3 }]],
  ["a message with a raw header", [making("header:Bcc:asAddresses", "to"), submitting()]],
  [
    "an update of a message",
    [method("Email/set", ["update"], ["a"], [["a", "keywords/$seen", true]])],
  ],
  ["a destroy before the send", [clean, make, submitting()]],
  ["two destroyed", [make, submitting(), method("Email/set", ["destroy"], ["a", "b"])]],
  ["a second destroy", [make, submitting(), clean, clean]],
  ["a destroy by reference", [make, submitting(), method("Email/set", ["destroy"], ["#draft"])]],
  ["an upload after the send", [make, submitting(), { kind: "upload" }]],
  ["a changed identity", [method("Identity/set", ["update"], ["id"])]],
])("the law refuses %s", (_name, calls) => {
  expect(findJmapSendViolation(calls)).not.toBeNull();
});

// The same law over calls as the transport records them, so what the
// record keeps of a call is under test too.
const created = { from: [], mailboxIds: { drafts: true }, to: [] };
const recorded = (email: object = {}, submission: object = {}, rest: object = {}): JmapCall[] => [
  recordCall("Email/set", { accountId: "acc", create: { draft: { ...created, ...email } } }, 2),
  recordCall(
    "EmailSubmission/set",
    {
      accountId: "acc",
      create: { send: { emailId: "#draft", identityId: "id-own", ...submission } },
      onSuccessDestroyEmail: ["#send"],
      ...rest,
    },
    2,
  ),
];

it("the law allows a send as it is recorded", () => {
  expect(findJmapSendViolation(recorded())).toBeNull();
});

it.each<[string, JmapCall[]]>([
  ["recipients named beside the message", recorded({}, { envelope: { rcptTo: [] } })],
  ["a raw header", recorded({ "header:Bcc:asAddresses": [] })],
  ["another message submitted", recorded({}, { emailId: "older" })],
  ["another message destroyed", recorded({}, {}, { onSuccessDestroyEmail: ["#send", "older"] })],
  ["another message filed", recorded({}, {}, { onSuccessUpdateEmail: { older: { a: true } } })],
  ["a second submission", recorded({}, {}, { create: { other: {}, send: {} } })],
])("the law refuses %s as it is recorded", (_name, calls) => {
  expect(findJmapSendViolation(calls)).not.toBeNull();
});
