import assert from "node:assert/strict";
import { test } from "vitest";
import { type Digest, makeDigest } from "../src/imap/index.ts";

const base = {
  account: "fastmail",
  flags: ["\\Seen", "\\Answered", "JunkKeyword"] as string[],
  internalDate: new Date("2026-09-01T12:00:00.000Z"),
  size: 1234,
  uid: 42,
  uidvalidity: 7,
};

test("builds the six-field record with an ISO date", () => {
  const d: Digest = makeDigest(base);
  assert.deepEqual(
    { ...d, flags: [...d.flags] },
    {
      account: "fastmail",
      flags: ["\\Answered", "\\Seen"],
      internalDate: "2026-09-01T12:00:00.000Z",
      size: 1234,
      uid: 42,
      uidvalidity: 7,
    },
  );
});

test("drops user keywords and duplicates, keeps system flags only", () => {
  const d = makeDigest({ ...base, flags: ["\\Flagged", "\\Flagged", "$MailFlag2024", "\\Draft"] });
  assert.deepEqual([...d.flags], ["\\Draft", "\\Flagged"]);
});

test("a foreign field cannot survive construction", () => {
  const sneaky = {
    ...base,
    subject: "CONFIDENTIAL-SUBJECT",
  } as unknown as Parameters<typeof makeDigest>[0];
  const d = makeDigest(sneaky);
  const json = JSON.stringify(d);
  assert.ok(!json.includes("CONFIDENTIAL-SUBJECT"), "extra field must not survive");
  assert.deepEqual(Object.keys(d).sort(), [
    "account",
    "flags",
    "internalDate",
    "size",
    "uid",
    "uidvalidity",
  ]);
});

test("rejects invalid identity numbers", () => {
  assert.throws(() => makeDigest({ ...base, uid: 0 }), /uid/);
  assert.throws(() => makeDigest({ ...base, uid: 1.5 }), /uid/);
  assert.throws(() => makeDigest({ ...base, uidvalidity: 0 }), /uidvalidity/);
  assert.throws(() => makeDigest({ ...base, uidvalidity: 2 ** 32 }), /uidvalidity/);
});

test("rejects invalid size and date", () => {
  assert.throws(() => makeDigest({ ...base, size: -1 }), /size/);
  assert.throws(() => makeDigest({ ...base, size: Number.NaN }), /size/);
  assert.throws(() => makeDigest({ ...base, internalDate: new Date(Number.NaN) }), /internalDate/);
});

test("rejects account names outside the named-key shape", () => {
  assert.throws(() => makeDigest({ ...base, account: "x; DROP TABLE" }), /account/);
  assert.throws(() => makeDigest({ ...base, account: "Fast Mail" }), /account/);
});
