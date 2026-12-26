import assert from "node:assert/strict";
import { test } from "vitest";
import {
  findMutatingSessionViolation,
  type ImapAccount,
  MutatingSessionError,
  openMutating,
} from "../src/imap/index.ts";
import { type SyntheticServer, startSyntheticServer } from "./synthetic/imap-server.ts";

/**
 * The mutating session against a real synthetic IMAP server: the
 * recorded command lines must all pass the mutating-session audit.
 */

const CREDENTIAL = "super-secret-password-42";

function account(server: SyntheticServer, name: string): ImapAccount {
  return {
    host: "127.0.0.1",
    name,
    pass: { reveal: () => CREDENTIAL },
    port: server.port,
    secure: false,
    user: "user@example.com",
  };
}

test("mutating session: SELECT, UID MOVE, and LIST pass the mutating-session audit", async () => {
  const server = await startSyntheticServer({
    messages: [{ flags: [], internalDate: new Date(), size: 100, uid: 1 }],
    uidvalidity: 7,
  });
  const sink: string[] = [];
  const session = await openMutating(account(server, "fastmail"), {
    commandSink: (line) => sink.push(line),
    timeoutMs: 5000,
  });
  try {
    await session.openInbox();
    const target = await session.resolveTarget("archive");
    assert.equal(target, "Archive");
    await session.moveToFolder(1, target ?? "");
    const snapshot = server.snapshot();
    assert.deepEqual(snapshot.folders, {
      INBOX: [],
      Archive: [1],
      Junk: [],
      Trash: [],
    });
  } finally {
    await session.close().catch(() => {});
    await server.close();
  }
  const violation = findMutatingSessionViolation(sink);
  assert.equal(violation, null, violation ?? "mutating-session audit");
  assert.ok(
    sink.some((c) => /\bSELECT INBOX\b/i.test(c)),
    "session opens via SELECT (not EXAMINE)",
  );
  assert.ok(
    sink.some((c) => /\bUID MOVE\b/i.test(c)),
    "move goes through UID MOVE",
  );
});

test("mutating session: even when the move is rejected, the audit still passes", async () => {
  const server = await startSyntheticServer({
    messages: [{ flags: [], internalDate: new Date(), size: 100, uid: 1 }],
    uidvalidity: 7,
  });
  server.rejectMove();
  const sink: string[] = [];
  const session = await openMutating(account(server, "fastmail"), {
    commandSink: (line) => sink.push(line),
    timeoutMs: 5000,
  });
  try {
    await session.openInbox();
    const target = await session.resolveTarget("archive");
    let caught: unknown = null;
    try {
      await session.moveToFolder(1, target ?? "");
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof Error, "rejection raises an error");
  } finally {
    await session.close().catch(() => {});
    await server.close();
  }
  const violation = findMutatingSessionViolation(sink);
  assert.equal(violation, null, violation ?? "mutating-session audit on rejection");
});

test("mutating session: resolveTarget uses special-use \\Archive in preference to name match", async () => {
  // Server has Archive (special-use \\Archive) AND a name-only "Archive2".
  // The session must resolve Archive, not Archive2.
  const server = await startSyntheticServer({
    folders: [
      { name: "INBOX", specialUse: null },
      { name: "Archive", specialUse: "\\Archive" },
      { name: "Archive2", specialUse: null },
      { name: "Trash", specialUse: "\\Trash" },
      { name: "Junk", specialUse: "\\Junk" },
    ],
    messages: [{ flags: [], internalDate: new Date(), size: 100, uid: 1 }],
    uidvalidity: 7,
  });
  try {
    const session = await openMutating(account(server, "fastmail"));
    try {
      await session.openInbox();
      const target = await session.resolveTarget("archive");
      assert.equal(target, "Archive");
      const trash = await session.resolveTarget("trash");
      assert.equal(trash, "Trash");
      const spam = await session.resolveTarget("spam");
      assert.equal(spam, "Junk");
    } finally {
      await session.close().catch(() => {});
    }
  } finally {
    await server.close();
  }
});

test("mutating session: an undefined MOVE result (no mailbox selected) is a transport failure, not a landing", async () => {
  // imapflow resolves undefined when its own preconditions fail (no
  // mailbox selected, empty range): nothing moved. The session used to
  // return a landing for it and the caller recorded applied.
  const server = await startSyntheticServer({
    messages: [{ flags: [], internalDate: new Date(), size: 100, uid: 1 }],
    uidvalidity: 7,
  });
  const sink: string[] = [];
  const session = await openMutating(account(server, "fastmail"), {
    commandSink: (line) => sink.push(line),
    timeoutMs: 5000,
  });
  try {
    // No mailbox is opened: messageMove's precondition fails and
    // imapflow resolves undefined without sending any command.
    await assert.rejects(
      session.moveToFolder(1, "Archive"),
      (err: unknown) =>
        err instanceof MutatingSessionError &&
        /UID MOVE 1 -> Archive transport-failure \(not selected\)/.test(err.message),
    );
    assert.deepEqual(server.snapshot().folders.INBOX, [1], "nothing moved");
    assert.deepEqual(server.snapshot().folders.Archive, [], "nothing moved");
  } finally {
    await session.close().catch(() => {});
    await server.close();
  }
});

/** A server without MOVE, the way iCloud answers. */
async function moveLessSession(options?: {
  copyOmitsCopyUid?: boolean;
  copyUidNamesOtherSource?: boolean;
  folders?: { name: string; specialUse: string | null }[];
  messages?: { flags: string[]; uid: number }[];
  noPermanentDeleted?: boolean;
  noUidplus?: boolean;
}): Promise<{
  server: SyntheticServer;
  session: Awaited<ReturnType<typeof openMutating>>;
  sink: string[];
}> {
  const server = await startSyntheticServer({
    copyOmitsCopyUid: options?.copyOmitsCopyUid ?? false,
    copyUidNamesOtherSource: options?.copyUidNamesOtherSource ?? false,
    ...(options?.folders === undefined ? {} : { folders: options.folders }),
    folderUidvalidity: { Archive: 9 },
    noPermanentDeleted: options?.noPermanentDeleted ?? false,
    messages: (options?.messages ?? [{ flags: [], uid: 1 }]).map((m) => ({
      flags: m.flags,
      internalDate: new Date(),
      size: 100,
      uid: m.uid,
    })),
    noMove: true,
    noUidplus: options?.noUidplus ?? false,
    uidvalidity: 7,
  });
  const sink: string[] = [];
  const session = await openMutating(account(server, "icloud"), {
    commandSink: (line) => sink.push(line),
    timeoutMs: 5000,
  });
  return { server, session, sink };
}

const sentAny = (sink: readonly string[], pattern: RegExp): boolean =>
  sink.some((line) => pattern.test(line));

test("mutating session: a server without MOVE moves by confirmed copy, then removes the one source UID", async () => {
  // UID 2 already carries \\Deleted: a plain EXPUNGE would remove it too.
  const { server, session, sink } = await moveLessSession({
    messages: [
      { flags: [], uid: 1 },
      { flags: ["\\Deleted"], uid: 2 },
    ],
  });
  try {
    await session.openInbox();
    const landing = await session.moveToFolder(1, "Archive");
    assert.deepEqual(landing, { folder: "Archive", uid: 3, uidvalidity: 9 });
    assert.deepEqual(server.snapshot().folders.INBOX, [2], "only the moved UID left INBOX");
    assert.deepEqual(server.snapshot().folders.Archive, [3], "the copy is in Archive");
    assert.equal(await session.uidInInbox(1), false);
  } finally {
    await session.close().catch(() => {});
    await server.close();
  }
  const order = ["UID COPY 1 ", "UID STORE 1 ", "UID EXPUNGE 1"].map((needle) =>
    sink.findIndex((line) => line.includes(needle)),
  );
  assert.ok(
    order.every((index) => index >= 0) && order.join() === [...order].sort((a, b) => a - b).join(),
    `copy, then store, then expunge: ${sink.join(" | ")}`,
  );
  assert.ok(!sentAny(sink, /\bUID MOVE\b/i), "no UID MOVE on a server without it");
  const violation = findMutatingSessionViolation(sink);
  assert.equal(violation, null, violation ?? "mutating-session audit");
});

test("mutating session: a rejected COPY leaves the source and removes nothing", async () => {
  const { server, session, sink } = await moveLessSession();
  server.rejectCopy();
  try {
    await session.openInbox();
    await assert.rejects(
      session.moveToFolder(1, "Archive"),
      (err: unknown) =>
        err instanceof MutatingSessionError &&
        /UID MOVE 1 -> Archive was rejected$/.test(err.message),
    );
    assert.deepEqual(server.snapshot().folders.INBOX, [1], "source stays");
    assert.deepEqual(server.snapshot().folders.Archive, [], "nothing copied");
  } finally {
    await session.close().catch(() => {});
    await server.close();
  }
  assert.ok(!sentAny(sink, /\b(STORE|EXPUNGE)\b/i), `nothing removed: ${sink.join(" | ")}`);
  const violation = findMutatingSessionViolation(sink);
  assert.equal(violation, null, violation ?? "mutating-session audit");
});

test("mutating session: a COPY the server does not confirm with COPYUID leaves the source", async () => {
  const { server, session, sink } = await moveLessSession({ copyOmitsCopyUid: true });
  try {
    await session.openInbox();
    await assert.rejects(
      session.moveToFolder(1, "Archive"),
      (err: unknown) =>
        err instanceof MutatingSessionError &&
        /was rejected \(copy not confirmed\)/.test(err.message),
    );
    assert.deepEqual(server.snapshot().folders.INBOX, [1], "source stays");
  } finally {
    await session.close().catch(() => {});
    await server.close();
  }
  assert.ok(!sentAny(sink, /\b(STORE|EXPUNGE)\b/i), `nothing removed: ${sink.join(" | ")}`);
});

test("mutating session: without MOVE and without UIDPLUS the move is refused before any command", async () => {
  // Without UIDPLUS there is no UID EXPUNGE: removing the source would
  // take a plain EXPUNGE, which removes every \\Deleted message.
  const { server, session, sink } = await moveLessSession({ noUidplus: true });
  try {
    await session.openInbox();
    await assert.rejects(
      session.moveToFolder(1, "Archive"),
      (err: unknown) =>
        err instanceof MutatingSessionError &&
        /was rejected \(server lacks MOVE and UIDPLUS\)/.test(err.message),
    );
    assert.deepEqual(server.snapshot().folders.INBOX, [1], "nothing moved");
    assert.deepEqual(server.snapshot().folders.Archive, [], "nothing copied");
  } finally {
    await session.close().catch(() => {});
    await server.close();
  }
  assert.ok(!sentAny(sink, /\b(COPY|STORE|EXPUNGE)\b/i), `nothing sent: ${sink.join(" | ")}`);
});

test("mutating session: a source the server will not flag \\Deleted is reported, not recorded as moved", async () => {
  const { server, session } = await moveLessSession();
  server.rejectStore();
  try {
    await session.openInbox();
    await assert.rejects(
      session.moveToFolder(1, "Archive"),
      (err: unknown) =>
        err instanceof MutatingSessionError &&
        /was rejected \(source not removed\)/.test(err.message),
    );
    assert.deepEqual(server.snapshot().folders.INBOX, [1], "source stays in INBOX");
  } finally {
    await session.close().catch(() => {});
    await server.close();
  }
});

test("mutating session: a removal the server cannot be asked about is unverified, never a landing", async () => {
  // The STORE is refused, so the EXPUNGE removes nothing, and the
  // SEARCH that would show it fails too: imapflow answers false. The
  // move must not report a landing while the source is still there.
  const { server, session } = await moveLessSession();
  server.rejectStore();
  server.rejectSearch();
  try {
    await session.openInbox();
    await assert.rejects(
      session.moveToFolder(1, "Archive"),
      (err: unknown) =>
        err instanceof MutatingSessionError &&
        /transport-failure \(source removal unverified\)/.test(err.message) &&
        !/was rejected/.test(err.message),
    );
    assert.deepEqual(server.snapshot().folders.INBOX, [1], "source is still in INBOX");
  } finally {
    await session.close().catch(() => {});
    await server.close();
  }
});

test("mutating session: a mailbox that cannot remove mail is turned away before the copy", async () => {
  // Refused moves are retried every few minutes: copying first and
  // failing at the removal would add a duplicate on every retry.
  const { server, session, sink } = await moveLessSession({ noPermanentDeleted: true });
  try {
    await session.openInbox();
    await assert.rejects(
      session.moveToFolder(1, "Archive"),
      (err: unknown) =>
        err instanceof MutatingSessionError &&
        /was rejected \(source mailbox cannot remove mail\)/.test(err.message),
    );
    assert.deepEqual(server.snapshot().folders.INBOX, [1], "nothing moved");
    assert.deepEqual(server.snapshot().folders.Archive, [], "nothing copied");
  } finally {
    await session.close().catch(() => {});
    await server.close();
  }
  assert.ok(!sentAny(sink, /\b(COPY|STORE|EXPUNGE)\b/i), `nothing sent: ${sink.join(" | ")}`);
});

test("mutating session: the copy-then-remove move reaches a folder whose name has a space", async () => {
  // iCloud's trash is "Deleted Messages".
  const { server, session, sink } = await moveLessSession({
    folders: [
      { name: "INBOX", specialUse: null },
      { name: "Archive", specialUse: "\\Archive" },
      { name: "Deleted Messages", specialUse: "\\Trash" },
      { name: "Junk", specialUse: "\\Junk" },
    ],
  });
  try {
    await session.openInbox();
    const target = await session.resolveTarget("trash");
    assert.equal(target, "Deleted Messages");
    const landing = await session.moveToFolder(1, target ?? "");
    assert.equal(landing.folder, "Deleted Messages");
    assert.deepEqual(server.snapshot().folders.INBOX, []);
    assert.deepEqual(server.snapshot().folders["Deleted Messages"], [landing.uid]);
  } finally {
    await session.close().catch(() => {});
    await server.close();
  }
  const violation = findMutatingSessionViolation(sink);
  assert.equal(violation, null, violation ?? "mutating-session audit");
});

test("mutating session: a COPYUID that maps another source UID confirms nothing, and the source stays", async () => {
  // The reply carries a valid destination UIDVALIDITY, so only the
  // per-UID mapping check stands between this and a removal.
  const { server, session, sink } = await moveLessSession({ copyUidNamesOtherSource: true });
  try {
    await session.openInbox();
    await assert.rejects(
      session.moveToFolder(1, "Archive"),
      (err: unknown) =>
        err instanceof MutatingSessionError &&
        /was rejected \(copy not confirmed\)/.test(err.message),
    );
    assert.deepEqual(server.snapshot().folders.INBOX, [1], "source stays");
  } finally {
    await session.close().catch(() => {});
    await server.close();
  }
  assert.ok(!sentAny(sink, /\b(STORE|EXPUNGE)\b/i), `nothing removed: ${sink.join(" | ")}`);
});
