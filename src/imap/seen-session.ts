/**
 * The seen IMAP session. It marks one message read and does nothing else. Its surface is the
 * smallest set of commands that needs: SELECT the message's folder
 * read-write, `UID STORE <uid> +FLAGS.SILENT (\Seen)`, and a
 * `UID FETCH <uid> (FLAGS)` that reads back what the server holds. It
 * never removes or replaces a flag, never sets any flag but `\Seen`,
 * and never moves, copies, appends or expunges.
 *
 * The audit law in `src/imap/seen-audit.ts` checks the command lines
 * independently of this module; the caller collects them through
 * `commandSink` and holds them against the law once the session has
 * closed.
 */

import { ImapFlow } from "imapflow";
import type { ImapAccount, OnImapEvent } from "./account.ts";
import { connectGuarded } from "./connect.ts";

export class SeenSessionError extends Error {
  readonly code = "SEEN_SESSION_ERROR";

  constructor(reason: string) {
    super(`seen session error: ${reason}`);
    this.name = "SeenSessionError";
  }
}

export interface SeenSession {
  /** SELECT the folder read-write; returns its UIDVALIDITY. */
  openFolder(folder: string): Promise<{ readonly uidvalidity: number }>;
  /** Add \Seen to one UID. Rejects when the server refuses it. */
  addSeen(uid: number): Promise<void>;
  /**
   * The UID's flags as the server holds them; null when the server
   * answered and listed no such UID. Rejects when the FETCH gave no answer.
   */
  flags(uid: number): Promise<readonly string[] | null>;
  close(): Promise<void>;
}

export type SeenSessionFactory = (
  account: ImapAccount,
  options: {
    readonly commandSink: (line: string) => void;
    readonly onEvent?: OnImapEvent;
    readonly timeoutMs?: number;
  },
) => Promise<SeenSession>;

function toUint32(value: bigint | number | undefined, field: string): number {
  const n = typeof value === "bigint" ? Number(value) : (value ?? 0);
  if (!Number.isSafeInteger(n) || n < 0 || n > 0xffff_ffff) {
    throw new SeenSessionError(`${field} out of uint32 range`);
  }
  return n;
}

function assertUid(uid: number): void {
  if (!Number.isSafeInteger(uid) || uid < 1 || uid > 0xffff_ffff) {
    throw new SeenSessionError("not a UID");
  }
}

export const openSeenSession: SeenSessionFactory = async (account, options) => {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const onEvent = options.onEvent ?? (() => {});
  const auditLogger = {
    debug: (entry: { msg?: string; src?: string }) => {
      if (entry?.src === "c" && typeof entry.msg === "string") {
        // Every tagged command line, whatever the case of its name: IMAP
        // command names are case-insensitive, and the law must see each one.
        if (/^\S+\s+[A-Za-z]/.test(entry.msg)) {
          options.commandSink(entry.msg);
        }
      }
    },
    error: () => {},
    fatal: () => {},
    info: () => {},
    trace: () => {},
    warn: () => {},
  };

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

  let dead: SeenSessionError | null = null;
  client.on("error", (err: Error) => {
    onEvent("imap-client-error", account.name, { hasMessage: err.message.length > 0 });
    dead = dead ?? new SeenSessionError(`client error: ${err.message || err.name || "unknown"}`);
  });
  client.on("close", () => {
    onEvent("imap-client-close", account.name, {});
    dead = dead ?? new SeenSessionError("connection closed");
  });

  let busy = false;
  /** One operation at a time, each under the time limit. */
  const run = async <T>(label: string, op: () => Promise<T>): Promise<T> => {
    if (dead) throw dead;
    if (busy) throw new SeenSessionError("another operation is in flight");
    busy = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        op(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new SeenSessionError(`${label} exceeded ${timeoutMs}ms`)),
            timeoutMs,
          );
        }),
      ]);
    } finally {
      busy = false;
      if (timer !== null) clearTimeout(timer);
    }
  };

  await connectGuarded(client, account.name, onEvent);
  onEvent("session-open", account.name);

  let lock: Awaited<ReturnType<typeof client.getMailboxLock>> | null = null;

  return {
    async openFolder(folder: string): Promise<{ readonly uidvalidity: number }> {
      return run("SELECT", async () => {
        if (lock !== null) throw new SeenSessionError("a folder is already open");
        lock = await client.getMailboxLock(folder, { readOnly: false });
        const mailbox = client.mailbox;
        if (!mailbox) throw new SeenSessionError("no mailbox open");
        return { uidvalidity: toUint32(mailbox.uidValidity, "uidvalidity") };
      });
    },

    async addSeen(uid: number): Promise<void> {
      assertUid(uid);
      return run("UID STORE", async () => {
        if (lock === null) throw new SeenSessionError("no folder open");
        // imapflow answers false when the server says NO, when the folder
        // does not list \Seen among its permanent flags, or when nothing
        // was sent: each is a refusal, never a success.
        const stored = await client.messageFlagsAdd(`${uid}`, ["\\Seen"], {
          silent: true,
          uid: true,
        });
        if (dead) throw dead;
        if (stored !== true) throw new SeenSessionError("UID STORE was refused");
      });
    },

    async flags(uid: number): Promise<readonly string[] | null> {
      assertUid(uid);
      return run("UID FETCH", async () => {
        if (lock === null) throw new SeenSessionError("no folder open");
        // Not fetchOne: it returns the first untagged FETCH of the
        // command, which can be an unsolicited flag update for another
        // message, and it reads a FETCH that gave up after the server's
        // throttling as an empty answer. The FETCH command itself returns
        // every response it collected, or nothing when it did not run.
        // The typings hide `run`, so this narrows to the callable shape.
        const runner = client as unknown as {
          run(
            command: "FETCH",
            range: string,
            query: { readonly flags: true; readonly uid: true },
            options: { readonly uid: true },
          ): Promise<
            | { readonly list: readonly { readonly flags?: Set<string>; readonly uid?: number }[] }
            | undefined
          >;
        };
        const response = await runner.run(
          "FETCH",
          `${uid}`,
          { flags: true, uid: true },
          { uid: true },
        );
        if (dead) throw dead;
        if (response === undefined || !Array.isArray(response.list)) {
          throw new SeenSessionError("UID FETCH gave no answer");
        }
        const message = response.list.find((candidate) => candidate.uid === uid);
        return message === undefined ? null : [...(message.flags ?? [])];
      });
    },

    async close(): Promise<void> {
      if (busy) throw new SeenSessionError("another operation is in flight");
      lock?.release();
      lock = null;
      if (dead) {
        onEvent("session-close", account.name);
        return;
      }
      try {
        await client.logout();
      } finally {
        onEvent("session-close", account.name);
      }
    },
  };
};
