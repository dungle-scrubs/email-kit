import assert from "node:assert/strict";
import { onTestFinished, test } from "vitest";
import { findReadOnlyViolation, type MessageView, openReadOnly } from "../src/imap/index.ts";
import {
  CALENDAR_INVITE_RAW,
  type SyntheticServer,
  startSyntheticServer,
} from "./synthetic/imap-server.ts";

/**
 * The no-mutation proof: a full session against a synthetic server that
 * APPLIES mutations if received. Passes only when the client sends none.
 * The law itself lives in src/imap/read-audit.ts.
 */

const CREDENTIAL = "super-secret-password-42";

async function withSession(
  messages: { flags: string[]; internalDate: Date; size: number; uid: number }[],
  uidvalidity: number,
  run: (server: SyntheticServer) => Promise<void>,
): Promise<{ commands: readonly string[] }> {
  const server = await startSyntheticServer({ messages, uidvalidity });
  try {
    await run(server);
  } finally {
    await server.close();
  }
  return { commands: server.commands };
}

function assertReadOnlyAudit(commands: readonly string[]): void {
  const violation = findReadOnlyViolation(commands);
  assert.equal(violation, null, violation ?? "read-only audit");
}

test("full session: EXAMINE, UID FETCH, bounded IDLE, no mutation, state unchanged", async () => {
  const messages = [
    { flags: ["\\Seen"], internalDate: new Date("2026-08-01T10:00:00Z"), size: 100, uid: 1 },
    { flags: [], internalDate: new Date("2026-08-02T10:00:00Z"), size: 200, uid: 2 },
    {
      flags: ["\\Flagged", "\\Answered"],
      internalDate: new Date("2026-08-03T10:00:00Z"),
      size: 300,
      uid: 5,
    },
  ];
  const server = await startSyntheticServer({ messages, uidvalidity: 7 });
  const before = server.snapshot();
  const session = await openReadOnly(
    {
      host: "127.0.0.1",
      name: "fastmail",
      pass: {
        reveal: () => CREDENTIAL,
        toJSON: () => "[redacted]",
        toString: () => "[redacted]",
      } as never,
      port: server.port,
      secure: false,
      user: "user@example.com",
    },
    { timeoutMs: 5000 },
  );
  try {
    const state = await session.openInbox();
    assert.equal(state.exists, 3);
    assert.equal(state.uidvalidity, 7);
    assert.equal(state.uidnext, 6);
    const uids: number[] = [];
    for await (const d of session.fetchDigests({ afterUid: 0 })) {
      uids.push(d.uid);
    }
    assert.deepEqual(uids, [1, 2, 5], "digest fetch honors UID gaps (seq vs uid)");
    const injectedAt = new Date("2026-09-26T05:00:00.000Z");
    const injectTimer = setTimeout(() => {
      server.inject(injectedAt, 999, ["\\Seen"]);
    }, 100);
    const arrivals = await session.captureArrivals({ deadlineMs: 1200 });
    clearTimeout(injectTimer);
    assert.equal(arrivals.length, 1);
    assert.equal(arrivals[0]?.uid, 6);
    assert.deepEqual([...(arrivals[0]?.flags ?? [])], ["\\Seen"]);
    const after = server.snapshot();
    const expected = [
      ...before.messages,
      { flags: ["\\Seen"], internalDate: injectedAt.toISOString(), size: 999, uid: 6 },
    ];
    assert.deepEqual(after.messages, expected, "only the injected arrival changed server state");
  } finally {
    await session.close();
    await server.close();
  }
  assertReadOnlyAudit(server.commands);
  assert.ok(
    server.commands.some((c) => /\s+EXAMINE\s+INBOX/i.test(c)),
    "INBOX opens via EXAMINE",
  );
  assert.ok(
    server.commands.some((c) => /UID FETCH/i.test(c)),
    "digest fetch goes through UID FETCH",
  );
});

test("the credential value never appears in the command audit", async () => {
  const { commands } = await withSession(
    [{ flags: [], internalDate: new Date(), size: 10, uid: 1 }],
    7,
    async (server) => {
      const session = await openReadOnly(
        {
          host: "127.0.0.1",
          name: "icloud",
          pass: {
            reveal: () => CREDENTIAL,
            toJSON: () => "[redacted]",
            toString: () => "[redacted]",
          } as never,
          port: server.port,
          secure: false,
          user: "someone@example.com",
        },
        { timeoutMs: 5000 },
      );
      try {
        await session.openInbox();
      } finally {
        await session.close();
      }
    },
  );
  assert.ok(commands.length > 0);
  for (const line of commands) {
    assert.ok(!line.includes(CREDENTIAL), `command log leaks the credential: ${line}`);
  }
});

test("empty inbox: fetch yields nothing, idle deadline resolves with no arrivals", async () => {
  const server = await startSyntheticServer({ messages: [], uidvalidity: 3 });
  const session = await openReadOnly(
    {
      host: "127.0.0.1",
      name: "fastmail",
      pass: {
        reveal: () => "pw",
        toJSON: () => "[redacted]",
        toString: () => "[redacted]",
      } as never,
      port: server.port,
      secure: false,
      user: "u",
    },
    { timeoutMs: 5000 },
  );
  try {
    const state = await session.openInbox();
    assert.equal(state.exists, 0);
    const seen: number[] = [];
    for await (const d of session.fetchDigests({ afterUid: 0 })) {
      seen.push(d.uid);
    }
    assert.deepEqual(seen, []);
    const started = Date.now();
    const arrivals = await session.captureArrivals({ deadlineMs: 400 });
    const elapsed = Date.now() - started;
    assert.deepEqual(arrivals, []);
    assert.ok(elapsed >= 350 && elapsed < 5000, `deadline respected (${elapsed}ms)`);
  } finally {
    await session.close();
    await server.close();
  }
  assertReadOnlyAudit(server.commands);
});

test("maxCount resolves the listen early once enough arrivals are announced", async () => {
  const server = await startSyntheticServer({
    messages: [{ flags: [], internalDate: new Date(), size: 10, uid: 1 }],
    uidvalidity: 7,
  });
  const session = await openReadOnly(
    {
      host: "127.0.0.1",
      name: "fastmail",
      pass: {
        reveal: () => "pw",
        toJSON: () => "[redacted]",
        toString: () => "[redacted]",
      } as never,
      port: server.port,
      secure: false,
      user: "u",
    },
    { timeoutMs: 5000 },
  );
  try {
    await session.openInbox();
    setTimeout(() => {
      server.inject(new Date(), 50);
      server.inject(new Date(), 60);
    }, 80);
    const arrivals = await session.captureArrivals({ deadlineMs: 10_000, maxCount: 2 });
    assert.equal(arrivals.length, 2, "bounded to maxCount arrivals");
  } finally {
    await session.close();
    await server.close();
  }
  assertReadOnlyAudit(server.commands);
});

const RAW_SIGNIN =
  "Message-ID: <code@svc>\r\n" +
  "Date: Sat, 26 Sep 2026 10:00:00 +0000\r\n" +
  "From: Service <noreply@svc.example.com>\r\n" +
  "To: Kevin <kevin@example.com>\r\n" +
  "Subject: Your verification code\r\n" +
  "Authentication-Results: provider.example;\r\n\tdmarc=pass\r\n" +
  "Authentication-Results: sender.example; dmarc=fail\r\n" +
  "\r\n" +
  "Enter code 448102 to finish signing in.";

const RAW_MARKETING =
  "Message-ID: <promo@shop>\r\n" +
  "From: offers@shop.example\r\n" +
  "To: kevin@example.com\r\n" +
  "Subject: 40 percent off everything\r\n" +
  "List-Id: <news.shop.example>\r\n" +
  "List-Unsubscribe: <https://shop.example/unsubscribe>\r\n" +
  "Precedence: bulk\r\n" +
  "Authentication-Results: provider.example; dmarc=fail\r\n" +
  "Content-Type: text/plain\r\n" +
  "\r\n" +
  "Sale ends Sunday. Unsubscribe below.";

test("content fetch (BODY.PEEK views) reads mail without mutating state", async () => {
  const messages = [
    {
      flags: [],
      internalDate: new Date("2026-09-20T10:00:00Z"),
      raw: RAW_SIGNIN,
      size: 120,
      uid: 1,
    },
    {
      flags: ["\\Seen"],
      internalDate: new Date("2026-09-21T10:00:00Z"),
      raw: RAW_MARKETING,
      size: 140,
      uid: 2,
    },
    {
      flags: [],
      internalDate: new Date("2026-09-22T10:00:00Z"),
      raw: CALENDAR_INVITE_RAW,
      size: 100,
      uid: 3,
    },
  ];
  const server = await startSyntheticServer({ messages, uidvalidity: 11 });
  onTestFinished(() => server.close());
  const before = server.snapshot();
  const session = await openReadOnly(
    {
      host: "127.0.0.1",
      name: "fastmail",
      pass: {
        reveal: () => CREDENTIAL,
        toJSON: () => "[redacted]",
        toString: () => "[redacted]",
      } as never,
      port: server.port,
      secure: false,
      user: "user@example.com",
    },
    { timeoutMs: 5000 },
  );
  let views: Awaited<ReturnType<typeof collectViews>> = [];
  try {
    await session.openInbox();
    views = await collectViews(session.fetchViews({ afterUid: 0 }));
  } finally {
    await session.close();
  }
  assert.equal(views.length, 3);
  const first = views[0];
  assert.equal(first?.uid, 1);
  assert.equal(first?.from, "Service <noreply@svc.example.com>");
  assert.equal(first?.to, "Kevin <kevin@example.com>");
  assert.equal(first?.subject, "Your verification code");
  assert.equal(first?.listId, null);
  assert.equal(first?.auth, "pass");
  assert.equal(first?.bulk, false);
  assert.equal(first?.calendarInvite, false);
  assert.equal(views[2]?.calendarInvite, true);
  assert.ok(first?.snippet.includes("448102"), "snippet carries the body text");
  assert.equal(views[1]?.listId, "<news.shop.example>");
  assert.equal(views[1]?.auth, "fail");
  assert.equal(views[1]?.bulk, true);
  assert.ok(views[1]?.snippet.includes("Sale ends Sunday"));
  assert.deepEqual(server.snapshot(), before, "content fetch left mailbox state unchanged");
  assertReadOnlyAudit(server.commands);
  assert.ok(
    server.commands.some((c) => /BODY\.PEEK\[/.test(c)),
    "content fetch uses BODY.PEEK sections",
  );
});

test("HTML-heavy receipt with an empty plain part yields body text without CSS", async () => {
  const html = `<html><head><style>${".receipt { color: red; }\n".repeat(250)}</style></head><body><p>Your ride receipt: THB 123</p>${"<p>Footer</p>".repeat(5000)}</body></html>`;
  const raw = [
    "From: receipts@example.test",
    "To: owner@example.test",
    "Subject: Your ride receipt",
    'Content-Type: multipart/alternative; boundary="receipt"',
    "",
    "--receipt",
    "Content-Type: text/plain",
    "",
    "",
    "--receipt",
    "Content-Type: text/html",
    "Content-Transfer-Encoding: quoted-printable",
    "",
    html,
    "--receipt--",
    "",
  ].join("\r\n");
  const server = await startSyntheticServer({
    messages: [
      {
        flags: [],
        internalDate: new Date("2026-10-05T10:00:00Z"),
        raw,
        size: Buffer.byteLength(raw),
        uid: 1,
      },
    ],
    uidvalidity: 31,
  });
  onTestFinished(() => server.close());
  const before = server.snapshot();
  const session = await openReadOnly(
    {
      host: "127.0.0.1",
      name: "fastmail",
      pass: {
        reveal: () => "pw",
        toJSON: () => "[redacted]",
        toString: () => "[redacted]",
      } as never,
      port: server.port,
      secure: false,
      user: "owner@example.test",
    },
    { timeoutMs: 5000 },
  );
  try {
    await session.openInbox();
    const views = await collectViews(session.fetchViews({ afterUid: 0 }));
    assert.equal(views.length, 1);
    assert.ok(views[0]?.snippet.includes("Your ride receipt: THB 123"));
    assert.ok(!views[0]?.snippet.includes("color: red"));
    assert.ok(!views[0]?.snippet.includes("<p>"));
    assert.ok((views[0]?.snippet.length ?? 0) <= 600);
  } finally {
    await session.close();
  }
  assert.deepEqual(server.snapshot(), before);
  assertReadOnlyAudit(server.commands);
  const fetches = server.commands.filter((command) => /\bUID FETCH\b/i.test(command));
  assert.equal(fetches.length, 2, "metadata page then one selected body fetch");
  assert.ok(fetches[0]?.includes("BODYSTRUCTURE"));
  assert.ok(!fetches[0]?.match(/BODY\.PEEK\[[\d.]+\]/i));
  assert.ok(fetches[1]?.includes("BODY.PEEK[2]<0.65536>"));
  assert.ok(!fetches[1]?.includes("BODY.PEEK[1]"));
});

test("the law still rejects non-PEEK body fetches and accepts PEEK sections", () => {
  assert.equal(
    findReadOnlyViolation(["4 UID FETCH 1 (BODY[1])"]),
    "fetch requests a non-PEEK body item (sets \\Seen): 4 UID FETCH 1 (BODY[1])",
  );
  assert.equal(
    findReadOnlyViolation(["4 FETCH 1 (RFC822.TEXT)"]),
    "fetch requests a non-PEEK body item (sets \\Seen): 4 FETCH 1 (RFC822.TEXT)",
  );
  assert.equal(
    findReadOnlyViolation(["4 UID FETCH 1:25 (UID ENVELOPE BODYSTRUCTURE BODY.PEEK[1]<0.4096>)"]),
    null,
  );
  assert.equal(findReadOnlyViolation(["4 UID FETCH 1 (BODY.PEEK[HEADER.FIELDS (List-Id)])"]), null);
});

test("the law judges command words, never a mailbox name in the arguments", () => {
  for (const line of [
    '5 EXAMINE "Work Copy 2026"',
    '6 STATUS "Deleted Messages" (MESSAGES UIDNEXT UIDVALIDITY)',
    '7 EXAMINE "Store / Move / Expunge"',
    '8 LIST "" "*"',
  ]) {
    assert.equal(findReadOnlyViolation([line]), null, line);
  }
  for (const line of [
    "9 UID MOVE 1 Archive",
    "9 UID STORE 1 +FLAGS (\\Seen)",
    "9 UID EXPUNGE 1",
    "9 UID COPY 1 Archive",
    '9 SELECT "INBOX"',
    "9 STORE 1 +FLAGS (\\Deleted)",
    "9 EXPUNGE",
    '9 DELETE "Old"',
  ]) {
    assert.equal(findReadOnlyViolation([line]), `command not in read-only allowlist: ${line}`);
  }
});

async function collectViews(stream: AsyncIterable<MessageView>): Promise<MessageView[]> {
  const out: MessageView[] = [];
  for await (const view of stream) {
    out.push(view);
  }
  return out;
}

test("a server-NIL body part yields an empty snippet without retrying the selected part", async () => {
  const RAW_NORMAL =
    "Message-ID: <m@svc.example>\r\n" +
    "From: Sender <s@svc.example>\r\n" +
    "To: Kevin <kevin@example.com>\r\n" +
    "Subject: with body\r\n" +
    "Content-Type: text/plain\r\n" +
    "\r\n" +
    "Body text.\r\n";
  const RAW_NIL =
    "Message-ID: <n@svc.example>\r\n" +
    "From: NIL Sender <n@svc.example>\r\n" +
    "To: kevin@example.com\r\n" +
    "Subject: nil body\r\n" +
    "Content-Type: text/plain\r\n" +
    "\r\n" +
    "Body text.\r\n";
  const messages = [
    {
      flags: [],
      internalDate: new Date("2026-09-20T10:00:00Z"),
      raw: RAW_NORMAL,
      size: 50,
      uid: 1,
    },
    {
      flags: [],
      internalDate: new Date("2026-09-20T10:00:01Z"),
      nilBodyPart: true,
      raw: RAW_NIL,
      size: 50,
      uid: 2,
    },
    {
      flags: [],
      internalDate: new Date("2026-09-20T10:00:02Z"),
      raw: RAW_NORMAL,
      size: 50,
      uid: 3,
    },
  ];
  const server = await startSyntheticServer({ messages, uidvalidity: 21 });
  onTestFinished(() => server.close());
  const session = await openReadOnly(
    {
      host: "127.0.0.1",
      name: "icloud",
      pass: {
        reveal: () => CREDENTIAL,
        toJSON: () => "[redacted]",
        toString: () => "[redacted]",
      } as never,
      port: server.port,
      secure: false,
      user: "user@example.com",
    },
    { timeoutMs: 5000 },
  );
  try {
    await session.openInbox();
    const views = await collectViews(session.fetchViews({ afterUid: 0 }));
    assert.equal(views.length, 3);
    const nilView = views.find((v) => v.uid === 2);
    assert.ok(nilView, "view for uid 2 must be yielded");
    assert.equal(nilView.snippet, "", "server-NIL part yields an empty snippet");
    assert.equal(nilView.subject, "nil body");
    assert.equal(nilView.auth, "unknown");
    assert.equal(nilView.bulk, false);
    assert.ok(views[0] && views[0].snippet.length > 0, "normal messages still get a snippet");
    assert.ok(views[2] && views[2].snippet.length > 0, "normal messages still get a snippet");
  } finally {
    await session.close();
  }
  const uidFetchLines = server.commands.filter((c) => /\bUID FETCH\b/i.test(c));
  assert.equal(uidFetchLines.length, 4, "one metadata page plus one selected fetch per message");
  const bodies = uidFetchLines.filter((c) => /BODY\.PEEK\[1\]<0\.4096>/i.test(c));
  assert.equal(bodies.length, 3);
  assert.equal(bodies.filter((c) => /UID FETCH 2\b/i.test(c)).length, 1, "NIL part is not retried");
  assertReadOnlyAudit(server.commands);
});

test("folders, counts, searches and whole messages are read without changing the mailbox", async () => {
  const server = await startSyntheticServer({
    folders: [
      { name: "INBOX", specialUse: null },
      { name: "Archive", specialUse: "\\Archive" },
    ],
    messages: [
      {
        flags: [],
        internalDate: new Date("2026-09-20T10:00:00Z"),
        raw: RAW_SIGNIN,
        size: 1,
        uid: 1,
      },
      {
        flags: [],
        internalDate: new Date("2026-09-22T10:00:00Z"),
        raw: CALENDAR_INVITE_RAW,
        size: 1,
        uid: 3,
      },
      {
        flags: [],
        folder: "Archive",
        internalDate: new Date("2026-09-19T10:00:00Z"),
        raw: RAW_MARKETING,
        size: 1,
        uid: 9,
      },
    ],
    uidvalidity: 11,
  });
  onTestFinished(() => server.close());
  const before = server.snapshot();
  const lines: string[] = [];
  const heard: unknown[] = [];
  const session = await openReadOnly(
    {
      host: "127.0.0.1",
      name: "work",
      pass: { reveal: () => CREDENTIAL },
      port: server.port,
      secure: false,
      user: "user@example.com",
    },
    {
      commandSink: (line) => lines.push(line),
      onEvent: (...event) => heard.push(event),
      timeoutMs: 5000,
    },
  );
  const folders = await session.listFolders();
  assert.deepEqual(folders.find((folder) => folder.path === "Archive")?.specialUses, ["\\archive"]);
  assert.equal((await session.folderStatus("Archive")).messages, 1);

  await session.openInbox();
  assert.deepEqual(await session.searchSince(new Date("2026-09-21T00:00:00Z")), [3]);
  const seen: number[] = [];
  for await (const view of session.fetchViewsFor([1, 2], { snippetMax: 0 })) seen.push(view.uid);
  assert.deepEqual(seen, [1], "a UID that is gone yields nothing");
  const text = await session.fetchFullText(1);
  assert.ok(text.plain !== null && text.plain.length > 0);
  assert.match((await session.fetchCalendarText(3)) ?? "", /BEGIN:VCALENDAR/);
  assert.equal(await session.fetchCalendarText(1), null);

  await session.openFolder("Archive");
  assert.equal((await session.fetchRaw(9))?.toString(), RAW_MARKETING);
  assert.equal(await session.fetchRaw(99), null);
  await session.close();

  assert.equal(findReadOnlyViolation(lines), null);
  assert.deepEqual(server.snapshot(), before);
  for (const [, name, fields] of heard as [string, string, object | undefined][]) {
    assert.equal(name, "work");
    for (const value of Object.values(fields ?? {}))
      assert.match(typeof value, /^(boolean|number)$/);
  }
});
