import assert from "node:assert/strict";
import { test } from "vitest";
import { fetchSentRecipients, findReadOnlyViolation, type ImapAccount } from "../src/imap/index.ts";
import { type SyntheticMessage, startSyntheticServer } from "./synthetic/imap-server.ts";

const since = new Date("2026-08-01T00:00:00Z");
const address = (name: string): string => `${name}@fixture.test`;

function message(uid: number, folder: string, date: string, headers: string[]): SyntheticMessage {
  return {
    flags: [],
    folder,
    internalDate: new Date(date),
    raw: [...headers, "", "Fixture body must never be fetched."].join("\r\n"),
    size: 100,
    uid,
  };
}

function account(port: number): ImapAccount {
  return {
    host: "127.0.0.1",
    name: "fixture",
    pass: { reveal: () => "fixture-password" },
    port,
    secure: false,
    user: "fixture",
  };
}

test("sent recipients collect lowercase to, cc, bcc after cutoff, leaving INBOX untouched", async () => {
  const server = await startSyntheticServer({
    messages: [
      message(1, "INBOX", "2026-08-02T00:00:00Z", [`To: ${address("inbox")}`]),
      message(2, "Sent", "2026-07-31T23:59:59Z", [`To: ${address("old")}`]),
      message(3, "Sent", "2026-08-01T00:00:00Z", [
        `To: ${address("To").toUpperCase()}, ${address("extra")}`,
        `Cc: ${address("Cc").toUpperCase()}`,
        `Bcc: ${address("Bcc").toUpperCase()}`,
      ]),
      message(4, "Sent", "2026-08-02T00:00:00Z", [`To: ${address("to")}`]),
    ],
    uidvalidity: 7,
  });
  const before = server.snapshot();
  try {
    const result = await fetchSentRecipients(account(server.port), { since, timeoutMs: 5000 });
    assert.equal(result.size, 4);
    for (const name of ["to", "extra", "cc", "bcc"]) {
      assert.ok(result.has(address(name)), "expected synthetic recipient collected");
    }
    assert.ok(!result.has(address("inbox")), "INBOX recipients excluded");
    assert.ok(!result.has(address("old")), "pre-cutoff recipients excluded");
    assert.deepEqual(server.snapshot(), before);
    assert.equal(findReadOnlyViolation(server.commands), null);
    assert.ok(server.commands.some((line) => /\sEXAMINE\s"?Sent"?$/i.test(line)));
    assert.ok(!server.commands.some((line) => /\s(?:EXAMINE|SELECT)\s"?INBOX"?/i.test(line)));
    const fetches = server.commands.filter((line) => /\s(?:UID )?FETCH\s/i.test(line));
    assert.ok(fetches.length > 0);
    assert.ok(fetches.every((line) => /\(ENVELOPE(?: UID)?\)/i.test(line)));
    assert.ok(server.commands.some((line) => /\bSINCE\b/i.test(line)));
  } finally {
    await server.close();
  }
});

test("sent recipients union every special-use mailbox and exact Sent Messages fallback", async () => {
  const server = await startSyntheticServer({
    folders: [
      { name: "INBOX", specialUse: null },
      { name: "Outgoing", specialUse: "\\Sent" },
      { name: "Sent Messages", specialUse: null },
      { name: "Sent Messages Backup", specialUse: null },
    ],
    messages: [
      message(1, "Outgoing", "2026-08-02T00:00:00Z", [`To: ${address("first")}`]),
      message(2, "Sent Messages", "2026-08-02T00:00:00Z", [`Cc: ${address("second")}`]),
      message(3, "Sent Messages Backup", "2026-08-02T00:00:00Z", [`To: ${address("ignored")}`]),
    ],
    uidvalidity: 7,
  });
  try {
    const result = await fetchSentRecipients(account(server.port), { since, timeoutMs: 5000 });
    assert.equal(result.size, 2);
    assert.ok(result.has(address("first")) && result.has(address("second")));
    assert.equal(findReadOnlyViolation(server.commands), null);
    assert.equal(server.commands.filter((line) => /\sEXAMINE\s/i.test(line)).length, 2);
  } finally {
    await server.close();
  }
});

test("sent recipients return an empty set without selecting a mailbox when none is eligible", async () => {
  const server = await startSyntheticServer({
    folders: [{ name: "INBOX", specialUse: null }],
    messages: [],
    uidvalidity: 7,
  });
  try {
    const result = await fetchSentRecipients(account(server.port), { since, timeoutMs: 5000 });
    assert.equal(result.size, 0);
    assert.ok(!server.commands.some((line) => /\s(?:EXAMINE|SELECT|FETCH)\s/i.test(line)));
    assert.equal(findReadOnlyViolation(server.commands), null);
  } finally {
    await server.close();
  }
});

test("sent recipient transport failure rejects rather than returning a partial contact set", async () => {
  const server = await startSyntheticServer({
    messages: [
      message(1, "Sent", "2026-08-02T00:00:00Z", [`To: ${address("first")}`]),
      message(2, "Sent", "2026-08-02T00:00:00Z", [`To: ${address("second")}`]),
    ],
    uidvalidity: 7,
  });
  server.dropAfterNextFetch(0);
  try {
    await assert.rejects(fetchSentRecipients(account(server.port), { since, timeoutMs: 5000 }));
    assert.equal(findReadOnlyViolation(server.commands), null);
  } finally {
    await server.close();
  }
});
