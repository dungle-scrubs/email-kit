/**
 * The reversible-move IMAP session. Its surface is the smallest set of moves
 * an app needs (open INBOX read-write, UID SEARCH, UID MOVE,
 * LIST with special-use), plus Put back: one operation
 * that moves a single message from a named source folder back to
 * INBOX. It explicitly does NOT
 * expose expunge, store, append, copy, or delete as operations. The
 * audit law in `move-audit.ts` checks the contract
 * independently of the runtime.
 *
 * A server that advertises MOVE (RFC 6851; Fastmail) moves with one
 * UID MOVE. A server that does not (iCloud) moves
 * with `copyThenRemove`: UID COPY, then - only once the server has
 * confirmed the copy with a COPYUID naming its destination UID - UID
 * STORE +FLAGS (\Deleted) and UID EXPUNGE of that one source UID.
 * imapflow's own MOVE fallback is never used: it removes the source
 * even when the COPY failed.
 *
 * `resolveTarget(surface)` is the canonical-folder resolver: it prefers
 * LIST special-use (`\\Archive`, `\\Trash`, `\\Junk`) and falls back
 * to case-insensitive name matching ("Archive", "Trash", "Junk",
 * "Junk Email"). Each member executes inside its own account's
 * session, so cross-account movement is unreachable: the folder name
 * comes from that account's LIST, not from any external input.
 *
 * Connection-death propagation reuses the watchPromise shape from the
 * read-only session so a transport failure here rejects the in-flight
 * move attempt the same way a UID FETCH rejects in the read-only path.
 */

import { ImapFlow } from "imapflow";
import type { ImapAccount, OnImapEvent } from "./account.ts";
import { connectGuarded } from "./connect.ts";

/** The folders a move can name, found on each account by `resolveTarget`. */
export const MOVE_SURFACES = ["archive", "trash", "spam"] as const;
export type MoveSurface = (typeof MOVE_SURFACES)[number];

export interface MutatingInboxState {
  readonly exists: number;
  readonly uidnext: number;
  readonly uidvalidity: number;
}

/** What a UID MOVE reports about where the message landed. */
export interface MoveLanding {
  readonly folder: string;
  /** Destination UID under UIDPLUS COPYUID; null when unreported. */
  readonly uid: number | null;
  /** Destination UIDVALIDITY under UIDPLUS COPYUID; null when unreported. */
  readonly uidvalidity: number | null;
}

/** How Put back names the message it undoes. */
export interface PutBackSource {
  /** The folder the message was moved to. */
  readonly folder: string;
  /** The stored destination UID, when the move recorded one. */
  readonly uid: number | null;
  /** The stored destination UIDVALIDITY, when the move recorded one. */
  readonly uidvalidity: number | null;
  /** The Message-ID: the fallback key. */
  readonly messageId: string | null;
}

/** Why Put back refused to move anything. */
export type PutBackRefusal = "not-found" | "ambiguous" | "no-message-id";

export type PutBackOutcome =
  | {
      readonly moved: true;
      /**
       * The UID that moved, in the source folder; null when no move
       * was needed because the message was already back in INBOX (a
       * prior put-back whose response was lost).
       */
      readonly movedUid: number | null;
      /** The message's new INBOX UID; null when it could not be located. */
      readonly inboxUid: number | null;
      /** INBOX's UIDVALIDITY after the move; null when it could not be read. */
      readonly inboxUidvalidity: number | null;
    }
  | { readonly moved: false; readonly refused: PutBackRefusal };

export interface MutatingSession {
  /** Opens INBOX with SELECT (read-write). EXAMINE is never issued by this module. */
  openInbox(): Promise<MutatingInboxState>;
  /** Opens an arbitrary mailbox with the same SELECT law. */
  openMailbox(folder: string): Promise<MutatingInboxState>;
  /** All UIDs in the OPEN mailbox (UID SEARCH *). */
  uidsInOpenMailbox(): Promise<number[]>;
  /** UID SEARCH; whether the UID is in the OPEN mailbox. Throws when the
   * search did not answer: a failed search never reads as absent. */
  uidInInbox(uid: number): Promise<boolean>;
  /** Move a single UID from the OPEN mailbox into the named folder: one
   * UID MOVE, or the confirmed copy-then-remove on a server without
   * MOVE. Rejects on NO. Reports where the message landed when the
   * server says so (UIDPLUS COPYUID). */
  moveToFolder(uid: number, folder: string): Promise<MoveLanding>;
  /**
   * Put back: make sure a message that was moved out is
   * back in INBOX, and report its INBOX identity. Locates the message
   * in the named source folder by the stored destination UID while
   * the folder's UIDVALIDITY still matches it, otherwise by UID SEARCH
   * HEADER Message-ID - exactly one match or a typed refusal. A
   * not-found locate that finds the message already in INBOX (a prior
   * put-back whose response was lost) succeeds without moving. Once a
   * UID MOVE is accepted, later locate failures never undo the
   * landing: the outcome still reports moved with null UID fields. No
   * command beyond SELECT, UID SEARCH and the move itself.
   */
  putBackToInbox(source: PutBackSource): Promise<PutBackOutcome>;
  /** LIST with special-use attributes. */
  listFolders(): Promise<readonly FolderEntry[]>;
  /** Map a move surface to its canonical folder on this account. */
  resolveTarget(surface: MoveSurface): Promise<string | null>;
  /** Last observed INBOX state. */
  inboxState(): MutatingInboxState;
  close(): Promise<void>;
}

export interface FolderEntry {
  readonly flags: ReadonlySet<string>;
  readonly name: string;
  readonly path: string;
  readonly specialUse: string | null;
}

export class MutatingSessionError extends Error {
  readonly code = "MUTATING_SESSION_ERROR";

  constructor(reason: string) {
    super(`mutating session error: ${reason}`);
    this.name = "MutatingSessionError";
  }
}

function toUint32(value: bigint | number | undefined, field: string): number {
  const n = typeof value === "bigint" ? Number(value) : (value ?? 0);
  if (!Number.isSafeInteger(n) || n < 0 || n > 0xffff_ffff) {
    throw new MutatingSessionError(`${field} out of uint32 range`);
  }
  return n;
}

const SPECIAL_USE_BY_SURFACE: Record<MoveSurface, readonly string[]> = {
  archive: ["\\Archive"],
  trash: ["\\Trash"],
  spam: ["\\Junk"],
};

const NAME_FALLBACKS: Record<MoveSurface, readonly string[]> = {
  archive: ["archive"],
  trash: ["trash"],
  spam: ["junk", "junk email", "spam"],
};

function findFolder(folders: readonly FolderEntry[], surface: MoveSurface): FolderEntry | null {
  const specials = SPECIAL_USE_BY_SURFACE[surface];
  for (const folder of folders) {
    if (folder.specialUse !== null && specials.includes(folder.specialUse)) {
      return folder;
    }
  }
  const names = NAME_FALLBACKS[surface];
  for (const folder of folders) {
    if (names.includes(folder.name.toLowerCase())) {
      return folder;
    }
  }
  return null;
}

export async function openMutating(
  account: ImapAccount,
  options?: {
    commandSink?: ((line: string) => void) | undefined;
    onEvent?: OnImapEvent | undefined;
    timeoutMs?: number | undefined;
  },
): Promise<MutatingSession> {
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
      throw new MutatingSessionError("another operation is in flight");
    }
    busy = true;
    try {
      return await op();
    } finally {
      busy = false;
    }
  };

  let connectionDeadError: MutatingSessionError | null = null;
  const markConnectionDead = (reason: string): void => {
    if (!connectionDeadError) {
      connectionDeadError = new MutatingSessionError(reason);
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
        () => reject(new MutatingSessionError(`${label} exceeded ${timeoutMs}ms`)),
        timeoutMs,
      );
    });
    const deadP = connectionDeadError
      ? Promise.reject<T>(connectionDeadError)
      : new Promise<T>((_, reject) => {
          const tick = (): void => {
            if (cancelled) {
              return;
            }
            if (connectionDeadError) {
              reject(connectionDeadError);
            } else {
              setTimeout(tick, 25);
            }
          };
          tick();
        });
    try {
      return await Promise.race([pending, timeoutP, deadP]);
    } finally {
      cancelled = true;
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
  }

  await connectGuarded(client, account.name, onEvent);
  onEvent("session-open", account.name);

  let lock: Awaited<ReturnType<typeof client.getMailboxLock>> | null = null;
  let state: MutatingInboxState = { exists: 0, uidnext: 0, uidvalidity: 0 };

  const readState = (): MutatingInboxState => {
    const mailbox = client.mailbox;
    if (!mailbox) {
      throw new MutatingSessionError("no mailbox open");
    }
    return {
      exists: mailbox.exists ?? 0,
      uidnext: toUint32(mailbox.uidNext ?? 0, "uidnext"),
      uidvalidity: toUint32(mailbox.uidValidity ?? 0, "uidvalidity"),
    };
  };

  let folderCache: readonly FolderEntry[] | null = null;

  /** SELECT an arbitrary mailbox with the same law as openInbox, inside
   * the caller's guard (openMailbox and putBackToInbox share this). */
  const selectMailbox = async (folder: string): Promise<MutatingInboxState> => {
    if (lock) {
      await lock.release();
      lock = null;
    }
    lock = await watchPromise(client.getMailboxLock(folder, { readOnly: false }), "SELECT");
    state = readState();
    onEvent("examine", account.name, {
      exists: state.exists,
      uidnext: state.uidnext,
      uidvalidity: state.uidvalidity,
    });
    return state;
  };

  /**
   * UID SEARCH in the OPEN mailbox; the matching UIDs, ascending.
   * imapflow answers a failed SEARCH (a NO, no mailbox selected) with
   * false, not an error. That is not an empty result: read as one, a
   * message still in the mailbox looks gone, and the caller records
   * its move as landed. A search that did not answer throws, which
   * every caller treats as a transport failure.
   */
  const searchUids = async (query: Parameters<typeof client.search>[0]): Promise<number[]> => {
    const found = await watchPromise(client.search(query, { uid: true }), "UID SEARCH");
    if (!Array.isArray(found)) {
      throw new MutatingSessionError("UID SEARCH transport-failure (no result)");
    }
    return found
      .filter((u) => Number.isSafeInteger(u))
      .map((u) => Number(u))
      .sort((a, b) => a - b);
  };

  /** UID SEARCH HEADER Message-ID in the OPEN mailbox; the UIDs that match. */
  const searchByMessageId = (messageId: string): Promise<number[]> =>
    searchUids({ header: { "message-id": messageId } });

  /** SELECT INBOX and locate a message by Message-ID: its INBOX
   * identity, or null unless INBOX holds EXACTLY one match - two copies
   * of one Message-ID name no single identity, the same law as the
   * source-folder locate. Put back's recovery and keep paths share this. */
  const locateInInbox = async (
    messageId: string,
  ): Promise<{ uid: number; uidvalidity: number } | null> => {
    const inboxState = await selectMailbox("INBOX");
    const matches = await searchByMessageId(messageId);
    if (matches.length !== 1) {
      return null;
    }
    const only = matches[0];
    return only === undefined ? null : { uid: only, uidvalidity: inboxState.uidvalidity };
  };

  /**
   * Move one message out of the OPEN mailbox on a server without MOVE.
   * The source is removed only after the server confirmed the copy:
   * a tagged OK to UID COPY carrying a COPYUID that maps this UID to a
   * destination UID. Anything short of that leaves the source in place
   * and throws. The removal is UID STORE +FLAGS (\Deleted) and UID
   * EXPUNGE of this one UID, which needs UIDPLUS (RFC 4315): a plain
   * EXPUNGE would also remove every other \Deleted message.
   *
   * A failure after the copy landed leaves the message in both folders,
   * never in neither; a retry then copies it again, so the cost of such
   * a failure is a duplicate in the destination. Refused moves are
   * retried every few minutes, so a mailbox that would refuse the
   * removal is turned away before the copy: it must be open read-write
   * and list \Deleted among its permanent flags.
   */
  const copyThenRemove = async (uid: number, folder: string): Promise<MoveLanding> => {
    const label = `UID MOVE ${uid} -> ${folder}`;
    if (!client.capabilities.has("UIDPLUS")) {
      throw new MutatingSessionError(`${label} was rejected (server lacks MOVE and UIDPLUS)`);
    }
    const source = client.mailbox;
    if (
      !source ||
      source.readOnly === true ||
      !(source.permanentFlags instanceof Set) ||
      !source.permanentFlags.has("\\Deleted")
    ) {
      throw new MutatingSessionError(`${label} was rejected (source mailbox cannot remove mail)`);
    }
    const copied = await watchPromise(
      client.messageCopy(`${uid}`, folder, { uid: true }),
      "UID COPY",
    );
    if (connectionDeadError) {
      throw new MutatingSessionError(`${label} transport-failure`);
    }
    if (copied === undefined) {
      throw new MutatingSessionError(`${label} transport-failure (not selected)`);
    }
    if (copied === false) {
      throw new MutatingSessionError(`${label} was rejected`);
    }
    const mapped = copied.uidMap instanceof Map ? copied.uidMap.get(uid) : undefined;
    const landingUid =
      mapped !== undefined && Number.isSafeInteger(mapped) && mapped > 0 ? mapped : null;
    if (landingUid === null || copied.uidValidity === undefined) {
      // No COPYUID for this UID: the copy is unconfirmed, so the source stays.
      throw new MutatingSessionError(`${label} was rejected (copy not confirmed)`);
    }
    const landingUidvalidity = toUint32(copied.uidValidity, "destination uidvalidity");

    // imapflow exposes no public expunge; `run("EXPUNGE", range, { uid })`
    // dispatches to lib/commands/expunge.js: UID STORE +FLAGS (\Deleted)
    // then, with UIDPLUS, UID EXPUNGE <uid> (verified in imapflow 1.7.8;
    // the purge session uses the same seam). It ignores the STORE's
    // result, so the search below is what proves the source is gone.
    const runner = client as unknown as {
      run(command: string, ...args: unknown[]): Promise<boolean | undefined>;
    };
    const removed = await watchPromise(
      runner.run("EXPUNGE", `${uid}`, { uid: true }),
      "UID EXPUNGE",
    );
    if (connectionDeadError) {
      throw new MutatingSessionError(`${label} transport-failure`);
    }
    if (removed !== true) {
      throw new MutatingSessionError(`${label} was rejected (source not removed)`);
    }
    // Only a search that answers, and leaves the UID out, proves the
    // source is gone.
    const remaining = await searchUids({ uid: `${uid}` }).catch(() => null);
    if (remaining === null) {
      throw new MutatingSessionError(`${label} transport-failure (source removal unverified)`);
    }
    if (remaining.includes(uid)) {
      throw new MutatingSessionError(`${label} was rejected (source not removed)`);
    }
    return { folder, uid: landingUid, uidvalidity: landingUidvalidity };
  };

  const session: MutatingSession = {
    async openInbox(): Promise<MutatingInboxState> {
      return guard(async () => {
        if (lock) {
          return state;
        }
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

    /**
     * Open an arbitrary mailbox (the stray
     * archive folders). Same SELECT law as openInbox; uidInInbox and
     * moveToFolder operate on the OPEN mailbox.
     */
    async openMailbox(folder: string): Promise<MutatingInboxState> {
      return guard(async () => selectMailbox(folder));
    },

    /** All UIDs in the OPEN mailbox (UID SEARCH *); the consolidation scan's read. */
    async uidsInOpenMailbox(): Promise<number[]> {
      return guard(async () => searchUids({ all: true }));
    },

    async uidInInbox(uid: number): Promise<boolean> {
      return guard(async () => (await searchUids({ uid: `${uid}` })).includes(uid));
    },

    async moveToFolder(uid: number, folder: string): Promise<MoveLanding> {
      return guard(async () => {
        if (folder === "") {
          throw new MutatingSessionError("target folder must be a non-empty string");
        }
        // Without MOVE (RFC 6851), messageMove would run imapflow's
        // fallback, which removes the source even when the COPY failed.
        if (!client.capabilities.has("MOVE")) {
          return copyThenRemove(uid, folder);
        }
        const result = await watchPromise(
          client.messageMove(`${uid}`, folder, { uid: true }),
          "UID MOVE",
        );
        if (connectionDeadError) {
          throw new MutatingSessionError(`UID MOVE ${uid} -> ${folder} transport-failure`);
        }
        // imapflow resolves undefined when its own preconditions fail
        // (no mailbox selected, empty range): nothing moved, so this is
        // a transport failure, not a landing - the caller's
        // per-attempt INBOX check decides on retry.
        if (result === undefined) {
          throw new MutatingSessionError(
            `UID MOVE ${uid} -> ${folder} transport-failure (not selected)`,
          );
        }
        if (result === false) {
          throw new MutatingSessionError(`UID MOVE ${uid} -> ${folder} was rejected`);
        }
        // UIDPLUS (RFC 4315): a COPYUID response code carries the
        // destination UIDVALIDITY and the source->destination UID map.
        // Servers without UIDPLUS, or that report no COPYUID, leave both
        // null: the landing still names the folder.
        let landingUid: number | null = null;
        let landingUidvalidity: number | null = null;
        if (result.uidMap instanceof Map) {
          const mapped = result.uidMap.get(uid);
          landingUid =
            mapped !== undefined && Number.isSafeInteger(mapped) && mapped > 0 ? mapped : null;
        }
        if (result.uidValidity !== undefined) {
          landingUidvalidity = toUint32(result.uidValidity, "destination uidvalidity");
        }
        return { folder, uid: landingUid, uidvalidity: landingUidvalidity };
      });
    },

    async putBackToInbox(source: PutBackSource): Promise<PutBackOutcome> {
      return guard(async () => {
        if (source.folder === "") {
          throw new MutatingSessionError("source folder must be a non-empty string");
        }
        const folderState = await selectMailbox(source.folder);
        // Locate by the stored destination UID while the folder's
        // UIDVALIDITY still matches it. By Message-ID only when there is
        // no stored UID or the folder was rebuilt since.
        let uid: number | null = null;
        // The stored UID is still this folder's and names no message: the
        // moved copy left the folder under that UID. Another message here
        // with the same Message-ID may be another copy, so it is never
        // moved in its place.
        let storedCopyGone = false;
        if (source.uid !== null && source.uidvalidity === folderState.uidvalidity) {
          const present = await searchUids({ uid: `${source.uid}` });
          uid = present.includes(source.uid) ? source.uid : null;
          storedCopyGone = uid === null;
        }
        if (uid === null) {
          const hasMessageId = typeof source.messageId === "string" && source.messageId !== "";
          if (!hasMessageId) {
            return { moved: false, refused: "no-message-id" };
          }
          const messageId = source.messageId as string;
          const matches = await searchByMessageId(messageId);
          if (storedCopyGone && matches.length > 0) {
            // The stored copy is gone and this folder still holds mail
            // with its Message-ID. Which message the undo answers for can
            // no longer be told, so nothing moves and an INBOX copy is
            // not taken as proof the undo already landed.
            return { moved: false, refused: "ambiguous" };
          }
          if (matches.length === 0) {
            // Not in the source folder. It may already be back in INBOX:
            // a prior put-back whose response was lost landed the move,
            // and completing that undo needs no second move. Anything
            // else is a genuine refusal.
            const recovered = await locateInInbox(messageId);
            if (recovered !== null) {
              return {
                inboxUid: recovered.uid,
                inboxUidvalidity: recovered.uidvalidity,
                moved: true,
                movedUid: null,
              };
            }
            return { moved: false, refused: "not-found" };
          }
          if (matches.length > 1) {
            return { moved: false, refused: "ambiguous" };
          }
          const [only] = matches;
          if (only === undefined) {
            return { moved: false, refused: "not-found" };
          }
          uid = only;
        }
        const movedUid = uid;
        // Everything after the move itself runs AFTER the message
        // landed: a failure there must not undo the landing, so the
        // locate degrades to nulls instead of throwing.
        let inboxUid: number | null = null;
        let inboxUidvalidity: number | null = null;
        if (!client.capabilities.has("MOVE")) {
          // Same path as moveToFolder: never imapflow's MOVE fallback.
          const landing = await copyThenRemove(movedUid, "INBOX");
          inboxUid = landing.uid;
          inboxUidvalidity = landing.uidvalidity;
        } else {
          const moved = await watchPromise(
            client.messageMove(`${movedUid}`, "INBOX", { uid: true }),
            "UID MOVE",
          );
          if (connectionDeadError) {
            throw new MutatingSessionError(`UID MOVE ${movedUid} -> INBOX transport-failure`);
          }
          // `false` is the server's NO; `undefined` means imapflow saw no
          // selected mailbox, which would record a landing that never
          // happened. Both refuse.
          if (moved === false || moved === undefined) {
            throw new MutatingSessionError(`UID MOVE ${movedUid} -> INBOX was rejected`);
          }
          if (moved.uidMap instanceof Map) {
            const mapped = moved.uidMap.get(movedUid);
            inboxUid =
              mapped !== undefined && Number.isSafeInteger(mapped) && mapped > 0 ? mapped : null;
          }
          if (moved.uidValidity !== undefined) {
            try {
              inboxUidvalidity = toUint32(moved.uidValidity, "inbox uidvalidity");
            } catch {
              inboxUidvalidity = null;
            }
          }
        }
        // No COPYUID (or no UID map): locate the message in INBOX by
        // Message-ID the same way, so the caller can keep the message.
        // A miss is not a refusal - the move already landed - so the
        // new UID stays null and the caller reports it.
        if (inboxUid === null || inboxUidvalidity === null) {
          const recovered =
            typeof source.messageId === "string" && source.messageId !== ""
              ? await locateInInbox(source.messageId).catch(() => null)
              : null;
          if (recovered !== null) {
            inboxUid = recovered.uid;
            inboxUidvalidity = recovered.uidvalidity;
          }
        }
        return { inboxUid, inboxUidvalidity, moved: true, movedUid };
      });
    },

    async listFolders(): Promise<readonly FolderEntry[]> {
      if (folderCache !== null) {
        return folderCache;
      }
      return guard(async () => {
        const listed = await watchPromise(client.list(), "LIST");
        const entries: FolderEntry[] = listed.map((entry) => ({
          flags: new Set(entry.flags),
          name: entry.name ?? entry.path,
          path: entry.path,
          specialUse: typeof entry.specialUse === "string" ? entry.specialUse : null,
        }));
        folderCache = entries;
        return entries;
      });
    },

    async resolveTarget(surface: MoveSurface): Promise<string | null> {
      if (!MOVE_SURFACES.includes(surface)) {
        throw new MutatingSessionError(`unknown move surface: ${surface}`);
      }
      const folders = await session.listFolders();
      const match = findFolder(folders, surface);
      return match?.path ?? null;
    },

    inboxState(): MutatingInboxState {
      return state;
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
