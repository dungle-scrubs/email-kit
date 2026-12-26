/**
 * The read-only IMAP session. The ImapFlow instance lives in a
 * module-private closure; the ReadOnlySession interface exposes no
 * mutation member, so mutation is unreachable through this module. The
 * no-mutation proof is the invented server's verbatim command audit plus
 * before/after mailbox-state equality (tests/read-session.test.ts).
 */

import { type FetchMessageObject, ImapFlow } from "imapflow";
import {
  type AuthResult,
  buildSnippet,
  decodePart,
  formatAddress,
  formatAddresses,
  htmlToText,
  isCalendarInvite,
  parseListId,
  parseSignals,
  pickCalendarPart,
  pickTextPart,
  pickTextParts,
} from "../mime/parts.ts";
import type { ImapAccount, OnImapEvent } from "./account.ts";
import { connectGuarded } from "./connect.ts";
import { type Digest, makeDigest } from "./digest.ts";

export interface InboxState {
  readonly exists: number;
  readonly uidnext: number;
  readonly uidvalidity: number;
}

/** One mailbox as LIST reports it. */
export interface MailFolder {
  readonly path: string;
  /** False for a \\Noselect or \\NonExistent entry: a name in the tree, never a mailbox. */
  readonly selectable: boolean;
  /**
   * Every RFC 6154 special-use attribute this mailbox's own LIST line
   * carries, lower case, e.g. "\\archive"; empty when it carries none.
   * Read from the line, not from imapflow's pick, which gives each use to
   * one mailbox only, keeps one use per mailbox and guesses from names.
   */
  readonly specialUses: readonly string[];
}

/** The RFC 6154 special-use attributes, lower case. */
const SPECIAL_USE_ATTRIBUTES: ReadonlySet<string> = new Set([
  "\\all",
  "\\archive",
  "\\drafts",
  "\\flagged",
  "\\junk",
  "\\sent",
  "\\trash",
]);

/** One mailbox's counters, by STATUS, without opening it. */
export interface FolderStatus {
  /** HIGHESTMODSEQ as a decimal string; null when the server has no CONDSTORE. */
  readonly highestModseq: string | null;
  readonly messages: number;
  readonly uidnext: number;
  readonly uidvalidity: number;
}

export interface FetchRange {
  /** Fetch messages with UID strictly greater than afterUid (0 = all). */
  readonly afterUid: number;
  readonly snippetMax?: number;
}

export interface IdleBounds {
  /** Mandatory hard bound: the listen always terminates by this deadline. */
  readonly deadlineMs: number;
  /** Resolve early once this many new messages have been announced. */
  readonly maxCount?: number | undefined;
}

/**
 * What a list or a sorter needs to know about one message: its envelope,
 * its header signals and a short piece of its text. Events never carry it.
 */
export interface MessageView {
  readonly auth: AuthResult;
  readonly bulk: boolean;
  readonly calendarInvite: boolean;
  /** Mailbox arrival date (INTERNALDATE, ISO string); null when absent. */
  readonly date: string | null;
  readonly from: string | null;
  readonly messageId: string | null;
  readonly listId: string | null;
  /**
   * Every mailbox the From header names, formatted and comma-joined; absent
   * on views an app builds itself. `from` keeps only the first.
   */
  readonly senders?: string | null | undefined;
  /**
   * The message's size in bytes (RFC822.SIZE); null when the server gave
   * none, absent on views an app builds itself.
   */
  readonly size?: number | null | undefined;
  readonly snippet: string;
  readonly learnedSnippet?: string;
  readonly subject: string | null;
  readonly to: string | null;
  readonly uid: number;
  readonly uidvalidity: number;
}

export class SessionError extends Error {
  readonly code = "SESSION_ERROR";

  constructor(reason: string) {
    super(`session error: ${reason}`);
    this.name = "SessionError";
  }
}

export interface ReadOnlySession {
  /** Opens INBOX with EXAMINE. SELECT is never issued by this module. */
  openInbox(): Promise<InboxState>;
  /**
   * Opens any mailbox with EXAMINE, leaving the one open before. The
   * digest and raw fetches then read this mailbox.
   */
  openFolder(path: string): Promise<InboxState>;
  /** Every mailbox the account lists (LIST), with its special-use attribute. */
  listFolders(): Promise<readonly MailFolder[]>;
  /** One mailbox's counters by STATUS (read-only; nothing is opened). */
  folderStatus(path: string): Promise<FolderStatus>;
  /** Streams digests for UIDs in (afterUid .. uidnext-1]; never a * range. */
  fetchDigests(range: FetchRange): AsyncIterable<Digest>;
  /** Streams content views for UIDs in (afterUid .. uidnext-1] via BODY.PEEK. */
  fetchViews(range: FetchRange): AsyncIterable<MessageView>;
  /**
   * Streams content views for exactly these INBOX UIDs, via BODY.PEEK; UIDs no longer in INBOX yield nothing.
   * `snippetMax` adds the learned snippet, as it does for fetchViews;
   * `snippetMax: 0` fetches envelopes only - no body part at all, the
   * shape candidate filtering wants before any full-text read.
   */
  fetchViewsFor(
    uids: readonly number[],
    options?: { readonly snippetMax?: number | undefined },
  ): AsyncIterable<MessageView>;
  /**
   * The first calendar part's decoded text, at most 256 KB, via BODY.PEEK; null when the message or its calendar part is gone.
   */
  fetchCalendarText(uid: number): Promise<string | null>;
  /**
   * UID SEARCH SINCE (day granularity, as IMAP defines it): the INBOX
   * UIDs whose INTERNALDATE falls on or after `since`'s date. The
   * caller filters the envelopes by exact INTERNALDATE.
   */
  searchSince(since: Date): Promise<number[]>;
  /**
   * A message's decoded text parts, via
   * BODY.PEEK: plain capped at 64 KB, HTML at 256 KB. A part the
   * message lacks (or one already gone) reads as null, never a stall.
   */
  fetchFullText(uid: number): Promise<{ html: string | null; plain: string | null }>;
  /**
   * One whole message of the open mailbox, headers and body, as the
   * server holds it, via BODY.PEEK[]; null when the message is already gone. No size cap.
   */
  fetchRaw(uid: number): Promise<Buffer | null>;
  /** Provider's own INBOX counts via STATUS (read-only). */
  providerCounts(): Promise<{ messages: number; unseen: number }>;
  /** Last observed INBOX state (openInbox, then IDLE-driven updates). */
  inboxState(): InboxState;
  /** Bounded IDLE listen; returns digests for arrivals during the listen. */
  captureArrivals(bounds: IdleBounds): Promise<Digest[]>;
  close(): Promise<void>;
}

function toUint32(value: bigint | number, field: string): number {
  const n = typeof value === "bigint" ? Number(value) : value;
  if (!Number.isSafeInteger(n) || n < 0 || n > 0xffff_ffff) {
    throw new SessionError(`${field} out of uint32 range`);
  }
  return n;
}

function createClient(
  account: ImapAccount,
  timeoutMs: number,
  logger: NonNullable<ConstructorParameters<typeof ImapFlow>[0]["logger"]>,
): ImapFlow {
  // Keep credential revelation inside the read-only IMAP boundary.
  return new ImapFlow({
    auth: { pass: account.pass.reveal(), user: account.user },
    disableAutoIdle: true,
    emitLogs: false,
    host: account.host,
    logger,
    port: account.port,
    secure: account.secure,
    socketTimeout: timeoutMs + 60_000,
  });
}

/** Collect recipients from Sent envelopes without fetching content or changing mail. */
export async function fetchSentRecipients(
  account: ImapAccount,
  options: { since: Date; onEvent?: OnImapEvent | undefined; timeoutMs?: number },
): Promise<Set<string>> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const onEvent = options.onEvent ?? (() => {});
  const client = createClient(account, timeoutMs, false);
  let loggingOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const failed = new Promise<never>((_, reject) => {
    client.on("error", () => reject(new SessionError("sent recipient connection failed")));
    client.on("close", () => {
      if (!loggingOut) {
        reject(new SessionError("sent recipient connection closed"));
      }
    });
    timer = setTimeout(() => {
      reject(new SessionError(`sent recipient fetch exceeded ${timeoutMs}ms`));
      client.close();
    }, timeoutMs);
  });
  const collect = async (): Promise<Set<string>> => {
    await connectGuarded(client, account.name, onEvent);
    const recipients = new Set<string>();
    for (const mailbox of await client.list()) {
      if (mailbox.specialUse !== "\\Sent" && mailbox.path !== "Sent Messages") {
        continue;
      }
      const lock = await client.getMailboxLock(mailbox.path, { readOnly: true });
      try {
        for await (const message of client.fetch(
          { since: options.since },
          { envelope: true },
          { uid: true },
        )) {
          for (const addresses of [
            message.envelope?.to,
            message.envelope?.cc,
            message.envelope?.bcc,
          ]) {
            for (const recipient of addresses ?? []) {
              if (recipient.address) {
                recipients.add(recipient.address.toLowerCase());
              }
            }
          }
        }
      } finally {
        lock.release();
      }
    }
    loggingOut = true;
    await client.logout();
    return recipients;
  };
  try {
    return await Promise.race([collect(), failed]);
  } finally {
    clearTimeout(timer);
    client.close();
  }
}

export async function openReadOnly(
  account: ImapAccount,
  options?: {
    /** Receives client->server command lines (credentials masked by imapflow). */
    commandSink?: ((line: string) => void) | undefined;
    onEvent?: OnImapEvent | undefined;
    timeoutMs?: number | undefined;
  },
): Promise<ReadOnlySession> {
  const timeoutMs = options?.timeoutMs ?? 30_000;
  const onEvent = options?.onEvent ?? (() => {});
  const auditLogger =
    options?.commandSink !== undefined
      ? {
          debug: (entry: { msg?: string; src?: string }) => {
            if (entry?.src === "c" && typeof entry.msg === "string") {
              // Forward tagged command lines only. AUTHENTICATE continuation
              // payloads arrive untagged (raw base64 with imapflow masking
              // only the password); they carry login identity and are never
              // audit signal, so they are dropped before any sink.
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
  const client = createClient(account, timeoutMs, auditLogger);

  let busy = false;
  const guard = async <T>(op: () => Promise<T>): Promise<T> => {
    if (busy) {
      throw new SessionError("another operation is in flight");
    }
    busy = true;
    try {
      return await op();
    } finally {
      busy = false;
    }
  };

  // Connection-dead tracking. ImapFlow is supposed to reject in-flight
  // commands when the socket closes, but in practice a mid-FETCH TCP drop
  // can leave the consumer blocked on the next untagged response with
  // nothing scheduled to wake it. We bridge that gap by observing the
  // client's `error`/`close` events at the session boundary and
  // propagating the death into any pending operation through watchIter().
  let connectionDeadError: SessionError | null = null;
  const markConnectionDead = (reason: string): void => {
    if (!connectionDeadError) {
      connectionDeadError = new SessionError(reason);
    }
  };
  const onClientError = (err: Error): void => {
    // Without a listener on the ImapFlow EventEmitter, an emitted 'error'
    // throws an uncaughtException. A session-level listener keeps the
    // process alive long enough for watchIter() to reject the pending
    // operation and for the caller's finally blocks to run.
    onEvent("imap-client-error", account.name, {
      hasMessage: err.message.length > 0,
    });
    markConnectionDead(`client error: ${err.message || err.name || "unknown"}`);
  };
  const onClientClose = (): void => {
    onEvent("imap-client-close", account.name, {});
    markConnectionDead("connection closed");
  };
  client.on("error", onClientError);
  client.on("close", onClientClose);

  /**
   * Wraps an async iterable so each `next()` call races against the
   * session's connection-dead state and a per-call deadline. The
   * iterator itself is unchanged: if imapflow's close path rejects the
   * underlying FETCH (the common case), the race propagates that error
   * immediately. The race is what catches the rare case where imapflow
   * never schedules a wakeup - the dead-state promise rejects as soon
   * the client emits `error`/`close`, and the deadline fires after
   * `timeoutMs` if the socket simply stops responding.
   */
  async function* watchIter<T>(iter: AsyncIterable<T>): AsyncIterable<T> {
    if (connectionDeadError) {
      throw connectionDeadError;
    }
    const inner = iter[Symbol.asyncIterator]();
    let cancelled = false;
    const cancel = (): void => {
      cancelled = true;
    };
    while (true) {
      const nextP = inner.next();
      let timer: ReturnType<typeof setTimeout> | null = null;
      const timeoutP = new Promise<IteratorResult<T>>((_, reject) => {
        timer = setTimeout(
          () => reject(new SessionError(`imap operation exceeded ${timeoutMs}ms`)),
          timeoutMs,
        );
      });
      const deadP = connectionDeadError
        ? Promise.reject<IteratorResult<T>>(connectionDeadError)
        : new Promise<IteratorResult<T>>((_, reject) => {
            // Poll the dead state so the race resolves the moment the
            // client emits `error`/`close` - imapflow's own close path
            // does the same job in the common case, so this only fires
            // when that path left a consumer blocked.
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
        const result = await Promise.race([nextP, timeoutP, deadP]);
        if (result.done) {
          return;
        }
        yield result.value;
      } finally {
        cancel();
        if (timer !== null) {
          clearTimeout(timer);
        }
      }
    }
  }

  /**
   * Same race as watchIter(), for single promises (status/idle/fetchOne).
   * The deadline is the same per-operation timeoutMs that bounds watchIter.
   */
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
        () => reject(new SessionError(`${label} exceeded ${timeoutMs}ms`)),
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

  let lock: Awaited<ReturnType<typeof client.getMailboxLock>> | null = null;
  /** The mailbox `lock` holds open. */
  let openPath: string | null = null;
  let state: InboxState = { exists: 0, uidnext: 0, uidvalidity: 0 };

  const readState = (): InboxState => {
    const mailbox = client.mailbox;
    if (!mailbox) {
      throw new SessionError("no mailbox open");
    }
    return {
      exists: mailbox.exists ?? 0,
      uidnext: toUint32(mailbox.uidNext ?? 0, "uidnext"),
      uidvalidity: toUint32(mailbox.uidValidity ?? 0, "uidvalidity"),
    };
  };

  /** EXAMINE `path`, releasing the mailbox open before; a mailbox already open stays as it is. */
  const examine = async (path: string): Promise<InboxState> => {
    if (lock && openPath === path) {
      return state;
    }
    lock?.release();
    lock = null;
    openPath = null;
    lock = await watchPromise(client.getMailboxLock(path, { readOnly: true }), "EXAMINE");
    openPath = path;
    state = readState();
    // Counts only: a folder's name can say more than the owner wants logged.
    onEvent("examine", account.name, {
      exists: state.exists,
      uidnext: state.uidnext,
      uidvalidity: state.uidvalidity,
    });
    return state;
  };

  await connectGuarded(client, account.name, onEvent);
  onEvent("session-open", account.name);

  const fetchRange = async function* (from: number, through: number): AsyncIterable<Digest> {
    if (through < from) {
      return;
    }
    // Finite interval only: no trailing * (a * range can include an older
    // highest UID when the mailbox empties between observation and fetch).
    const range = `${from}:${through}`;
    onEvent("fetch-page", account.name, { through, from });
    for await (const message of watchIter(
      client.fetch(
        range,
        { flags: true, internalDate: true, size: true, uid: true },
        { uid: true },
      ),
    )) {
      yield makeDigest({
        account: account.name,
        flags: message.flags ? [...message.flags] : [],
        internalDate: message.internalDate instanceof Date ? message.internalDate : new Date(0),
        size: message.size ?? 0,
        uid: toUint32(message.uid ?? 0, "uid"),
        uidvalidity: state.uidvalidity,
      });
    }
  };

  // Collect each metadata page before fetching its selected bodies:
  // issuing another command inside an imapflow fetch iterator deadlocks.
  const VIEW_PAGE = 25;
  const VIEW_PLAIN_ENCODED_CAP = 4096;
  const VIEW_HTML_ENCODED_CAP = 65536;
  /** `fetchCalendarText` reads at most this much. */
  const CALENDAR_PART_MAX_BYTES = 256 * 1024;
  /** `fetchFullText` reads at most this much of a plain part. */
  const TEXT_PLAIN_MAX_BYTES = 64 * 1024;
  /** `fetchFullText` reads at most this much of an HTML part. */
  const TEXT_HTML_MAX_BYTES = 256 * 1024;

  const fetchViews = async function* (
    from: number,
    through: number,
    snippetMax?: number,
  ): AsyncIterable<MessageView> {
    if (through < from) {
      return;
    }
    yield* fetchViewsMatching(`${from}:${through}`, snippetMax);
  };

  const fetchViewsMatching = async function* (
    uidSet: string,
    snippetMax?: number,
  ): AsyncIterable<MessageView> {
    const found = await client.search({ uid: uidSet }, { uid: true });
    const uids = Array.isArray(found) ? found.sort((a, b) => a - b) : [];
    for (let index = 0; index < uids.length; index += VIEW_PAGE) {
      const page = uids.slice(index, index + VIEW_PAGE) as number[];
      const first = page[0] as number;
      const last = page[page.length - 1] as number;
      const set = page.length === last - first + 1 ? `${first}:${last}` : page.join(",");
      onEvent("fetch-views", account.name, { count: page.length, from: first, through: last });
      const messages: FetchMessageObject[] = [];
      for await (const message of watchIter(
        client.fetch(
          set,
          {
            bodyStructure: true,
            envelope: true,
            headers: [
              "List-Id",
              "List-Unsubscribe",
              "Precedence",
              "Authentication-Results",
              "Received",
            ],
            internalDate: true,
            size: true,
            uid: true,
          },
          { uid: true },
        ),
      )) {
        messages.push(message);
      }
      for (const message of messages) {
        const uid = toUint32(message.uid ?? 0, "uid");
        const part = message.bodyStructure ? pickTextPart(message.bodyStructure) : null;
        let snippet = "";
        let learnedSnippet = "";
        // snippetMax === 0 is the envelope-only shape: no body fetch.
        if (part && snippetMax !== 0) {
          const body = await watchPromise(
            client.fetchOne(
              uid,
              {
                bodyParts: [
                  {
                    key: part.id,
                    maxLength:
                      part.kind === "html" || snippetMax !== undefined
                        ? VIEW_HTML_ENCODED_CAP
                        : VIEW_PLAIN_ENCODED_CAP,
                  },
                ],
                uid: true,
              },
              { uid: true },
            ),
            "FETCH body",
          );
          const encoded = body ? body.bodyParts?.get(part.id) : undefined;
          // NIL or missing parts keep an empty snippet without retries.
          if (Buffer.isBuffer(encoded)) {
            const decoded = decodePart(encoded, part.encoding);
            const text = part.kind === "html" ? htmlToText(decoded) : decoded;
            const decidingText =
              part.kind === "plain" && snippetMax !== undefined
                ? decodePart(encoded.subarray(0, VIEW_PLAIN_ENCODED_CAP), part.encoding)
                : text;
            snippet = buildSnippet(decidingText);
            if (snippetMax !== undefined) learnedSnippet = buildSnippet(text, snippetMax);
          }
        }
        const headerBlock = message.headers?.toString("utf8") ?? "";
        yield {
          ...parseSignals(headerBlock),
          calendarInvite: isCalendarInvite(
            message.bodyStructure ?? null,
            message.envelope?.subject ?? null,
          ),
          date: message.internalDate instanceof Date ? message.internalDate.toISOString() : null,
          from: formatAddress(message.envelope?.from?.[0]),
          senders: formatAddresses(message.envelope?.from),
          size: typeof message.size === "number" ? message.size : null,
          messageId: message.envelope?.messageId ?? null,
          listId: parseListId(headerBlock),
          snippet,
          ...(snippetMax !== undefined && snippetMax !== 0 ? { learnedSnippet } : {}),
          subject: message.envelope?.subject ?? null,
          to: formatAddress(message.envelope?.to?.[0]),
          uid,
          uidvalidity: state.uidvalidity,
        };
      }
    }
  };

  const session: ReadOnlySession = {
    async openInbox(): Promise<InboxState> {
      return guard(() => examine("INBOX"));
    },

    async openFolder(path: string): Promise<InboxState> {
      return guard(() => examine(path));
    },

    async listFolders(): Promise<readonly MailFolder[]> {
      return guard(async () => {
        const listed = await watchPromise(client.list(), "LIST");
        return listed.map((entry) => {
          const lower = [...(entry.flags ?? [])].map((flag) => String(flag).toLowerCase());
          return {
            path: entry.path,
            selectable: !lower.some((flag) => flag === "\\noselect" || flag === "\\nonexistent"),
            specialUses: lower.filter((flag) => SPECIAL_USE_ATTRIBUTES.has(flag)),
          };
        });
      });
    },

    async folderStatus(path: string): Promise<FolderStatus> {
      return guard(async () => {
        const status = await watchPromise(
          client.status(path, {
            highestModseq: true,
            messages: true,
            uidNext: true,
            uidValidity: true,
          }),
          "STATUS",
        );
        return {
          highestModseq: status?.highestModseq === undefined ? null : String(status.highestModseq),
          messages: status?.messages ?? 0,
          uidnext: toUint32(status?.uidNext ?? 0, "uidnext"),
          uidvalidity: toUint32(status?.uidValidity ?? 0, "uidvalidity"),
        };
      });
    },

    fetchDigests(range: FetchRange): AsyncIterable<Digest> {
      return fetchRange(range.afterUid + 1, state.uidnext - 1);
    },

    fetchViews(range: FetchRange): AsyncIterable<MessageView> {
      return fetchViews(range.afterUid + 1, state.uidnext - 1, range.snippetMax);
    },

    fetchViewsFor(
      uids: readonly number[],
      options?: { readonly snippetMax?: number | undefined },
    ): AsyncIterable<MessageView> {
      const wanted = [...new Set(uids)].filter(
        (uid) => Number.isSafeInteger(uid) && uid > 0 && uid <= 0xffff_ffff,
      );
      if (wanted.length === 0) {
        return (async function* () {})();
      }
      return fetchViewsMatching(wanted.sort((a, b) => a - b).join(","), options?.snippetMax);
    },

    async fetchCalendarText(uid: number): Promise<string | null> {
      return guard(async () => {
        const structure = await watchPromise(
          client.fetchOne(uid, { bodyStructure: true, uid: true }, { uid: true }),
          "FETCH BODYSTRUCTURE",
        );
        const part = structure ? pickCalendarPart(structure.bodyStructure ?? null) : null;
        if (part === null) {
          return null;
        }
        const body = await watchPromise(
          client.fetchOne(
            uid,
            { bodyParts: [{ key: part.id, maxLength: CALENDAR_PART_MAX_BYTES }], uid: true },
            { uid: true },
          ),
          "FETCH calendar part",
        );
        const encoded = body ? body.bodyParts?.get(part.id) : undefined;
        // NIL or a missing part is no calendar answer, never a stall.
        return Buffer.isBuffer(encoded) ? decodePart(encoded, part.encoding) : null;
      });
    },

    async searchSince(since: Date): Promise<number[]> {
      return guard(async () => {
        const found = await watchPromise(client.search({ since }, { uid: true }), "UID SEARCH");
        const uids = Array.isArray(found) ? found : [];
        return uids.filter((uid) => Number.isSafeInteger(uid)).sort((a, b) => a - b);
      });
    },

    async fetchFullText(uid: number): Promise<{ html: string | null; plain: string | null }> {
      return guard(async () => {
        const structure = await watchPromise(
          client.fetchOne(uid, { bodyStructure: true, uid: true }, { uid: true }),
          "FETCH BODYSTRUCTURE",
        );
        const parts = structure ? pickTextParts(structure.bodyStructure ?? null) : null;
        if (parts === null || (parts.plain === null && parts.html === null)) {
          return { html: null, plain: null };
        }
        const wanted = [parts.plain, parts.html].filter(
          (part): part is NonNullable<typeof part> => part !== null,
        );
        const body = await watchPromise(
          client.fetchOne(
            uid,
            {
              bodyParts: wanted.map((part) => ({
                key: part.id,
                maxLength: part.kind === "html" ? TEXT_HTML_MAX_BYTES : TEXT_PLAIN_MAX_BYTES,
              })),
              uid: true,
            },
            { uid: true },
          ),
          "FETCH text parts",
        );
        const read = (part: { encoding: string | undefined; id: string } | null): string | null => {
          if (part === null) return null;
          const encoded = body ? body.bodyParts?.get(part.id) : undefined;
          // NIL or a missing part is no text, never a stall.
          return Buffer.isBuffer(encoded) ? decodePart(encoded, part.encoding) : null;
        };
        return { html: read(parts.html), plain: read(parts.plain) };
      });
    },

    async fetchRaw(uid: number): Promise<Buffer | null> {
      return guard(async () => {
        // imapflow asks for `source` as BODY.PEEK[]: the seen flag stays.
        const message = await watchPromise(
          client.fetchOne(uid, { source: true, uid: true }, { uid: true }),
          "FETCH message",
        );
        const source = message ? message.source : undefined;
        return Buffer.isBuffer(source) ? source : null;
      });
    },

    async providerCounts(): Promise<{ messages: number; unseen: number }> {
      return guard(async () => {
        const status = await watchPromise(
          client.status("INBOX", { messages: true, unseen: true }),
          "STATUS",
        );
        return { messages: status?.messages ?? -1, unseen: status?.unseen ?? -1 };
      });
    },

    inboxState(): InboxState {
      return state;
    },

    async captureArrivals(bounds: IdleBounds): Promise<Digest[]> {
      return guard(async () => {
        if (!lock) {
          throw new SessionError("openInbox first");
        }
        if (bounds.deadlineMs <= 0) {
          throw new SessionError("deadlineMs must be positive");
        }
        const startUidnext = state.uidnext;
        const startExists = state.exists;
        let announced = 0;
        const onExists = (data: { count: number }): void => {
          // EXISTS is a wakeup, never a UID source.
          state = { ...state, exists: data.count };
          announced = data.count - startExists;
          onEvent("idle-arrival", account.name, { announced });
        };
        client.on("exists", onExists);
        let ended = false;
        const wake = (): void => {
          if (!ended) {
            ended = true;
            void client.noop().catch(() => {});
          }
        };
        const timer = setTimeout(wake, bounds.deadlineMs);
        const countTimer =
          bounds.maxCount !== undefined && bounds.maxCount > 0
            ? setInterval(() => {
                if (announced >= (bounds.maxCount ?? 0)) {
                  wake();
                }
              }, 25)
            : null;
        try {
          onEvent("idle-start", account.name);
          await watchPromise(client.idle(), "IDLE");
        } finally {
          clearTimeout(timer);
          if (countTimer) {
            clearInterval(countTimer);
          }
          client.off("exists", onExists);
          ended = true;
        }
        onEvent("idle-deadline", account.name, { announced });
        // Refresh the UID boundary: untagged EXISTS cannot carry UIDNEXT, so
        // ask STATUS (read-only) before the drain. Anything beyond the fresh
        // boundary belongs to the next sweep.
        const fresh = await watchPromise(client.status("INBOX", { uidNext: true }), "STATUS");
        const freshUidnext = toUint32(fresh?.uidNext ?? state.uidnext, "uidnext");
        state = { ...state, uidnext: freshUidnext };
        const limit =
          bounds.maxCount !== undefined && bounds.maxCount > 0
            ? startUidnext + bounds.maxCount - 1
            : freshUidnext - 1;
        const arrivals: Digest[] = [];
        for await (const digest of fetchRange(startUidnext, Math.min(limit, freshUidnext - 1))) {
          arrivals.push(digest);
        }
        return arrivals;
      });
    },

    async close(): Promise<void> {
      return guard(async () => {
        lock?.release();
        lock = null;
        openPath = null;
        if (connectionDeadError) {
          // The client is gone; calling logout() would race an internal
          // close() against our own teardown and produce an unhandled
          // rejection. The session is already closed.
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
