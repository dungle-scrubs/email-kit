import assert from "node:assert/strict";
import { test } from "vitest";
import { findMutatingSessionViolation, findReadOnlyViolation } from "../src/imap/index.ts";

/**
 * The mutating-session law: the read-only allowlist plus SELECT and
 * UID MOVE; EXPUNGE/STORE/APPEND/COPY/DELETE are forbidden anywhere
 * on a mutating-session line. The read-only law's tests must still
 * pass unchanged.
 */

test("accepts the read-only allowlist as a starting point", () => {
  assert.equal(findMutatingSessionViolation(["a1 LOGIN user pass"]), null);
  assert.equal(findMutatingSessionViolation(["a2 SELECT INBOX"]), null);
  assert.equal(findMutatingSessionViolation(["a3 UID SEARCH UID 1"]), null);
  assert.equal(findMutatingSessionViolation(["a4 UID FETCH 1:25 (UID FLAGS)"]), null);
  assert.equal(findMutatingSessionViolation(['a5 LIST "" "*" RETURN (SPECIAL-USE)']), null);
  assert.equal(findMutatingSessionViolation(["a6 IDLE"]), null);
});

test("accepts UID MOVE (the only mutating verb a move uses)", () => {
  assert.equal(findMutatingSessionViolation(["a1 UID MOVE 7 Archive"]), null);
  assert.equal(
    findMutatingSessionViolation(['a1 UID MOVE 7 "Junk Email"']),
    null,
    "quoted folder is fine",
  );
});

test("rejects every shape the mutating-session surface must forbid", () => {
  // Each forbidden command produces a non-null violation (the message
  // wording is the law's call; the contract is "the law rejects it").
  for (const line of [
    "a1 EXPUNGE",
    "a1 CLOSE",
    "a1 STORE 1 +FLAGS (\\Seen)",
    "a1 APPEND INBOX {10}",
    "a1 COPY 1:5 Archive",
    "a1 DELETE INBOX",
    // The copy-then-remove commands outside their one legal shape.
    "a1 UID COPY 1:5 Archive",
    "a1 UID STORE 7 +FLAGS (\\Deleted)",
    "a1 UID EXPUNGE 7",
  ]) {
    const violation = findMutatingSessionViolation([line]);
    assert.ok(violation?.includes(line), `expected rejection of ${line}, got ${violation}`);
  }
});

test("rejects bare MOVE (without the UID prefix)", () => {
  assert.equal(
    findMutatingSessionViolation(["a1 MOVE 1 Archive"]),
    "command not in mutating-session allowlist: a1 MOVE 1 Archive",
  );
});

test("rejects non-PEEK body fetches just like the read-only law does", () => {
  assert.equal(
    findMutatingSessionViolation(["a1 UID FETCH 1 (BODY[1])"]),
    "fetch requests a non-PEEK body item (sets \\Seen): a1 UID FETCH 1 (BODY[1])",
  );
  assert.equal(findMutatingSessionViolation(["a1 UID FETCH 1 (BODY.PEEK[1]<0.1024>)"]), null);
});

test("the read-only law's own tests still pass unchanged (regression)", () => {
  // Mirror the read-only law's own tests verbatim.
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

test("accepts the confirmed copy-then-remove of one UID", () => {
  assert.equal(
    findMutatingSessionViolation([
      "a1 SELECT INBOX",
      "a2 UID COPY 7 Archive",
      "a3 UID STORE 7 +FLAGS (\\Deleted)",
      "a4 UID EXPUNGE 7",
      'a5 UID COPY 8 "Deleted Messages"',
      "a6 UID STORE 8 +FLAGS.SILENT (\\Deleted)",
      "a7 UID EXPUNGE 8",
    ]),
    null,
  );
});

test("rejects a removal that no copy of the same UID precedes, and any other STORE", () => {
  for (const [lines, offender] of [
    [["a1 UID COPY 7 Archive", "a2 UID EXPUNGE 8"], "a2 UID EXPUNGE 8"],
    // No STORE of the UID before its EXPUNGE.
    [["a1 UID COPY 7 Archive", "a2 UID EXPUNGE 7"], "a2 UID EXPUNGE 7"],
    // UID 7 in another mailbox is another message: SELECT ends the sequence.
    [
      ["a1 UID COPY 7 Archive", "a2 SELECT Other", "a3 UID STORE 7 +FLAGS (\\Deleted)"],
      "a3 UID STORE 7",
    ],
    [
      [
        "a1 UID COPY 7 Archive",
        "a2 UID STORE 7 +FLAGS (\\Deleted)",
        "a3 EXAMINE Other",
        "a4 UID EXPUNGE 7",
      ],
      "a4 UID EXPUNGE 7",
    ],
    // One copy authorizes one removal.
    [
      [
        "a1 UID COPY 7 Archive",
        "a2 UID STORE 7 +FLAGS (\\Deleted)",
        "a3 UID EXPUNGE 7",
        "a4 UID EXPUNGE 7",
      ],
      "a4 UID EXPUNGE 7",
    ],
    [["a1 UID EXPUNGE 7", "a2 UID COPY 7 Archive"], "a1 UID EXPUNGE 7"],
    [["a1 UID COPY 7 Archive", "a2 UID STORE 8 +FLAGS (\\Deleted)"], "a2 UID STORE 8"],
    [["a1 UID COPY 7 Archive", "a2 UID STORE 7 +FLAGS (\\Seen)"], "a2 UID STORE 7"],
    [["a1 UID COPY 7 Archive", "a2 UID STORE 7 +FLAGS (\\Deleted \\Seen)"], "a2 UID STORE 7"],
    [["a1 UID COPY 7 Archive", "a2 UID STORE 7 -FLAGS (\\Deleted)"], "a2 UID STORE 7"],
    [["a1 UID COPY 7 Archive", "a2 UID STORE 7 FLAGS (\\Deleted)"], "a2 UID STORE 7"],
    [["a1 UID COPY 7 Archive", "a2 UID EXPUNGE 7:9"], "a2 UID EXPUNGE 7:9"],
    [["a1 UID COPY 7 Archive", "a2 UID STORE 7,8 +FLAGS (\\Deleted)"], "a2 UID STORE 7,8"],
  ] as const) {
    const violation = findMutatingSessionViolation(lines);
    assert.ok(violation?.includes(offender), `expected rejection of ${offender}, got ${violation}`);
  }
});
