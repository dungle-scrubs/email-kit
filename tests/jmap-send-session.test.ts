/**
 * The send session against the invented server: one submission, one copy
 * in Sent or none, a reason for each refusal, and nothing sent again when
 * the answer is lost.
 */

import { afterEach, expect, it } from "vitest";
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
      { beforeSubmit: options.beforeSubmit, saveSent: options.saveSent ?? true },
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
  expect(outcome).toEqual({ filed: true, kind: "accepted" });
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

it("keeps no copy when none is wanted", async () => {
  const server = await start({
    mailboxes: [{ id: "drafts", name: "Drafts", role: "drafts" }],
  });
  const { outcome } = await send(server, { saveSent: false });
  expect(outcome).toEqual({ filed: true, kind: "accepted" });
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
  expect(outcome).toEqual({ filed: false, kind: "accepted" });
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
  expect(outcome).toEqual({ filed: false, kind: "accepted" });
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
