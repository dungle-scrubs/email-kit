import { afterEach, expect, test, vi } from "vitest";
import {
  findJmapReadOnlyViolation,
  type JmapAccount,
  jmapCallSink,
  openJmapReadOnly,
} from "../src/jmap/index.ts";
import { recordCall } from "../src/jmap/transport.ts";
import { type FakeServer, invented, startFakeJmap, TOKEN } from "./jmap/server.ts";

let server: FakeServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
  vi.unstubAllGlobals();
});

function account(sessionUrl: string): JmapAccount {
  return { name: "work", sessionUrl, token: { reveal: () => TOKEN } };
}

test("lists mailboxes and reads invented mail without changing anything", async () => {
  server = await startFakeJmap({
    emails: [
      invented("m1", { keywords: {}, receivedAt: "2026-12-20T10:00:00Z" }),
      invented("m2", {
        headers: [{ name: "List-Id", value: " Invented list <news.example.test>" }],
        html: "<p>Hello <b>there</b></p>",
        plain: null,
        receivedAt: "2026-12-21T10:00:00Z",
      }),
      invented("m3", { mailboxIds: { archive: true } }),
    ],
  });
  const before = server.snapshot();
  const { calls, sink } = jmapCallSink();
  const session = await openJmapReadOnly(account(server.sessionUrl), { sink });

  const boxes = await session.mailboxes();
  expect(boxes.find((b) => b.role === "inbox")).toMatchObject({ totalEmails: 2, unreadEmails: 2 });

  const page = await session.queryMailbox("inbox", { limit: 10, position: 0 });
  expect(page).toEqual({ ids: ["m2", "m1"], total: 2 });

  const views = await session.views([...page.ids, "gone"]);
  expect(views.map((v) => v.id)).toEqual(["m2", "m1"]);
  expect(views[0]).toMatchObject({
    from: "Sarah Example <sarah@example.test>",
    listId: "Invented list <news.example.test>",
    messageId: "m2@example.test",
    snippet: "Hello there",
  });
  expect(views[1]).toMatchObject({
    auth: "pass",
    mailboxIds: ["inbox"],
    snippet: "Invented text of m1.",
  });

  expect(await session.fullText("m1")).toEqual({ html: null, plain: "Invented text of m1." });
  expect((await session.raw("m1"))?.toString("utf8")).toContain("Invented text of m1.");
  expect(await session.raw("gone")).toBeNull();

  await session.close();
  expect(findJmapReadOnlyViolation(calls)).toBeNull();
  expect(server.snapshot()).toBe(before);
  expect(server.log.map(([name]) => name).every((n) => /\/(get|query|changes)$/.test(n))).toBe(
    true,
  );
});

test("views with snippetMax 0 read no body", async () => {
  server = await startFakeJmap({ emails: [invented("m1")] });
  const session = await openJmapReadOnly(account(server.sessionUrl), { sink: () => {} });
  const [view] = await session.views(["m1"], { snippetMax: 0 });
  expect(view?.snippet).toBe("");
  const [, args] = server.log.at(-1) ?? [];
  expect(args?.properties).not.toContain("bodyValues");
  await session.close();
});

test("reads a calendar part", async () => {
  server = await startFakeJmap({
    emails: [invented("m1", { calendar: "BEGIN:VCALENDAR\r\nEND:VCALENDAR" })],
  });
  const session = await openJmapReadOnly(account(server.sessionUrl), { sink: () => {} });
  expect(await session.calendarText("m1")).toBe("BEGIN:VCALENDAR\r\nEND:VCALENDAR");
  const [view] = await session.views(["m1"]);
  expect(view?.calendarInvite).toBe(true);
  await session.close();
});

test("follows changes from a state, and asks for a full re-list when the state is too old", async () => {
  server = await startFakeJmap({ emails: [invented("m1")] });
  const { calls, sink } = jmapCallSink();
  const session = await openJmapReadOnly(account(server.sessionUrl), { sink });
  const start = await session.emailState();

  server.deliver(invented("m2"));
  server.deliver(invented("m3"));
  const changes = await session.emailChanges(start);
  expect(changes).toMatchObject({
    created: ["m2", "m3"],
    destroyed: [],
    kind: "changes",
    updated: [],
  });

  server.forgetHistory();
  server.deliver(invented("m4"));
  expect(await session.emailChanges(start)).toMatchObject({ kind: "reset" });
  await session.close();
  expect(findJmapReadOnlyViolation(calls)).toBeNull();
});

test("asks for no more messages at once than the server allows", async () => {
  const mail = ["m1", "m2", "m3", "m4", "m5"].map((id) => invented(id));
  server = await startFakeJmap({ emails: mail, maxObjectsInGet: 2 });
  const session = await openJmapReadOnly(account(server.sessionUrl), { sink: () => {} });
  const views = await session.views(mail.map(({ id }) => id));
  expect(views.map(({ id }) => id)).toEqual(["m1", "m2", "m3", "m4", "m5"]);
  await session.close();
});

test("changes that never end are given up, not followed for good", async () => {
  server = await startFakeJmap({ endlessChanges: "stuck" });
  let session = await openJmapReadOnly(account(server.sessionUrl), { sink: () => {} });
  await expect(session.emailChanges("1")).rejects.toThrow("does not move on");
  await session.close();
  await server.close();

  server = await startFakeJmap({ endlessChanges: "moving" });
  session = await openJmapReadOnly(account(server.sessionUrl), { sink: () => {} });
  expect(await session.emailChanges("1")).toMatchObject({ kind: "reset" });
  await session.close();
});

test("a push wakes a waiting session, and the wait ends at its deadline otherwise", async () => {
  server = await startFakeJmap({ emails: [] });
  const session = await openJmapReadOnly(account(server.sessionUrl), { sink: () => {} });
  const started = Date.now();
  expect(await session.waitForChange({ deadlineMs: 150 })).toBe("deadline");
  expect(Date.now() - started).toBeLessThan(2_000);

  const waiting = session.waitForChange({ deadlineMs: 5_000 });
  setTimeout(() => server?.deliver(invented("m1")), 50);
  expect(await waiting).toBe("changed");
  await session.close();
});

test("a push framed with CRLF or CR alone wakes the session while the stream stays open", async () => {
  for (const lineEnding of ["\r\n", "\r"] as const) {
    server = await startFakeJmap({ emails: [], lineEnding, pushKeepsOpen: true });
    const session = await openJmapReadOnly(account(server.sessionUrl), { sink: () => {} });
    const started = Date.now();
    const waiting = session.waitForChange({ deadlineMs: 3_000 });
    setTimeout(() => server?.deliver(invented("m1")), 50);
    expect(await waiting).toBe("changed");
    expect(Date.now() - started).toBeLessThan(2_000);
    await session.close();
    await server.close();
    server = undefined;
  }
});

test("a slow push handshake counts against the same deadline as the stream", async () => {
  server = await startFakeJmap({ emails: [], pushHeadersDelayMs: 300 });
  const session = await openJmapReadOnly(account(server.sessionUrl), { sink: () => {} });
  const started = Date.now();
  expect(await session.waitForChange({ deadlineMs: 400 })).toBe("deadline");
  // Two clocks would let the wait run for about 700 ms.
  expect(Date.now() - started).toBeLessThan(650);
  await session.close();
});

test("an answer whose body stalls is cut off at the timeout", async () => {
  server = await startFakeJmap({ emails: [], stallApiBody: true });
  const session = await openJmapReadOnly(account(server.sessionUrl), {
    sink: () => {},
    timeoutMs: 300,
  });
  const started = Date.now();
  await expect(session.mailboxes()).rejects.toThrow();
  expect(Date.now() - started).toBeLessThan(1_500);
  await session.close();
});

test("a wrong token is refused before anything is read", async () => {
  server = await startFakeJmap({ emails: [invented("m1")] });
  await expect(
    openJmapReadOnly(
      { name: "work", sessionUrl: server.sessionUrl, token: { reveal: () => "wrong" } },
      { sink: () => {} },
    ),
  ).rejects.toThrow(/401/);
  expect(server.log).toEqual([]);
});

test("the read-only law rejects anything that changes mail", () => {
  const read = recordCall("Email/get", { accountId: "acc", ids: ["m1"] });
  expect(
    findJmapReadOnlyViolation([read, { kind: "download" }, { kind: "eventsource" }]),
  ).toBeNull();
  for (const name of [
    "Email/set",
    "Email/import",
    "Email/copy",
    "EmailSubmission/set",
    "Identity/set",
    "Mailbox/set",
  ]) {
    expect(findJmapReadOnlyViolation([read, recordCall(name, { accountId: "acc" })])).toBe(name);
  }
  expect(findJmapReadOnlyViolation([{ kind: "upload" }])).toBe("upload");
});

test("the call record keeps ids and patch keys but no content", () => {
  const call = recordCall("Email/set", {
    accountId: "acc",
    create: { draft: { subject: "Invented private subject", to: [{ email: "x@example.test" }] } },
    update: { m1: { "keywords/$seen": true, "mailboxIds/inbox": null, subject: "nope" } },
  });
  expect(call).toEqual({
    args: ["accountId", "create", "update"],
    ids: ["m1", "draft"],
    kind: "method",
    made: [["draft", ["subject", "to"]]],
    name: "Email/set",
    patch: [
      ["m1", "keywords/$seen", true],
      ["m1", "mailboxIds/inbox", null],
      ["m1", "subject", "other"],
    ],
    request: 1,
  });
  expect(JSON.stringify(call)).not.toContain("Invented private subject");
  expect(JSON.stringify(call)).not.toContain("x@example.test");
});

const TLS_SESSION = {
  accounts: { a1: { accountCapabilities: { "urn:ietf:params:jmap:mail": {} } } },
  apiUrl: "https://jmap.example.test/api",
  capabilities: { "urn:ietf:params:jmap:core": {}, "urn:ietf:params:jmap:mail": {} },
  downloadUrl: "https://jmap.example.test/d/{accountId}/{blobId}/{name}?type={type}",
  eventSourceUrl: "HTTPS://jmap.example.test/events?types={types}",
  primaryAccounts: { "urn:ietf:params:jmap:mail": "a1" },
  uploadUrl: "https://jmap.example.test/u/{accountId}",
};

/** Answers every request with the session above, changed, and records where each went. */
function stubSession(changes: Readonly<Record<string, string>>): string[] {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    asked.push(url);
    return Response.json({ ...TLS_SESSION, ...changes });
  });
  return asked;
}

test("opens a session over TLS whose addresses all use TLS", async () => {
  stubSession({});
  const session = await openJmapReadOnly(account("https://jmap.example.test/session"), {
    sink: () => {},
  });
  expect(session.accountId).toBe("a1");
  await session.close();
});

test.each(["apiUrl", "downloadUrl", "eventSourceUrl", "uploadUrl"])(
  "refuses a session over TLS whose %s goes without it",
  async (name) => {
    const asked = stubSession({ [name]: "http://jmap.example.test/plain" });
    await expect(
      openJmapReadOnly(account("https://jmap.example.test/session"), { sink: () => {} }),
    ).rejects.toThrow("the session names an address without TLS");
    expect(asked).toEqual(["https://jmap.example.test/session"]);
  },
);
