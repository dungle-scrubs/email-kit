import assert from "node:assert/strict";
import { test } from "vitest";
import { findMutatingSessionViolation, type ImapAccount, openMutating } from "../src/imap/index.ts";
import { startSyntheticServer } from "./synthetic/imap-server.ts";

const CREDENTIAL = "synthetic-test-password";

function syntheticAccount(name: string, port: number): ImapAccount {
  return {
    host: "127.0.0.1",
    name,
    pass: { reveal: () => CREDENTIAL },
    port,
    secure: false,
    user: "synthetic@example.test",
  };
}

function sessionHarness(options?: {
  folderUidvalidity?: Record<string, number>;
  messages?: Array<{ folder?: string; messageId: string; uid: number }>;
  moveReportsCopyUid?: boolean;
  noMove?: boolean;
}) {
  return startSyntheticServer({
    ...(options?.noMove === undefined ? {} : { noMove: options.noMove }),
    ...(options?.folderUidvalidity === undefined
      ? {}
      : { folderUidvalidity: options.folderUidvalidity }),
    messages: (options?.messages ?? [{ messageId: "<m-1@x.test>", uid: 1 }]).map((m) => ({
      flags: [],
      ...(m.folder === undefined ? {} : { folder: m.folder }),
      internalDate: new Date(Date.UTC(2026, 9, 30, 0, 0, m.uid)),
      raw: [
        `Message-ID: ${m.messageId}`,
        "From: Sender <s@example.test>",
        "Subject: Subject",
        "",
        "Body",
        "",
      ].join("\r\n"),
      size: 100,
      uid: m.uid,
    })),
    ...(options?.moveReportsCopyUid === undefined
      ? {}
      : { moveReportsCopyUid: options.moveReportsCopyUid }),
    uidvalidity: 7,
  });
}

test("put back by the stored UID moves to INBOX and reports the new UID", async () => {
  const server = await sessionHarness({
    folderUidvalidity: { Archive: 9 },
    messages: [{ folder: "Archive", messageId: "<m-1@x.test>", uid: 3 }],
    moveReportsCopyUid: true,
  });
  const sink: string[] = [];
  const session = await openMutating(syntheticAccount("fastmail", server.port), {
    commandSink: (line) => sink.push(line),
    timeoutMs: 5000,
  });
  try {
    const outcome = await session.putBackToInbox({
      folder: "Archive",
      messageId: "<m-1@x.test>",
      uid: 3,
      uidvalidity: 9,
    });
    assert.deepEqual(outcome, { inboxUid: 4, inboxUidvalidity: 7, moved: true, movedUid: 3 });
    assert.deepEqual(server.snapshot().folders.Archive, []);
    assert.deepEqual(server.snapshot().folders.INBOX, [4]);
  } finally {
    await session.close().catch(() => {});
  }
  await server.close();
  const violation = findMutatingSessionViolation(sink);
  assert.equal(violation, null, violation ?? "mutating-session audit");
});

test("put back on a server without MOVE copies to INBOX, then removes the one source UID", async () => {
  // iCloud advertises no MOVE. A second message in
  // Archive proves only the put-back UID leaves the folder.
  const server = await sessionHarness({
    folderUidvalidity: { Archive: 9 },
    messages: [
      { folder: "Archive", messageId: "<m-1@x.test>", uid: 3 },
      { folder: "Archive", messageId: "<m-2@x.test>", uid: 4 },
    ],
    noMove: true,
  });
  const sink: string[] = [];
  const session = await openMutating(syntheticAccount("icloud", server.port), {
    commandSink: (line) => sink.push(line),
    timeoutMs: 5000,
  });
  try {
    const outcome = await session.putBackToInbox({
      folder: "Archive",
      messageId: "<m-1@x.test>",
      uid: 3,
      uidvalidity: 9,
    });
    assert.deepEqual(outcome, { inboxUid: 5, inboxUidvalidity: 7, moved: true, movedUid: 3 });
    assert.deepEqual(server.snapshot().folders.Archive, [4]);
    assert.deepEqual(server.snapshot().folders.INBOX, [5]);
  } finally {
    await session.close().catch(() => {});
    await server.close();
  }
  assert.ok(!sink.some((line) => /\bUID MOVE\b/i.test(line)), "no UID MOVE on a server without it");
  const violation = findMutatingSessionViolation(sink);
  assert.equal(violation, null, violation ?? "mutating-session audit");
});

test("put back on a server without MOVE leaves the message in its folder when the COPY is refused", async () => {
  // imapflow's own MOVE fallback would remove the source here.
  const server = await sessionHarness({
    folderUidvalidity: { Archive: 9 },
    messages: [{ folder: "Archive", messageId: "<m-1@x.test>", uid: 3 }],
    noMove: true,
  });
  server.rejectCopy();
  const sink: string[] = [];
  const session = await openMutating(syntheticAccount("icloud", server.port), {
    commandSink: (line) => sink.push(line),
    timeoutMs: 5000,
  });
  try {
    await assert.rejects(
      session.putBackToInbox({
        folder: "Archive",
        messageId: "<m-1@x.test>",
        uid: 3,
        uidvalidity: 9,
      }),
      /UID MOVE 3 -> INBOX was rejected$/,
    );
    assert.deepEqual(server.snapshot().folders.Archive, [3], "the message stays in Archive");
    assert.deepEqual(server.snapshot().folders.INBOX, [], "nothing reached INBOX");
  } finally {
    await session.close().catch(() => {});
    await server.close();
  }
  assert.ok(!sink.some((line) => /\b(STORE|EXPUNGE)\b/i.test(line)), "nothing removed");
});

test("UIDVALIDITY changed or no stored UID falls back to Message-ID", async () => {
  // The folder was rebuilt: its UIDVALIDITY no longer matches the stored
  // one, so the stored UID is meaningless and the locate is by header.
  const server = await sessionHarness({
    folderUidvalidity: { Archive: 10 },
    messages: [{ folder: "Archive", messageId: "<m-1@x.test>", uid: 8 }],
  });
  server.setFolderUidvalidity("Archive", 10);
  try {
    const session = await openMutating(syntheticAccount("fastmail", server.port), {
      timeoutMs: 5000,
    });
    try {
      const outcome = await session.putBackToInbox({
        folder: "Archive",
        messageId: "<m-1@x.test>",
        uid: 3,
        uidvalidity: 9,
      });
      assert.deepEqual(outcome, { inboxUid: 8, inboxUidvalidity: 7, moved: true, movedUid: 8 });
      // No stored UID at all: the same Message-ID path. Move the message
      // out again first (moveToFolder acts on the OPEN mailbox, so
      // INBOX must be selected), then put it back with no stored UID.
      await session.openMailbox("INBOX");
      await session.moveToFolder(8, "Archive");
      const noUid = await session.putBackToInbox({
        folder: "Archive",
        messageId: "<m-1@x.test>",
        uid: null,
        uidvalidity: null,
      });
      assert.deepEqual(noUid, { inboxUid: 8, inboxUidvalidity: 7, moved: true, movedUid: 8 });
    } finally {
      await session.close().catch(() => {});
    }
  } finally {
    await server.close();
  }
});

test("a stored UID gone from an unchanged folder never moves another copy of the Message-ID", async () => {
  // The moved copy (UID 8) has left the Archive, and the folder was not
  // rebuilt. Another message there carries the same Message-ID.
  const server = await sessionHarness({
    messages: [
      { messageId: "<other@x.test>", uid: 1 },
      { folder: "Archive", messageId: "<m-1@x.test>", uid: 9 },
    ],
  });
  try {
    const session = await openMutating(syntheticAccount("fastmail", server.port), {
      timeoutMs: 5000,
    });
    try {
      const outcome = await session.putBackToInbox({
        folder: "Archive",
        messageId: "<m-1@x.test>",
        uid: 8,
        uidvalidity: 7,
      });
      assert.deepEqual(outcome, { moved: false, refused: "ambiguous" });
      assert.deepEqual(server.snapshot().folders.Archive, [9]);
      assert.deepEqual(server.snapshot().folders.INBOX, [1]);
    } finally {
      await session.close().catch(() => {});
    }
  } finally {
    await server.close();
  }
});

test("a stored UID gone while its Message-ID is still in the folder is not answered by an INBOX copy", async () => {
  // Two messages with the Message-ID are still in Trash and a third copy
  // sits in INBOX. The INBOX copy is not proof that the undo landed.
  const server = await sessionHarness({
    messages: [
      { messageId: "<m-1@x.test>", uid: 1 },
      { folder: "Trash", messageId: "<m-1@x.test>", uid: 9 },
      { folder: "Trash", messageId: "<m-1@x.test>", uid: 10 },
    ],
  });
  try {
    const session = await openMutating(syntheticAccount("fastmail", server.port), {
      timeoutMs: 5000,
    });
    try {
      const outcome = await session.putBackToInbox({
        folder: "Trash",
        messageId: "<m-1@x.test>",
        uid: 8,
        uidvalidity: 7,
      });
      assert.deepEqual(outcome, { moved: false, refused: "ambiguous" });
      assert.deepEqual(server.snapshot().folders.Trash, [9, 10]);
      assert.deepEqual(server.snapshot().folders.INBOX, [1]);
    } finally {
      await session.close().catch(() => {});
    }
  } finally {
    await server.close();
  }
});

test("not-found, ambiguous and no-message-id refuse without moving", async () => {
  const server = await sessionHarness({
    folderUidvalidity: { Archive: 9 },
    messages: [
      { folder: "Archive", messageId: "<dup@x.test>", uid: 3 },
      { folder: "Archive", messageId: "<dup@x.test>", uid: 4 },
      { folder: "Archive", messageId: "<m-5@x.test>", uid: 5 },
    ],
  });
  try {
    const session = await openMutating(syntheticAccount("fastmail", server.port), {
      timeoutMs: 5000,
    });
    try {
      // A stored UID that no longer exists: the Message-ID fallback
      // finds nothing with that id.
      assert.deepEqual(
        await session.putBackToInbox({
          folder: "Archive",
          messageId: "<gone@x.test>",
          uid: 99,
          uidvalidity: 9,
        }),
        { moved: false, refused: "not-found" },
      );
      // Two copies of one Message-ID: exactly one match or refuse.
      assert.deepEqual(
        await session.putBackToInbox({
          folder: "Archive",
          messageId: "<dup@x.test>",
          uid: null,
          uidvalidity: null,
        }),
        { moved: false, refused: "ambiguous" },
      );
      // Nothing to locate by when the stored UID is unusable.
      assert.deepEqual(
        await session.putBackToInbox({
          folder: "Archive",
          messageId: null,
          uid: 99,
          uidvalidity: 9,
        }),
        { moved: false, refused: "no-message-id" },
      );
      assert.deepEqual(server.snapshot().folders.Archive, [3, 4, 5], "nothing moved");
    } finally {
      await session.close().catch(() => {});
    }
  } finally {
    await server.close();
  }
});

test("two INBOX copies of one Message-ID never complete a put-back as one identity", async () => {
  // The source folder holds nothing (the stored UID is gone), and INBOX
  // holds two copies of the Message-ID: the recovery must refuse, not
  // keep one arbitrary copy.
  const server = await sessionHarness({
    folderUidvalidity: { Archive: 9 },
    messages: [
      { folder: "INBOX", messageId: "<dup@x.test>", uid: 1 },
      { folder: "INBOX", messageId: "<dup@x.test>", uid: 2 },
    ],
  });
  try {
    const session = await openMutating(syntheticAccount("fastmail", server.port), {
      timeoutMs: 5000,
    });
    try {
      assert.deepEqual(
        await session.putBackToInbox({
          folder: "Archive",
          messageId: "<dup@x.test>",
          uid: 99,
          uidvalidity: 9,
        }),
        { moved: false, refused: "not-found" },
        "a duplicate INBOX copy is not a recovery match",
      );
      // The same law after a move: the put-back's INBOX locate finds two
      // copies and reports no identity instead of naming the wrong one.
      const moved = await session.putBackToInbox({
        folder: "INBOX",
        messageId: "<dup@x.test>",
        uid: 1,
        uidvalidity: 7,
      });
      assert.ok(moved.moved);
      if (!moved.moved) throw new Error("unreachable");
      assert.equal(moved.inboxUid, null, "an ambiguous INBOX locate names no identity");
      assert.equal(moved.inboxUidvalidity, null);
    } finally {
      await session.close().catch(() => {});
    }
  } finally {
    await server.close();
  }
});

test("put back issues no command beyond SELECT, UID SEARCH and UID MOVE", async () => {
  const server = await sessionHarness({
    folderUidvalidity: { Archive: 9 },
    messages: [{ folder: "Archive", messageId: "<m-1@x.test>", uid: 3 }],
  });
  const sink: string[] = [];
  const session = await openMutating(syntheticAccount("fastmail", server.port), {
    commandSink: (line) => sink.push(line),
    timeoutMs: 5000,
  });
  const handshake = sink.length;
  let operationLines: string[] = [];
  try {
    await session.putBackToInbox({
      folder: "Archive",
      messageId: "<m-1@x.test>",
      uid: null,
      uidvalidity: null,
    });
    operationLines = sink.slice(handshake);
  } finally {
    await session.close().catch(() => {});
  }
  await server.close();
  for (const line of operationLines) {
    // imapflow's mailbox-open machinery resolves a non-INBOX path with a
    // one-path LIST/LSUB pair before its SELECT (the same pair
    // openMailbox emits); the operation itself adds nothing beyond
    // SELECT, UID SEARCH and UID MOVE.
    assert.match(
      line,
      /^\S+ (SELECT|UID SEARCH|UID MOVE|(LIST|LSUB) "" "Archive")/i,
      `put back issued a command beyond the law: ${line}`,
    );
  }
  const violation = findMutatingSessionViolation(sink);
  assert.equal(violation, null, violation ?? "mutating-session audit");
});
