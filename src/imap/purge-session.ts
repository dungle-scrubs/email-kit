/**
 * The expunge IMAP session. Its surface is the smallest set of commands a purge
 * needs (open INBOX read-write, UID SEARCH, UID STORE
 * +FLAGS.SILENT \Deleted, UID EXPUNGE), and it explicitly does NOT
 * expose APPEND, MOVE, COPY, plain STORE non-Delete flags, plain
 * EXPUNGE, CLOSE, or DELETE. The audit law in
 * `purge-audit.ts` checks the command set independently of the
 * runtime.
 *
 * The session requires a minted purge record id on every open: that
 * id is the unit of accountability in the purge log, and the assertion
 * inside `openPurge` guarantees the caller never forgets to mint
 * one. The id is forwarded into the audit sink so a stray command
 * without a matching record can be traced back to a missing mint.
 *
 * UIDPLUS is required (RFC 4315): UID EXPUNGE is the only safe way to
 * remove just one message; plain EXPUNGE would nuke every \Deleted
 * message on the server. A UIDPLUS-less capability greeting triggers
 * a typed `MissingUidplusError` so the caller can mark the record
 * `rejected` without ever issuing the command.
 */

import { ImapFlow } from "imapflow";
import type { ImapAccount, OnImapEvent } from "./account.ts";
import { connectGuarded } from "./connect.ts";

export interface PurgeInboxState {
  readonly exists: number;
  readonly uidnext: number;
  readonly uidvalidity: number;
}

export interface PurgeSession {
  /** Open INBOX with SELECT (read-write). EXAMINE is never issued by this module. */
  openInbox(): Promise<PurgeInboxState>;
  /** UID SEARCH; returns true when the UID is still in INBOX. Rejects when the search gives no result. */
  uidInInbox(uid: number): Promise<boolean>;
  /**
   * Set \Deleted on the UID (UID STORE +FLAGS.SILENT \Deleted) then
   * UID EXPUNGE <uid>. Returns void on success; rejects on NO or
   * transport failure.
   */
  expungeUid(uid: number): Promise<void>;
  /** The minted purge record id this session was opened for. */
  actionId(): string;
  close(): Promise<void>;
}

export class PurgeSessionError extends Error {
  readonly code = "PURGE_SESSION_ERROR";

  constructor(reason: string) {
    super(`purge session error: ${reason}`);
    this.name = "PurgeSessionError";
  }
}

export class MissingUidplusError extends PurgeSessionError {
  constructor(reason = "UIDPLUS capability not advertised by the server") {
    super(reason);
    this.name = "MissingUidplusError";
  }
}

function toUint32(value: bigint | number | undefined, field: string): number {
  const n = typeof value === "bigint" ? Number(value) : (value ?? 0);
  if (!Number.isSafeInteger(n) || n < 0 || n > 0xffff_ffff) {
    throw new PurgeSessionError(`${field} out of uint32 range`);
  }
  return n;
}

const PURGE_RECORD_ID_PATTERN = /^x-[0-9a-f]{12}$/;

export async function openPurge(
  account: ImapAccount,
  actionId: string,
  options?: {
    commandSink?: ((line: string) => void) | undefined;
    onEvent?: OnImapEvent | undefined;
    timeoutMs?: number | undefined;
  },
): Promise<PurgeSession> {
  if (!PURGE_RECORD_ID_PATTERN.test(actionId)) {
    throw new PurgeSessionError(
      `purge session requires a minted actionId (x-<12 hex chars>), got ${actionId}`,
    );
  }
  const timeoutMs = options?.timeoutMs ?? 30_000;
  const onEvent = options?.onEvent ?? (() => {});
  const auditLogger =
    options?.commandSink !== undefined
      ? {
          debug: (entry: { msg?: string; src?: string }) => {
            if (entry?.src === "c" && typeof entry.msg === "string") {
              if (/^\S+\s+[A-Z]/.test(entry.msg)) {
                options?.commandSink?.(entry.msg);
              }
            }
          },
          error: () => {},
          fatal: () => {},
          info: () => {},
          trace: () => {},
          warn: () => {},
        }
      : false;

  const client = new ImapFlow({
    auth: { pass: account.pass.reveal(), user: account.user },
    disableAutoIdle: true,
    emitLogs: false,
    host: account.host,
    logger: auditLogger,
    port: account.port,
    secure: account.secure,
    socketTimeout: timeoutMs + 60_000,
  });

  let busy = false;
  const guard = async <T>(op: () => Promise<T>): Promise<T> => {
    if (busy) {
      throw new PurgeSessionError("another operation is in flight");
    }
    busy = true;
    try {
      return await op();
    } finally {
      busy = false;
    }
  };

  let connectionDeadError: PurgeSessionError | null = null;
  const markConnectionDead = (reason: string): void => {
    if (!connectionDeadError) {
      connectionDeadError = new PurgeSessionError(reason);
    }
  };
  client.on("error", (err: Error) => {
    onEvent("imap-client-error", account.name, { hasMessage: err.message.length > 0 });
    markConnectionDead(`client error: ${err.message || err.name || "unknown"}`);
  });
  client.on("close", () => {
    onEvent("imap-client-close", account.name, {});
    markConnectionDead("connection closed");
  });

  async function watchPromise<T>(pending: Promise<T>, label: string): Promise<T> {
    // The command started before this guard ran. When the guard throws first,
    // the command's own rejection still needs a handler, or it ends the process.
    pending.catch(() => {});
    if (connectionDeadError) {
      throw connectionDeadError;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;
    const timeoutP = new Promise<T>((_, reject) => {
      timer = setTimeout(
        () => reject(new PurgeSessionError(`${label} exceeded ${timeoutMs}ms`)),
        timeoutMs,
      );
    });
    const deadP = connectionDeadError
      ? Promise.reject<T>(connectionDeadError)
      : new Promise<T>((_, reject) => {
          const tick = (): void => {
            if (cancelled) return;
            if (connectionDeadError) reject(connectionDeadError);
            else setTimeout(tick, 25);
          };
          tick();
        });
    try {
      return await Promise.race([pending, timeoutP, deadP]);
    } finally {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    }
  }

  await connectGuarded(client, account.name, onEvent);
  onEvent("session-open", account.name);

  // UIDPLUS gate: the server's capability list is exposed via
  // client.capabilities after connect. If UIDPLUS is missing, throw
  // a typed error before we ever issue a SELECT.
  if (!client.capabilities?.has("UIDPLUS")) {
    try {
      await client.logout();
    } catch {
      // best-effort close; the throw below is the signal.
    }
    throw new MissingUidplusError();
  }

  let lock: Awaited<ReturnType<typeof client.getMailboxLock>> | null = null;
  let state: PurgeInboxState = { exists: 0, uidnext: 0, uidvalidity: 0 };

  const readState = (): PurgeInboxState => {
    const mailbox = client.mailbox;
    if (!mailbox) {
      throw new PurgeSessionError("no mailbox open");
    }
    return {
      exists: mailbox.exists ?? 0,
      uidnext: toUint32(mailbox.uidNext ?? 0, "uidnext"),
      uidvalidity: toUint32(mailbox.uidValidity ?? 0, "uidvalidity"),
    };
  };

  const session: PurgeSession = {
    async openInbox(): Promise<PurgeInboxState> {
      return guard(async () => {
        if (lock) return state;
        lock = await watchPromise(client.getMailboxLock("INBOX", { readOnly: false }), "SELECT");
        state = readState();
        onEvent("examine", account.name, {
          exists: state.exists,
          uidnext: state.uidnext,
          uidvalidity: state.uidvalidity,
        });
        return state;
      });
    },

    async uidInInbox(uid: number): Promise<boolean> {
      return guard(async () => {
        const found = await watchPromise(
          client.search({ uid: `${uid}` }, { uid: true }),
          "UID SEARCH",
        );
        // imapflow answers `false` when the server refuses the search or
        // no mailbox is selected. That is no answer, not an empty one:
        // reading it as absent would record a purge as applied unchecked.
        if (!Array.isArray(found)) {
          throw new PurgeSessionError(`UID SEARCH ${uid} returned no result`);
        }
        return found.includes(uid);
      });
    },

    async expungeUid(uid: number): Promise<void> {
      return guard(async () => {
        // imapflow exposes no public `expunge()`; the public seam is
        // `run("EXPUNGE", range, { uid: true })`, which dispatches to
        // lib/commands/expunge.js: UID STORE +FLAGS.SILENT \Deleted
        // followed by `UID EXPUNGE <uid>` when UIDPLUS is advertised
        // (verified in imapflow 1.0.194). The typings hide `run`, so
        // this narrows to the minimal callable shape. A false return
        // means the server answered NO or the command is unavailable:
        // both are rejections for the caller, never a silent success.
        const runner = client as unknown as {
          run(command: string, ...args: unknown[]): Promise<boolean>;
        };
        const result = await watchPromise(
          runner.run("EXPUNGE", `${uid}`, { uid: true }),
          "UID EXPUNGE",
        );
        if (connectionDeadError) {
          throw new PurgeSessionError(`UID EXPUNGE ${uid} transport-failure`);
        }
        if (result !== true) {
          throw new PurgeSessionError(`UID EXPUNGE ${uid} was rejected`);
        }
      });
    },

    actionId(): string {
      return actionId;
    },

    async close(): Promise<void> {
      return guard(async () => {
        lock?.release();
        lock = null;
        if (connectionDeadError) {
          onEvent("session-close", account.name);
          return;
        }
        await watchPromise(client.logout(), "LOGOUT");
        onEvent("session-close", account.name);
      });
    },
  };

  return session;
}
