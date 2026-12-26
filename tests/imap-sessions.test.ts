import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { onTestFinished, test } from "vitest";
import {
  findSeenSessionViolation,
  findSendSessionViolation,
  type ImapEvent,
  openSeenSession,
  openSendSession,
} from "../src/imap/index.ts";
import { startSyntheticServer } from "./synthetic/imap-server.ts";

async function mailbox() {
  const server = await startSyntheticServer({
    folders: [
      { name: "INBOX", specialUse: null },
      { name: "Sent Messages", specialUse: "\\Sent" },
    ],
    messages: [
      { flags: [], internalDate: new Date("2026-12-01T09:00:00Z"), size: 100, uid: 7 },
      { flags: ["\\Flagged"], internalDate: new Date("2026-12-02T09:00:00Z"), size: 100, uid: 8 },
    ],
    uidvalidity: 7,
  });
  onTestFinished(() => server.close());
  const lines: string[] = [];
  const events: ImapEvent[] = [];
  return {
    account: {
      host: "127.0.0.1",
      name: "invented",
      pass: { reveal: () => "invented-pass" },
      port: server.port,
      secure: false,
      user: "owner@synthetic.test",
    },
    events,
    lines,
    options: {
      commandSink: (line: string) => {
        lines.push(line);
      },
      onEvent: (event: ImapEvent) => {
        events.push(event);
      },
      timeoutMs: 5_000,
    },
    server,
  };
}

test("the seen session marks one message read and leaves the others alone", async () => {
  const { account, events, lines, options, server } = await mailbox();
  const session = await openSeenSession(account, options);
  assert.deepEqual(await session.openFolder("INBOX"), { uidvalidity: 7 });
  await session.addSeen(7);
  assert.deepEqual(await session.flags(7), ["\\Seen"]);
  assert.equal(await session.flags(99), null);
  await session.close();
  assert.deepEqual(
    server.snapshot().messages.map(({ flags, uid }) => ({ flags, uid })),
    [
      { flags: ["\\Seen"], uid: 7 },
      { flags: ["\\Flagged"], uid: 8 },
    ],
  );
  assert.equal(findSeenSessionViolation(lines), null);
  assert.equal(events[0], "session-open");
  assert.ok(events.includes("session-close"));
});

test("a refused STORE is an error, never a success", async () => {
  const { account, options, server } = await mailbox();
  server.rejectStore();
  const session = await openSeenSession(account, options);
  await session.openFolder("INBOX");
  await assert.rejects(session.addSeen(7), { name: "SeenSessionError" });
  await session.close();
  assert.deepEqual(server.snapshot().messages[0]?.flags, []);
});

test("the send session finds Sent by its role and adds one copy", async () => {
  const { account, lines, options, server } = await mailbox();
  const session = await openSendSession(account, options);
  const folder = await session.resolveSentFolder();
  assert.equal(folder, "Sent Messages");
  assert.equal(await session.appendSent(folder, "Subject: Invented\r\n\r\nA line."), true);
  await session.close();
  assert.equal(server.snapshot().folders["Sent Messages"]?.length, 1);
  assert.equal(findSendSessionViolation(lines), null);
  assert.ok(!lines.some((line) => line.includes("invented-pass")));
});

test("the send law allows the read-only commands and APPEND, nothing else", () => {
  const good = ["A1 LOGIN user example.com", 'A2 LIST "" *', "A3 APPEND Sent {310}", "A4 LOGOUT"];
  assert.equal(findSendSessionViolation(good), null);
  for (const line of [
    "A5 UID MOVE 1 Archive",
    "A5 UID STORE 1 +FLAGS (\\Seen)",
    "A5 EXPUNGE",
    "A5 SELECT INBOX",
  ]) {
    assert.notEqual(findSendSessionViolation([...good, line]), null, line);
  }
});

test("only the session files use imapflow, and each asks for its secret once", async () => {
  const sessions = [
    "src/imap/move-session.ts",
    "src/imap/purge-session.ts",
    "src/imap/read-session.ts",
    "src/imap/seen-session.ts",
    "src/imap/send-session.ts",
  ];
  const files = (await readdir("src", { recursive: true })).filter((file) => file.endsWith(".ts"));
  const paths = files.map((name) => join("src", name));
  for (const session of sessions) assert.ok(paths.includes(session), `${session} exists`);
  for (const file of paths) {
    const text = await readFile(file, "utf8");
    const expected = sessions.includes(file) ? 1 : 0;
    assert.equal([...text.matchAll(/from "imapflow"/g)].length, expected, `${file} imports`);
    // The JMAP transport is the one other place a secret is revealed: its token, once.
    const reveals = file === "src/jmap/transport.ts" ? 1 : expected;
    assert.equal([...text.matchAll(/\.reveal\(\)/g)].length, reveals, `${file} reveals`);
  }
});

test("the seen law allows adding \\Seen to one UID, and the read-only commands", () => {
  assert.equal(
    findSeenSessionViolation([
      "1 CAPABILITY",
      "2 LOGIN *** ***",
      "3 SELECT INBOX",
      "4 UID STORE 7 +FLAGS.SILENT (\\Seen)",
      "5 UID STORE 7 +FLAGS (\\Seen)",
      "6 UID FETCH 7 (UID FLAGS)",
      "7 UID FETCH 7 (BODY.PEEK[])",
      "8 LOGOUT",
    ]),
    null,
  );
});

test("the seen law rejects any other flag, more than one UID, and a removed flag", () => {
  for (const line of [
    // Another flag, alone or beside \Seen.
    "4 UID STORE 7 +FLAGS (\\Flagged)",
    "4 UID STORE 7 +FLAGS.SILENT (\\Deleted)",
    "4 UID STORE 7 +FLAGS (\\Seen \\Flagged)",
    "4 UID STORE 7 +FLAGS ($Junk)",
    // More than one UID in the set.
    "4 UID STORE 7:9 +FLAGS (\\Seen)",
    "4 UID STORE 7,9 +FLAGS (\\Seen)",
    "4 UID STORE 1:* +FLAGS (\\Seen)",
    "4 UID STORE * +FLAGS (\\Seen)",
    // A removal, or a replacement that drops every other flag.
    "4 UID STORE 7 -FLAGS (\\Seen)",
    "4 UID STORE 7 -FLAGS.SILENT (\\Seen)",
    "4 UID STORE 7 FLAGS (\\Seen)",
    // A sequence-number STORE, and anything trailing the flag list.
    "4 STORE 7 +FLAGS (\\Seen)",
    "4 UID STORE 7 +FLAGS (\\Seen) (UNCHANGEDSINCE 5)",
    // A body fetch without PEEK sets \Seen on what it fetches.
    "4 UID FETCH 1:* (BODY[])",
    "4 FETCH 1 (RFC822)",
    // Commands outside the session's surface.
    "4 UID MOVE 7 Archive",
    "4 UID COPY 7 Archive",
    "4 UID EXPUNGE 7",
    "4 EXPUNGE",
    "4 CLOSE",
    "4 APPEND INBOX {10}",
    "4 DELETE INBOX",
    "4 CREATE Folder",
  ]) {
    // After the session's SELECT, so only the line itself can be at fault.
    assert.notEqual(
      findSeenSessionViolation(["3 SELECT INBOX", line]),
      null,
      `expected rejection of ${line}`,
    );
  }
});

test("the seen law holds whatever the case of the command name", () => {
  assert.equal(findSeenSessionViolation(["3 select INBOX", "4 uid store 7 +flags (\\seen)"]), null);
  for (const line of ["4 uid store 7 -flags (\\Seen)", "4 uid expunge 7", "4 uid move 7 Archive"]) {
    assert.notEqual(findSeenSessionViolation(["3 select INBOX", line]), null, line);
  }
});

test("the seen law rejects a second UID, a second mailbox, and a STORE before the SELECT", () => {
  const store7 = "4 UID STORE 7 +FLAGS (\\Seen)";
  // A second UID in the same mailbox.
  assert.notEqual(
    findSeenSessionViolation(["3 SELECT INBOX", store7, "5 UID STORE 8 +FLAGS (\\Seen)"]),
    null,
  );
  // The same UID in a second mailbox is another message.
  assert.notEqual(
    findSeenSessionViolation([
      "3 SELECT INBOX",
      store7,
      "5 SELECT Archive",
      "6 UID STORE 7 +FLAGS (\\Seen)",
    ]),
    null,
  );
  assert.notEqual(findSeenSessionViolation(["3 EXAMINE INBOX", "5 SELECT Archive", store7]), null);
  // No mailbox selected for writing.
  assert.notEqual(findSeenSessionViolation([store7]), null);
  assert.notEqual(findSeenSessionViolation(["3 EXAMINE INBOX", store7]), null);
});
