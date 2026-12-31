import { afterEach, expect, test, vi } from "vitest";
import {
  findJmapReadOnlyViolation,
  type JmapAccount,
  jmapCallSink,
  openJmapReadOnly,
} from "../src/jmap/index.ts";
import { openTransport, recordCall } from "../src/jmap/transport.ts";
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

test("a greeting wakes the session once, however often the stream is opened", async () => {
  for (const lineEnding of ["\n", "\r\n", "\r"] as const) {
    server = await startFakeJmap({ emails: [], lineEnding, pushGreets: true });
    const session = await openJmapReadOnly(account(server.sessionUrl), { sink: () => {} });
    // Mail may have come since the session last read, so the first one counts.
    expect(await session.waitForChange({ deadlineMs: 5_000 })).toBe("changed");
    for (let round = 0; round < 3; round += 1) {
      const started = Date.now();
      expect(await session.waitForChange({ deadlineMs: 150 })).toBe("deadline");
      expect(Date.now() - started).toBeGreaterThanOrEqual(140);
    }

    const waiting = session.waitForChange({ deadlineMs: 5_000 });
    setTimeout(() => server?.deliver(invented("m1")), 50);
    expect(await waiting).toBe("changed");
    // The next greeting names the state that push gave.
    expect(await session.waitForChange({ deadlineMs: 150 })).toBe("deadline");
    await session.close();
    await server.close();
    server = undefined;
  }
});

test("mail that comes between two waits wakes the next one through its greeting", async () => {
  server = await startFakeJmap({ emails: [], pushGreets: true });
  const session = await openJmapReadOnly(account(server.sessionUrl), { sink: () => {} });
  expect(await session.waitForChange({ deadlineMs: 5_000 })).toBe("changed");
  server.deliverUnheard(invented("m1"));
  expect(await session.waitForChange({ deadlineMs: 5_000 })).toBe("changed");
  expect(await session.waitForChange({ deadlineMs: 150 })).toBe("deadline");
  await session.close();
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

interface Asked {
  readonly token: boolean;
  readonly url: string;
}

/**
 * Answers the session above, changed, and any other address with an empty
 * body, after the redirects given; records where each request went.
 */
function stubServer(
  changes: Readonly<Record<string, string>>,
  redirects: Readonly<Record<string, string>> = {},
): Asked[] {
  const asked: Asked[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    asked.push({ token: new Headers(init.headers).has("authorization"), url });
    const location = Object.hasOwn(redirects, url) ? redirects[url] : undefined;
    if (location !== undefined) {
      if (init.redirect === "error") throw new TypeError("fetch failed");
      return new Response(null, { headers: { location }, status: 302 });
    }
    return url.includes("/session")
      ? Response.json({ ...TLS_SESSION, ...changes })
      : new Response("the message");
  });
  return asked;
}

const TLS_URL = "https://jmap.example.test/session";
const opening = (url = TLS_URL) => openJmapReadOnly(account(url), { sink: () => {} });

test("opens a session over TLS whose addresses all use TLS", async () => {
  stubServer({});
  const session = await opening();
  expect(session.accountId).toBe("a1");
  await session.close();
});

test("opens a session whose server spells no push and no uploads as empty text", async () => {
  stubServer({ eventSourceUrl: "", uploadUrl: "" });
  await (await opening()).close();
});

/** Push streams the test writes itself, in the order they are opened. */
function stubPush(): ReadableStreamDefaultController<Uint8Array>[] {
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.includes("/session")) return Response.json(TLS_SESSION);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        streams.push(controller);
        init.signal?.addEventListener("abort", () => controller.error(init.signal?.reason));
      },
    });
    return new Response(body);
  });
  return streams;
}

const greeting = (states: Readonly<Record<string, string>>, accountId = "a1") =>
  `event: state\ndata: ${JSON.stringify({ changed: { [accountId]: states }, type: "connect" })}\n\n`;

test("a greeting that goes back to an earlier state is a change", async () => {
  const streams = stubPush();
  const session = await opening();
  for (const state of ["1", "2", "1"]) {
    const opened = streams.length;
    const waiting = session.waitForChange({ deadlineMs: 5_000 });
    await vi.waitFor(() => expect(streams).toHaveLength(opened + 1));
    streams.at(-1)?.enqueue(new TextEncoder().encode(greeting({ Email: state })));
    expect(await waiting).toBe("changed");
  }
  await session.close();
});

test("a server that ends the stream after a greeting it gave before ends the wait", async () => {
  const streams = stubPush();
  const session = await opening();
  for (const outcome of ["changed", "deadline"]) {
    const opened = streams.length;
    const waiting = session.waitForChange({ deadlineMs: 5_000 });
    await vi.waitFor(() => expect(streams).toHaveLength(opened + 1));
    streams[opened]?.enqueue(new TextEncoder().encode(greeting({ Email: "1" })));
    streams[opened]?.close();
    expect(await waiting).toBe(outcome);
  }
  await session.close();
});

test("a record that starts a wait of its own does not get a second stream", async () => {
  const streams = stubPush();
  const refused: Promise<unknown>[] = [];
  const session = await openJmapReadOnly(account(TLS_URL), {
    sink: (call) => {
      if (call.kind !== "eventsource" || refused.length > 0) return;
      refused.push(session.waitForChange({ deadlineMs: 50 }).catch((error: unknown) => error));
    },
  });
  expect(await session.waitForChange({ deadlineMs: 50 })).toBe("deadline");
  expect(await refused[0]).toMatchObject({ message: expect.stringContaining("already open") });
  expect(streams).toHaveLength(1);
  await session.close();
});

test("a second wait is refused while one is open, and only then", async () => {
  const streams = stubPush();
  const session = await opening();
  const first = session.waitForChange({ deadlineMs: 5_000 });
  await expect(session.waitForChange({ deadlineMs: 150 })).rejects.toThrow("already open");
  expect(streams).toHaveLength(1);
  streams[0]?.enqueue(new TextEncoder().encode(greeting({ Email: "1" })));
  expect(await first).toBe("changed");
  // Neither a deadline nor a failure leaves the session waiting for good.
  expect(await session.waitForChange({ deadlineMs: 50 })).toBe("deadline");
  const broken = session.waitForChange({ deadlineMs: 5_000 });
  await vi.waitFor(() => expect(streams).toHaveLength(3));
  streams[2]?.error(new Error("the line dropped"));
  await expect(broken).rejects.toThrow("the line dropped");
  expect(await session.waitForChange({ deadlineMs: 50 })).toBe("deadline");
  await session.close();
});

test("a push stream that comes a byte at a time wakes the session on news alone", async () => {
  // JSON may hold U+2028, which ends a line in JavaScript but not in an event.
  const state = "1\u2028";
  for (const lineEnding of ["\n", "\r\n", "\r"]) {
    const streams = stubPush();
    const session = await opening();
    const send = (stream: number, text: string) => {
      for (const byte of new TextEncoder().encode(text.replaceAll("\n", lineEnding))) {
        streams[stream]?.enqueue(Uint8Array.of(byte));
      }
    };
    const first = session.waitForChange({ deadlineMs: 5_000 });
    await vi.waitFor(() => expect(streams).toHaveLength(1));
    send(0, greeting({ Email: state }));
    expect(await first).toBe("changed");

    let woken = false;
    const second = session.waitForChange({ deadlineMs: 5_000 }).finally(() => {
      woken = true;
    });
    await vi.waitFor(() => expect(streams).toHaveLength(2));
    send(1, greeting({ Email: state }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(woken).toBe(false);
    send(1, greeting({ Email: "2" }).replace('"connect"', '"change"'));
    expect(await second).toBe("changed");
    await session.close();
  }
});

test("a state event that is no greeting wakes the session whatever it names", async () => {
  const streams = stubPush();
  const session = await opening();
  // The server ends the stream after it, so the wait must not go on.
  for (const event of [greeting({ Email: "1" }, "a2"), greeting({ Email: "1" })]) {
    for (let round = 0; round < 2; round += 1) {
      const opened = streams.length;
      const waiting = session.waitForChange({ deadlineMs: 5_000 });
      await vi.waitFor(() => expect(streams).toHaveLength(opened + 1));
      streams[opened]?.enqueue(new TextEncoder().encode(event.replace(',"type":"connect"', "")));
      streams[opened]?.close();
      expect(await waiting).toBe("changed");
    }
  }
  await session.close();
});

test.each([
  ["is cut off", greeting({ Email: "1" }).slice(0, -12)],
  ["lacks its blank line", greeting({ Email: "1" }).slice(0, -1)],
  ["names only types that were not asked for", greeting({ Thread: "1" })],
  ["clears its name", greeting({ Email: "1" }).replace("\n", "\nevent\n")],
  ["has no data", "event: state\nid: 1\n\n"],
  ["names only another account", greeting({ Email: "1" }, "a2")],
])("a push event that %s is not a change", async (_, text) => {
  const streams = stubPush();
  const session = await opening();
  const waiting = session.waitForChange({ deadlineMs: 5_000 });
  await vi.waitFor(() => expect(streams).toHaveLength(1));
  // One byte at a time, so that no event arrives whole.
  for (const byte of new TextEncoder().encode(text)) streams[0]?.enqueue(Uint8Array.of(byte));
  streams[0]?.close();
  expect(await waiting).toBe("deadline");
  await session.close();
});

test.each(["apiUrl", "downloadUrl", "eventSourceUrl", "uploadUrl"])(
  "refuses a session over TLS whose %s goes without it",
  async (name) => {
    const asked = stubServer({ [name]: "http://jmap.example.test/plain" });
    await expect(opening()).rejects.toThrow("the session names an address without TLS");
    expect(asked.map(({ url }) => url)).toEqual([TLS_URL]);
  },
);

test.each([` ${TLS_URL}`, "https:jmap.example.test/session", "HTTPS://jmap.example.test/session"])(
  "knows a session address is TLS however it is spelled: %j",
  async (url) => {
    stubServer({ apiUrl: "http://jmap.example.test/plain" });
    await expect(opening(url)).rejects.toThrow("the session names an address without TLS");
  },
);

test("a redirect keeps the token with its own origin", async () => {
  const asked = stubServer(
    {},
    { [TLS_URL]: "/v2/session", "https://jmap.example.test/v2/session": "https://b.test/session" },
  );
  await (await opening()).close();
  expect(asked).toEqual([
    { token: true, url: TLS_URL },
    { token: true, url: "https://jmap.example.test/v2/session" },
    { token: false, url: "https://b.test/session" },
  ]);
});

test("the token does not come back when a redirect returns to its origin", async () => {
  const asked = stubServer(
    {},
    { [TLS_URL]: "https://b.test/x", "https://b.test/x": "https://jmap.example.test/session2" },
  );
  await (await opening()).close();
  expect(asked.map(({ token }) => token)).toEqual([true, false, false]);
});

test("a request over TLS is not redirected to an address without it", async () => {
  const plain = "http://jmap.example.test/session";
  const asked = stubServer({}, { [TLS_URL]: plain });
  await expect(opening()).rejects.toThrow("redirected to an address without TLS");
  expect(asked.map(({ url }) => url)).toEqual([TLS_URL]);

  const download = "https://jmap.example.test/d/a1/G1/message?type=message%2Frfc822";
  const later = stubServer({}, { [download]: "http://jmap.example.test/plain" });
  const transport = await openTransport(account(TLS_URL), () => {}, 1000);
  await expect(transport.download("G1", "message/rfc822")).rejects.toThrow("without TLS");
  expect(later.map(({ url }) => url)).toEqual([TLS_URL, download]);
  transport.close();
});

test("neither an API call nor an upload follows a redirect", async () => {
  const api = "https://jmap.example.test/api";
  const upload = "https://jmap.example.test/u/a1";
  const elsewhere = "https://jmap.example.test/elsewhere";
  const asked = stubServer({}, { [api]: elsewhere, [upload]: elsewhere });
  const transport = await openTransport(account(TLS_URL), () => {}, 1000);
  const refused = "fetch failed";
  await expect(transport.call([["Mailbox/get", { accountId: "a1" }, "m"]])).rejects.toThrow(
    refused,
  );
  await expect(transport.upload(new Uint8Array([1]), "text/plain", 1000)).rejects.toThrow(refused);
  expect(asked.map(({ url }) => url)).toEqual([TLS_URL, api, upload]);
  transport.close();
});

test("a session that keeps redirecting is given up", async () => {
  const asked = stubServer({}, { [TLS_URL]: TLS_URL });
  await expect(opening()).rejects.toThrow("redirected too often");
  expect(asked).toHaveLength(6);
});
