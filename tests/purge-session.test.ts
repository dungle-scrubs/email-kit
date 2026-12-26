import assert from "node:assert/strict";
import { onTestFinished, test } from "vitest";
import { findPurgeSessionViolation, type ImapAccount, openPurge } from "../src/imap/index.ts";
import { type SyntheticServer, startSyntheticServer } from "./synthetic/imap-server.ts";

function account(server: SyntheticServer, name: string): ImapAccount {
  return {
    host: "127.0.0.1",
    name,
    pass: { reveal: () => "invented" },
    port: server.port,
    secure: false,
    user: "synthetic@example.test",
  };
}

test("a purge removes its one message and leaves the rest, inside its command law", async () => {
  const server = await startSyntheticServer({
    messages: [1, 2].map((uid) => ({ flags: [], internalDate: new Date(), size: 100, uid })),
    uidvalidity: 7,
  });
  onTestFinished(() => server.close());
  const lines: string[] = [];
  const session = await openPurge(account(server, "work"), "x-000000000001", {
    commandSink: (line) => lines.push(line),
    timeoutMs: 5000,
  });
  await session.openInbox();
  assert.equal(await session.uidInInbox(1), true);
  await session.expungeUid(1);
  assert.equal(await session.uidInInbox(1), false);
  assert.equal(await session.uidInInbox(2), true);
  await session.close();
  assert.equal(findPurgeSessionViolation(lines), null);
  assert.ok(lines.some((line) => /UID EXPUNGE 1$/.test(line)));
});

test("a purge without its record's ID never connects", async () => {
  const server = await startSyntheticServer({ messages: [], uidvalidity: 7 });
  onTestFinished(() => server.close());
  await assert.rejects(openPurge(account(server, "work"), "nothing"), /minted actionId/);
  assert.deepEqual(server.commands, []);
});

test("UIDPLUS-less server is a typed refusal before any SELECT", async () => {
  const server = await startSyntheticServer({
    messages: [{ flags: [], internalDate: new Date(), size: 100, uid: 1 }],
    noUidplus: true,
    uidvalidity: 7,
  });
  try {
    await assert.rejects(
      openPurge(account(server, "fastmail"), "x-000000000001", { timeoutMs: 5000 }),
      (err: unknown) => err instanceof Error && err.name === "MissingUidplusError",
    );
    // No mutating command was sent.
    const mutating = server.commands.filter((c) => /SELECT|STORE|EXPUNGE/i.test(c));
    assert.equal(mutating.length, 0);
  } finally {
    await server.close();
  }
});

test("purge audit law: allowlist admits exactly the purge shape", () => {
  const login = "A1 LOGIN user example.com";
  const good = [
    "A2 SELECT INBOX",
    "A3 UID SEARCH UID 1",
    "A4 UID STORE 1 +FLAGS.SILENT (\\Deleted)",
    "A5 UID EXPUNGE 1",
    "A6 LOGOUT",
  ];
  assert.equal(findPurgeSessionViolation([login, ...good]), null);
  // Plain EXPUNGE, CLOSE, UID MOVE, and other STORE ops are violations.
  assert.ok(findPurgeSessionViolation([...good, "A7 EXPUNGE"]) !== null);
  assert.ok(findPurgeSessionViolation([...good, "A7 CLOSE"]) !== null);
  assert.ok(findPurgeSessionViolation([...good, "A7 UID MOVE 1 Archive"]) !== null);
  assert.ok(
    findPurgeSessionViolation(["A4 UID STORE 1 -FLAGS (\\Deleted)"]) !== null,
    "flag removal is not the purge shape",
  );
  assert.ok(
    findPurgeSessionViolation(["A4 UID STORE 1 +FLAGS (\\Seen)"]) !== null,
    "only \\Deleted may be set",
  );
  assert.ok(
    findPurgeSessionViolation(["A5 UID EXPUNGE 1:9"]) !== null,
    "UID EXPUNGE must name one UID",
  );
});
