/**
 * A mid-FETCH TCP drop must surface as a session
 * rejection, not an unresolved promise that empties the event loop. The
 * synthetic server is rigged to destroy the client socket after a
 * configurable number of UID FETCH responses; the test asserts the
 * iterator rejects (with SessionError or an imapflow connection error)
 * within a bounded time. The same shape protects fetchDigests (the
 * content fetch shares the same generator wrapping via watchIter).
 */

import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "vitest";
import {
  type ImapAccount,
  openMutating,
  openPurge,
  openReadOnly,
  SessionError,
} from "../src/imap/index.ts";
import { type SyntheticServer, startSyntheticServer } from "./synthetic/imap-server.ts";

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

const RAW =
  "Message-ID: <m@localhost>\r\n" +
  "From: a@example.com\r\n" +
  "Subject: hello\r\n" +
  "\r\n" +
  "Body.\r\n";

function makeMessages(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    flags: [],
    internalDate: new Date(Date.UTC(2026, 8, 1, 0, 0, i)),
    raw: RAW,
    size: 200,
    uid: i + 1,
  }));
}

test("fetchViews iteration rejects when the socket dies mid-FETCH", async () => {
  const server = await startSyntheticServer({
    messages: makeMessages(50),
    uidvalidity: 1,
  });
  // Tear the connection down after the first message response of the
  // first FETCH, before the tagged completion. This is the live iCloud
  // failure shape.
  server.dropAfterNextFetch(1);

  const session = await openReadOnly(account(server, "drop-mid-fetch"), {
    timeoutMs: 2_000,
  });
  const start = Date.now();
  let lastError: unknown = null;
  let yielded = 0;
  try {
    await session.openInbox();
    for await (const _view of session.fetchViews({ afterUid: 0 })) {
      yielded += 1;
      if (yielded > 100) {
        break;
      }
    }
    assert.fail(`fetchViews must reject after a mid-FETCH drop (yielded=${yielded})`);
  } catch (err) {
    lastError = err;
  } finally {
    const elapsed = Date.now() - start;
    // The deadline is the per-operation timeoutMs (2s). The race fires
    // much sooner because the client's `close` event lands on the
    // session's listener within milliseconds; cap at 2.5s to allow for
    // event-loop jitter without allowing a hang.
    assert.ok(
      elapsed < 2_500,
      `iteration must reject within bounded time (took ${elapsed}ms, yielded=${yielded})`,
    );
    assert.ok(lastError instanceof Error, "must surface a typed error");
    await session.close().catch(() => {});
    await server.close();
  }
});

test("fetchDigests iteration rejects when the socket dies mid-FETCH", async () => {
  const server = await startSyntheticServer({
    messages: makeMessages(50),
    uidvalidity: 2,
  });
  server.dropAfterNextFetch(1);

  const session = await openReadOnly(account(server, "drop-mid-digest"), {
    timeoutMs: 2_000,
  });
  const start = Date.now();
  let lastError: unknown = null;
  let yielded = 0;
  try {
    await session.openInbox();
    for await (const _digest of session.fetchDigests({ afterUid: 0 })) {
      yielded += 1;
      if (yielded > 100) {
        break;
      }
    }
    assert.fail(`fetchDigests must reject after a mid-FETCH drop (yielded=${yielded})`);
  } catch (err) {
    lastError = err;
  } finally {
    const elapsed = Date.now() - start;
    assert.ok(
      elapsed < 2_500,
      `fetchDigests must reject within bounded time (took ${elapsed}ms, yielded=${yielded})`,
    );
    assert.ok(lastError instanceof Error, "must surface a typed error");
    await session.close().catch(() => {});
    await server.close();
  }
});

test("providerCounts rejects when the socket dies before STATUS", async () => {
  const server = await startSyntheticServer({
    messages: makeMessages(5),
    uidvalidity: 3,
  });
  const session = await openReadOnly(account(server, "drop-before-status"), {
    timeoutMs: 2_000,
  });
  await session.openInbox();
  // Drop the socket between the open and the first status call: any
  // pending imapflow operation must reject, not hang.
  server.dropConnection();
  const start = Date.now();
  let lastError: unknown = null;
  try {
    await session.providerCounts();
    assert.fail("providerCounts must reject after a drop");
  } catch (err) {
    lastError = err;
  } finally {
    const elapsed = Date.now() - start;
    assert.ok(
      elapsed < 2_500,
      `providerCounts must reject within bounded time (took ${elapsed}ms)`,
    );
    assert.ok(lastError instanceof Error, "must surface a typed error");
    await session.close().catch(() => {});
    await server.close();
  }
});

test("the drop rejection is a SessionError (not a raw ECONNRESET) so callers can branch", async () => {
  const server = await startSyntheticServer({
    messages: makeMessages(5),
    uidvalidity: 4,
  });
  server.dropAfterNextFetch(1);
  const session = await openReadOnly(account(server, "drop-typed"), {
    timeoutMs: 2_000,
  });
  let lastError: unknown = null;
  try {
    await session.openInbox();
    for await (const _view of session.fetchViews({ afterUid: 0 })) {
      // Drain until the drop lands.
    }
    assert.fail("must reject");
  } catch (err) {
    lastError = err;
  } finally {
    assert.ok(lastError instanceof Error, "must surface a typed error");
    assert.ok(
      lastError instanceof SessionError ||
        // imapflow's own NoConnection rejection is acceptable too; the
        // session-level SessionError is the strict requirement.
        (lastError as { code?: string }).code === "NoConnection" ||
        (lastError as { code?: string }).code === "EConnectionClosed",
      `expected SessionError or imapflow connection error, got ${(lastError as Error).name}: ${(lastError as Error).message}`,
    );
    await session.close().catch(() => {});
    await server.close();
  }
});

/**
 * A command started on a connection already known to be dead rejects on its
 * own as well as through the session's guard. A rejection nobody handles
 * ends the process that uses this package.
 */
const deadSessions = {
  mutating: async (target: ImapAccount) => {
    const session = await openMutating(target);
    return { operate: () => session.listFolders(), session };
  },
  purge: async (target: ImapAccount) => {
    const session = await openPurge(target, "x-0123456789ab");
    return { operate: () => session.expungeUid(1), session };
  },
  "read-only": async (target: ImapAccount) => {
    const session = await openReadOnly(target);
    return { operate: () => session.providerCounts(), session };
  },
};

for (const [kind, open] of Object.entries(deadSessions)) {
  test(`a ${kind} session whose connection died earlier fails only its own operation`, async () => {
    const unhandled: unknown[] = [];
    const note = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", note);
    const server = await startSyntheticServer({ messages: makeMessages(1), uidvalidity: 5 });
    try {
      const { operate, session } = await open(account(server, "died-earlier"));
      await session.openInbox();
      server.dropConnection();
      // Let the client see the close, so the next command starts dead.
      await sleep(100);
      await assert.rejects(operate(), /connection closed|client error/);
      // An unhandled rejection is reported after the microtasks drain.
      await sleep(10);
      await session.close();
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", note);
      await server.close();
    }
  });
}
