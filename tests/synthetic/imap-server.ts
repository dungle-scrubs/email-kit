/**
 * Test-only synthetic IMAP server. Speaks the subset of IMAP4rev1 the
 * facade actually uses, logs every command line verbatim (LOGIN payloads
 * masked), and APPLIES mutations it receives instead of refusing them -
 * so the no-mutation proof rests on the client never sending them, never
 * on server enforcement.
 *
 * Messages carry an optional raw RFC822 text (`raw`); content fetches
 * (ENVELOPE, BODYSTRUCTURE, BODY.PEEK header-field and part sections,
 * and the whole message as BODY.PEEK[]) are served from it so the classification fetch path runs end-to-end
 * against this server.
 */

import type { Socket } from "node:net";
import { createServer, type Server } from "node:net";

export const CALENDAR_INVITE_RAW = [
  "Message-ID: <event@calendar.example>",
  "From: organizer@example.test",
  "Subject: Team meeting",
  "Content-Type: text/calendar; method=REQUEST",
  "",
  "BEGIN:VCALENDAR",
  "METHOD:REQUEST",
  "END:VCALENDAR",
  "",
].join("\r\n");

export interface SyntheticMessage {
  flags: string[];
  /** Initial mailbox, defaulting to INBOX. */
  folder?: string;
  internalDate: Date;
  /** When true, BODY[1] part fetches reply NIL instead of a literal. */
  nilBodyPart?: boolean;
  /** Raw RFC822 text (headers + blank line + body) for content fetches. */
  raw?: string;
  size: number;
  uid: number;
}

export interface MailboxSnapshot {
  readonly folders: Readonly<Record<string, ReadonlyArray<number>>>;
  readonly messages: ReadonlyArray<{
    flags: string[];
    internalDate: string;
    size: number;
    uid: number;
  }>;
  readonly uidnext: number;
  readonly uidvalidity: number;
}

export interface SyntheticFolder {
  readonly flags?: readonly string[];
  name: string;
  /** Special-use flag, e.g. "\\Archive". `null` = no special-use attribute. */
  specialUse: string | null;
}

export interface SyntheticServer {
  readonly commands: readonly string[];
  readonly port: number;
  /** After the Nth MOVE (1-indexed), drop the connection. With `apply=true`,
   *  the drop happens AFTER applying the move (the landed-during-failure
   *  case); with `apply=false`, the move is rewound before drop
   *  (the never-applied case). */
  failMoveTransport(n: number, apply: boolean): void;
  /** Respond NO to every MOVE for the rest of the session. */
  rejectMove(): void;
  /** Respond NO to every UID COPY for the rest of the session. */
  rejectCopy(): void;
  /** Respond NO to every UID STORE for the rest of the session. */
  rejectStore(): void;
  /** Respond NO to every UID SEARCH for the rest of the session. */
  rejectSearch(): void;
  close(): Promise<void>;
  /** Adds a message (next UID) and pushes an untagged EXISTS to the client.
   *  `raw` supplies synthetic message content (headers + body) for the
   *  content fetches; without it the default raw stub is used. */
  inject(internalDate: Date, size: number, flags?: string[], raw?: string): number;
  /** Ends the `rawFetchDelayMs` hold: later whole-message fetches are
   *  answered at once. */
  stopRawFetchDelay(): void;
  /** Destroys the client socket without sending LOGOUT/BYE. */
  dropConnection(): void;
  /** Half-closes the connection (FIN from the server side only). */
  closeWrite(): void;
  /** After the next N UID FETCH responses, destroy the client socket. */
  dropAfterNextFetch(messagesBeforeDrop: number): void;
  /** Test knob: report a new UIDVALIDITY for one folder from now on (a
   *  rebuilt mailbox: stored destination UIDs no longer match it). */
  setFolderUidvalidity(folder: string, value: number): void;
  /** Adds a message to any folder under a fresh UID, as another client's
   *  delivery or APPEND would; returns the UID. No EXISTS is pushed. */
  injectInto(folder: string, internalDate: Date, raw: string, flags?: string[]): number;
  /** Moves one message to another folder the way another mail client
   *  would: it gets a fresh UID there, which is returned. */
  moveOutOfBand(from: string, uid: number, to: string): number;
  /** Replaces one message's flags, as another mail client would. */
  setFlagsOutOfBand(folder: string, uid: number, flags: string[]): void;
  /** Deletes a folder and its mail, as another mail client would. */
  deleteFolderOutOfBand(folder: string): void;
  /** The next whole-message fetch (BODY.PEEK[]) answers OK with no message, as a server does for a body it cannot serve at that moment. */
  omitNextRawFetch(): void;
  /** Answer NO to every EXAMINE of this folder from now on. */
  rejectExamine(folder: string): void;
  /** Every whole-message fetch (BODY.PEEK[]) of this message answers OK with no message, from now on. */
  withholdRaw(folder: string, uid: number): void;
  snapshot(): MailboxSnapshot;
}

const monthNames = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

function formatDate(date: Date): string {
  const yyyy = date.getUTCFullYear();
  const mon = monthNames[date.getUTCMonth()] ?? "Jan";
  const dd = String(date.getUTCDate()).padStart(2, "0");
  const hh = String(date.getUTCHours()).padStart(2, "0");
  const mm = String(date.getUTCMinutes()).padStart(2, "0");
  const ss = String(date.getUTCSeconds()).padStart(2, "0");
  return `${dd}-${mon}-${yyyy} ${hh}:${mm}:${ss} +0000`;
}

interface MailboxMessage {
  flags: Set<string>;
  /** The folder this message currently lives in (default INBOX). */
  folder: string;
  internalDate: Date;
  nilBodyPart: boolean;
  raw: string;
  size: number;
  uid: number;
}

const DEFAULT_RAW = "Message-ID: <synthetic@localhost>\r\n\r\n\r\n";

interface SyntheticFolderSpec extends SyntheticFolder {}

interface RawHeaders {
  body: string;
  headers: Map<string, string>;
  lines: Map<string, string[]>;
}

function parseRaw(raw: string): RawHeaders {
  const split = /\r?\n\r?\n/.exec(raw);
  const headerBlock = split ? raw.slice(0, split.index) : raw;
  const body = split ? raw.slice(split.index + split[0].length) : "";
  const headers = new Map<string, string>();
  const lines = new Map<string, string[]>();
  let lastKey: string | null = null;
  for (const line of headerBlock.split(/\r?\n/)) {
    if (line.startsWith(" ") || line.startsWith("\t")) {
      if (lastKey) {
        headers.set(lastKey, `${headers.get(lastKey) ?? ""} ${line.trim()}`);
        const entries = lines.get(lastKey);
        if (entries && entries.length > 0) {
          entries[entries.length - 1] = `${entries[entries.length - 1]}\r\n${line}`;
        }
      }
      continue;
    }
    const match = /^([\w-]+):\s*(.*)$/.exec(line);
    if (match?.[1] !== undefined) {
      const key = match[1].toLowerCase();
      lastKey = key;
      headers.set(key, match[2] ?? "");
      const list = lines.get(key) ?? [];
      list.push(`${match[1]}: ${match[2] ?? ""}`);
      lines.set(key, list);
    } else {
      lastKey = null;
    }
  }
  return { body, headers, lines };
}

function imapQuote(value: string): string {
  return `"${value.replace(/([\\"])/g, "\\$1")}"`;
}

function imapString(value: string | undefined): string {
  return value && value.length > 0 ? imapQuote(value) : "NIL";
}

function oneAddress(value: string): string | null {
  // A display name must be followed by whitespace or an angle bracket;
  // without that boundary the optional name group backtracks into a bare
  // address's local part ("login@host" parsed as name "logi", box "n").
  const match = /^(?:"?([^"<>@]*)"?\s+(?:<|$))?(<?[^\s<@]+)@([^\s>]+)>?$/.exec(value.trim());
  if (!match) {
    return null;
  }
  const rawName = match[1]?.trim();
  const name = rawName ? imapQuote(rawName) : "NIL";
  return `(${name} NIL ${imapQuote((match[2] ?? "").replace(/^</, ""))} ${imapQuote(match[3] ?? "")})`;
}

function addressList(value: string | undefined): string {
  if (!value) {
    return "NIL";
  }
  const parsed = value
    .split(",")
    .map((part) => oneAddress(part))
    .filter((entry): entry is string => entry !== null);
  return parsed.length > 0 ? `(${parsed.join(" ")})` : "NIL";
}

function envelopeSegment(raw: string): string {
  const { headers } = parseRaw(raw);
  return `ENVELOPE (${imapString(headers.get("date"))} ${imapString(
    headers.get("subject"),
  )} ${addressList(headers.get("from"))} NIL NIL ${addressList(
    headers.get("to"),
  )} ${addressList(headers.get("cc"))} ${addressList(headers.get("bcc"))} NIL ${imapString(headers.get("message-id"))})`;
}

function multipartChildren(raw: string): string[] {
  const { body, headers } = parseRaw(raw);
  const contentType = headers.get("content-type") ?? "text/plain";
  if (!/^multipart\//i.test(contentType)) return [];
  const boundary = /;\s*boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  const value = boundary?.[1] ?? boundary?.[2];
  if (!value) return [];
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return body
    .split(new RegExp(`(?:^|\\r?\\n)--${escaped}(?:--)?[ \\t]*(?:\\r?\\n|$)`))
    .slice(1, -1);
}

function bodystructure(raw: string): string {
  const { body, headers } = parseRaw(raw);
  const contentType =
    (headers.get("content-type") ?? "text/plain").split(";")[0]?.trim() ?? "text/plain";
  const [main, sub] = contentType.toUpperCase().split("/");
  const children = multipartChildren(raw);
  if (children.length > 0) {
    return `(${children.map(bodystructure).join(" ")} "${sub ?? "MIXED"}")`;
  }
  const encoding = (headers.get("content-transfer-encoding") ?? "7BIT").toUpperCase();
  const bytes = Buffer.byteLength(body, "utf8");
  const lineCount = body.length === 0 ? 0 : body.split(/\r?\n/).length;
  return `("${main ?? "TEXT"}" "${sub ?? "PLAIN"}" ("CHARSET" "UTF-8") NIL NIL "${encoding}" ${bytes}${main === "TEXT" ? ` ${lineCount}` : ""})`;
}

function partBody(raw: string, id: string): string | null {
  const children = multipartChildren(raw);
  if (children.length === 0) return id === "1" ? parseRaw(raw).body : null;
  const [first, ...rest] = id.split(".");
  const child = children[Number(first) - 1];
  if (child === undefined) return null;
  return rest.length > 0 ? partBody(child, rest.join(".")) : parseRaw(child).body;
}

function parseSequenceNumbers(spec: string, count: number): number[] {
  const out = new Set<number>();
  for (const part of spec.split(",")) {
    const range = /^(\d+):(\d+|\*)$/.exec(part);
    if (range) {
      const from = Number(range[1]);
      const to = range[2] === "*" ? count : Number(range[2]);
      for (let i = from; i <= to; i += 1) {
        out.add(i);
      }
      continue;
    }
    const single = /^(\d+)$/.exec(part);
    if (single) {
      out.add(Number(single[1]));
    }
  }
  return [...out].filter((n) => n >= 1 && n <= count);
}

function uidSpecMatches(spec: string, uid: number): boolean {
  const normalized = spec.trim().toUpperCase();
  // SEARCH ALL (and the equivalent 1:*) matches every UID.
  if (normalized === "ALL" || normalized === "1:*") {
    return true;
  }
  for (const part of spec.split(",")) {
    const range = /^(\d+):(\d+|\*)$/.exec(part);
    if (range) {
      const from = Number(range[1]);
      const to = range[2] === "*" ? Number.POSITIVE_INFINITY : Number(range[2]);
      if (uid >= from && uid <= to) {
        return true;
      }
      continue;
    }
    const single = /^(\d+)$/.exec(part);
    if (single && Number(single[1]) === uid) {
      return true;
    }
  }
  return false;
}

/** Extract the mailbox name from SELECT/EXAMINE args (quotes stripped). */
function parseMailboxName(args: string): string | null {
  const match = /^(?:"((?:\\.|[^"\\])*)"|(\S+))/.exec(args.trim());
  return match?.[1]?.replace(/\\([\\"])/g, "$1") ?? match?.[2] ?? null;
}

export function startSyntheticServer(options: {
  folders?: readonly SyntheticFolderSpec[];
  messages: SyntheticMessage[];
  /** Test knob: advertise no IDLE and refuse the command, the way a
   *  server without RFC 2177 answers (the inbox watcher's poll case). */
  noIdle?: boolean;
  /** Test knob: advertise IDLE but refuse the command with BAD. */
  refuseIdle?: boolean;
  /** Test knob: omit UIDPLUS from the greeting to exercise the purge session's typed refusal. */
  noUidplus?: boolean;
  /** Test knob: omit MOVE from every capability list, the way a
   *  pre-RFC-6851 server answers, to exercise the mutating session's
   *  typed refusal (imapflow would fall back to COPY + EXPUNGE). */
  noMove?: boolean;
  /** Test knob: SELECT lists no \Deleted among the permanent flags, the
   *  way a mailbox answers when its mail cannot be removed. */
  noPermanentDeleted?: boolean;
  /** Test knob: UID COPY succeeds but its OK carries no COPYUID, the
   *  way a server answers for a destination without persistent UIDs. */
  copyOmitsCopyUid?: boolean;
  /** Test knob: UID COPY's COPYUID names a source UID that is not the
   *  one copied, so the reply confirms nothing about the requested UID. */
  copyUidNamesOtherSource?: boolean;
  /** Test knob: MOVE assigns a fresh per-folder destination UID and
   *  reports COPYUID (RFC 4315), the way Fastmail and iCloud do.
   *  Default off: MOVE keeps the UID and reports nothing, the legacy
   *  shape the executor tests were written against. */
  moveReportsCopyUid?: boolean;
  /** Per-folder UIDVALIDITY for SELECT/EXAMINE (default: `uidvalidity`),
   *  so a destination folder can differ from INBOX. */
  folderUidvalidity?: Readonly<Record<string, number>>;
  /** Test knob: advertise CONDSTORE and answer STATUS HIGHESTMODSEQ with
   *  a counter every change raises, the way Fastmail and iCloud do. */
  condstore?: boolean;
  /** Test knob: hold each whole-message fetch (BODY.PEEK[]) this long
   *  before answering, the way a large download over a real link takes
   *  time. Other connections are answered meanwhile. */
  rawFetchDelayMs?: number;
  uidvalidity: number;
}): Promise<SyntheticServer> {
  const messages: MailboxMessage[] = options.messages.map((m) => ({
    flags: new Set(m.flags),
    folder: m.folder ?? "INBOX",
    internalDate: m.internalDate,
    nilBodyPart: m.nilBodyPart ?? false,
    raw: m.raw ?? DEFAULT_RAW,
    size: m.size,
    uid: m.uid,
  }));
  let uidnext = messages.length > 0 ? Math.max(...messages.map((m) => m.uid)) + 1 : 1;
  let dropAfterFetch: number | null = null;
  let rawFetchDelayMs = options.rawFetchDelayMs ?? 0;
  /** The CONDSTORE knob's HIGHESTMODSEQ: raised by every change. */
  let modseq = 1;
  // Per-folder UID sets for initial messages and later moves.
  const folderUids = new Map<string, Set<number>>();
  folderUids.set("INBOX", new Set());
  for (const message of messages) {
    const uids = folderUids.get(message.folder) ?? new Set<number>();
    uids.add(message.uid);
    folderUids.set(message.folder, uids);
  }
  // Per-folder UIDVALIDITY (Put back: a destination folder can differ
  // from INBOX) and, when moveReportsCopyUid is on, the per-folder UID
  // allocator MOVE uses for destination UIDs.
  const folderUidvalidity = new Map<string, number>(
    Object.entries(options.folderUidvalidity ?? {}),
  );
  const uidvalidityOf = (folder: string): number =>
    folderUidvalidity.get(folder) ?? options.uidvalidity;
  // The highest UID ever assigned on this server: fresh destination UIDs
  // never reuse one, on any folder (UIDs only move forward).
  let highestUid = messages.length > 0 ? Math.max(...messages.map((m) => m.uid)) : 0;
  const folderUidNext = new Map<string, number>();
  const nextUidFor = (folder: string): number => {
    const existing = folderUids.get(folder) ?? new Set<number>();
    const floor = Math.max(folderUidNext.get(folder) ?? 0, ...existing, highestUid);
    const next = floor + 1;
    folderUidNext.set(folder, next);
    highestUid = Math.max(highestUid, next);
    return next;
  };
  // Special-use folders exposed by LIST. Default: Archive/Trash/Junk so
  // the mutating-session target resolver can pick canonical folders;
  // tests can override by passing `folders`.
  const folderSpecs: readonly SyntheticFolder[] = options.folders ?? [
    { name: "INBOX", specialUse: null },
    { name: "Archive", specialUse: "\\Archive" },
    { name: "Trash", specialUse: "\\Trash" },
    { name: "Junk", specialUse: "\\Junk" },
    ...(messages.some((message) => message.folder === "Sent")
      ? [{ name: "Sent", specialUse: "\\Sent" }]
      : []),
  ];
  /** Folders another client deleted (deleteFolderOutOfBand): LIST and SELECT no longer see them. */
  const deletedFolders = new Set<string>();
  /** Folders whose EXAMINE answers NO (rejectExamine). */
  const examineRejected = new Set<string>();
  let omitRawFetches = 0;
  /** Messages whose body is never served (withholdRaw), as `folder\u0000uid`. */
  const withheldRaw = new Set<string>();
  // Failure-injection knobs for the mutating-session tests.
  // A queue of (apply) booleans for upcoming moves: each entry says the
  // next MOVE will fail transport-wise with the given apply mode. Multiple
  // `failMoveTransport` calls enqueue; each MOVE consumes one entry.
  const failMoveTransportQueue: boolean[] = [];
  let rejectMove = false;
  let rejectCopy = false;
  let rejectStore = false;
  let rejectSearch = false;

  const commands: string[] = [];
  // The connection state the command handler reads and writes. A server
  // accepts several connections at once, like a real IMAP server (the
  // panel opens a read-only preview session beside an approval's
  // mutating one): each connection keeps its own copy (ConnectionState),
  // swapped in while one of its lines is handled. Between lines it holds
  // the newest connection, which the out-of-band controls (inject,
  // dropConnection, closeWrite) act on.
  let socket: Socket | null = null;
  let selected = false;
  let currentFolder = "INBOX";
  let idleTag: string | null = null;

  const send = (line: string): void => {
    if (socket && !socket.destroyed) {
      socket.write(`${line}\r\n`);
    }
  };

  const sendSegments = (segments: (string | Buffer)[]): void => {
    if (socket && !socket.destroyed) {
      for (const segment of segments) {
        socket.write(segment);
      }
    }
  };

  const snapshot = (): MailboxSnapshot => {
    const folders: Record<string, ReadonlyArray<number>> = {};
    // Include every declared folder, even ones with zero UIDs, so the
    // snapshot matches what LIST advertises.
    for (const spec of folderSpecs) {
      const uids = folderUids.get(spec.name);
      folders[spec.name] = uids ? [...uids].sort((a, b) => a - b) : [];
    }
    // Also include any folders MOVE has populated that aren't in the
    // declared list (defensive).
    for (const [name, uids] of folderUids) {
      if (!(name in folders)) {
        folders[name] = [...uids].sort((a, b) => a - b);
      }
    }
    return {
      folders,
      messages: [...messages]
        .sort((a, b) => a.uid - b.uid)
        .map((m) => ({
          flags: [...m.flags].sort(),
          internalDate: m.internalDate.toISOString(),
          size: m.size,
          uid: m.uid,
        })),
      uidnext,
      uidvalidity: options.uidvalidity,
    };
  };

  const emitExists = (): void => {
    if (selected) {
      send(`* ${messages.length} EXISTS`);
    }
  };

  /** Response segments for one FETCH: strings and literal byte payloads. */
  const fetchSegments = (seq: number, msg: MailboxMessage, items: string): (string | Buffer)[] => {
    const upper = items.toUpperCase();
    const segments: (string | Buffer)[] = [];
    const push = (text: string): void => {
      segments.push(text);
    };
    const pushLiteral = (prefix: string, bytes: Buffer): void => {
      segments.push(`${prefix} {${bytes.length}}\r\n`);
      segments.push(bytes);
    };
    const parts: string[] = [`* ${seq} FETCH (UID ${msg.uid}`];
    if (/\bFLAGS\b/.test(upper)) {
      parts.push(`FLAGS (${[...msg.flags].sort().join(" ")})`);
    }
    if (/\bINTERNALDATE\b/.test(upper)) {
      parts.push(`INTERNALDATE "${formatDate(msg.internalDate)}"`);
    }
    if (/\bRFC822\.SIZE\b/.test(upper)) {
      parts.push(`RFC822.SIZE ${msg.size}`);
    }
    if (/\bENVELOPE\b/.test(upper)) {
      parts.push(envelopeSegment(msg.raw));
    }
    if (/\bBODYSTRUCTURE\b/.test(upper)) {
      parts.push(`BODYSTRUCTURE ${bodystructure(msg.raw)}`);
    }
    push(parts.join(" "));
    const headerFields = /BODY(?:\.PEEK)?\[HEADER\.FIELDS\s*\(([^)]*)\)\]/i.exec(items);
    if (headerFields) {
      const { lines } = parseRaw(msg.raw);
      const wanted = (headerFields[1] ?? "")
        .split(/[\s,]+/)
        .filter(Boolean)
        .map((field) => field.toLowerCase());
      const matched: string[] = [];
      for (const field of wanted) {
        for (const line of lines.get(field) ?? []) {
          matched.push(`${line}\r\n`);
        }
      }
      if (matched.length > 0) {
        pushLiteral(
          ` BODY[HEADER.FIELDS (${wanted.join(" ").toUpperCase()})]`,
          Buffer.from(matched.join(""), "utf8"),
        );
      } else {
        push(` BODY[HEADER.FIELDS (${wanted.join(" ").toUpperCase()})] ""`);
      }
    }
    // The whole message (BODY.PEEK[]), optionally a byte range of it: the
    // mail store's copy.
    const whole = /BODY(?:\.PEEK)?\[\](?:<(\d+)(?:\.(\d+))?>)?/i.exec(items);
    if (whole) {
      const all = Buffer.from(msg.raw, "utf8");
      if (whole[1] === undefined) {
        pushLiteral(" BODY[]", all);
      } else {
        const start = Number(whole[1]);
        const max = whole[2] !== undefined ? Number(whole[2]) : undefined;
        pushLiteral(
          ` BODY[]<${start}>`,
          all.subarray(start, max !== undefined ? start + max : undefined),
        );
      }
    }
    const partFetches = items.matchAll(/BODY(?:\.PEEK)?\[([\d.]+)\](?:<(\d+)(?:\.(\d+))?>)?/gi);
    for (const partFetch of partFetches) {
      // nilBodyPart models a real-world failure shape: iCloud answers
      // BODY[1] with NIL for some messages (and stores the key with an
      // undefined value on the client). The client must not stall
      // chasing the missing bytes via a follow-up fetch.
      const body = partBody(msg.raw, partFetch[1] ?? "");
      if ((msg.nilBodyPart && partFetch[1] === "1") || body === null) {
        push(` BODY[${partFetch[1]}] NIL`);
      } else {
        const start = Number(partFetch[2] ?? 0);
        const max = partFetch[3] !== undefined ? Number(partFetch[3]) : undefined;
        const bytes = Buffer.from(body, "utf8").subarray(
          start,
          max !== undefined ? start + max : undefined,
        );
        pushLiteral(` BODY[${partFetch[1]}]<${start}>`, bytes);
      }
    }
    push(")\r\n");
    return segments;
  };

  const handleLine = (raw: string): void => {
    if (/^DONE$/i.test(raw.trim())) {
      const tag = idleTag ?? "x";
      idleTag = null;
      send(`${tag} OK IDLE terminated`);
      return;
    }
    commands.push(raw);
    const space = raw.indexOf(" ");
    const tag = space === -1 ? raw : raw.slice(0, space);
    const rest = space === -1 ? "" : raw.slice(space + 1);
    const cmdMatch = /^(\S+)\s*(.*)$/.exec(rest);
    const cmd = (cmdMatch?.[1] ?? "").toUpperCase();
    const args = cmdMatch?.[2] ?? "";
    if (
      ["APPEND", "CLOSE", "EXPUNGE", "MOVE", "COPY", "STORE"].includes(cmd) ||
      (cmd === "UID" && !/^(FETCH|SEARCH)\b/i.test(args))
    ) {
      modseq += 1;
    }

    switch (cmd) {
      case "CAPABILITY": {
        // UIDPLUS advertised on every connection (RFC 4315). Tests that
        // need to assert a UIDPLUS-less refusal pass an alternate
        // capability greeting through the openMutating / openPurge
        // option `capability`; the synthetic server always advertises
        // UIDPLUS so the happy path is the default.
        const caps =
          options.noMove === true
            ? ["IMAP4rev1", "IDLE", "NAMESPACE", "SPECIAL-USE"]
            : ["IMAP4rev1", "IDLE", "MOVE", "NAMESPACE", "SPECIAL-USE"];
        if (options.noUidplus !== true) {
          caps.push("UIDPLUS");
        }
        if (options.condstore === true) caps.push("CONDSTORE");
        if (options.noIdle === true) caps.splice(caps.indexOf("IDLE"), 1);
        send(`* CAPABILITY ${caps.join(" ")}`);
        send(`${tag} OK CAPABILITY completed`);
        return;
      }
      case "LOGIN": {
        // Mask credentials in the audit log, keeping the tag for the parser.
        commands[commands.length - 1] = `${tag} LOGIN *** ***`;
        const loginCaps =
          options.noMove === true
            ? ["IMAP4rev1", "IDLE", "NAMESPACE", "SPECIAL-USE"]
            : ["IMAP4rev1", "IDLE", "MOVE", "NAMESPACE", "SPECIAL-USE"];
        if (options.noUidplus !== true) {
          loginCaps.push("UIDPLUS");
        }
        if (options.condstore === true) loginCaps.push("CONDSTORE");
        if (options.noIdle === true) loginCaps.splice(loginCaps.indexOf("IDLE"), 1);
        send(`${tag} OK [CAPABILITY ${loginCaps.join(" ")}] LOGIN completed`);
        return;
      }
      case "NOOP": {
        send(`${tag} OK NOOP completed`);
        return;
      }
      case "ID": {
        send("* ID NIL");
        send(`${tag} OK ID completed`);
        return;
      }
      case "ENABLE": {
        send("* ENABLED");
        send(`${tag} OK ENABLE completed`);
        return;
      }
      case "NAMESPACE": {
        send('* NAMESPACE (("" "/")) NIL NIL');
        send(`${tag} OK NAMESPACE completed`);
        return;
      }
      case "LIST": {
        // Emit one LIST line per configured folder, with the special-use
        // attribute when set. imapflow passes `RETURN (SPECIAL-USE)`
        // when `specialUse: true` is set; the attribute shape matches
        // what imapflow's parser expects.
        for (const spec of folderSpecs) {
          if (deletedFolders.has(spec.name)) continue;
          const flags = [...(spec.flags ?? [])];
          if (spec.specialUse !== null) flags.push("\\HasNoChildren", spec.specialUse);
          const attrs = `(${flags.join(" ")})`;
          send(`* LIST ${attrs} "/" ${imapQuote(spec.name)}`);
        }
        send(`${tag} OK LIST completed`);
        return;
      }
      case "LSUB": {
        send(`${tag} OK LSUB completed`);
        return;
      }
      case "EXAMINE": {
        const requested = parseMailboxName(args) ?? currentFolder;
        if (examineRejected.has(requested)) {
          send(`${tag} NO [CANNOT] Mailbox cannot be opened`);
          return;
        }
        currentFolder = requested;
        selected = true;
        send(`* ${messages.filter((m) => m.folder === currentFolder).length} EXISTS`);
        send(`* OK [UIDVALIDITY ${uidvalidityOf(currentFolder)}] UIDs valid`);
        send(`* OK [UIDNEXT ${uidnext}] Predicted next UID`);
        send("* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)");
        send("* OK [PERMANENTFLAGS ()] Read-only mailbox");
        send(`${tag} OK [READ-ONLY] EXAMINE completed`);
        return;
      }
      case "SELECT": {
        const requested = parseMailboxName(args) ?? currentFolder;
        const folder = folderSpecs.find((entry) => entry.name === requested);
        if (
          folder === undefined ||
          deletedFolders.has(folder.name) ||
          folder.flags?.some((flag) => ["\\Noselect", "\\NonExistent"].includes(flag))
        ) {
          send(`${tag} NO [NONEXISTENT] Mailbox does not exist`);
          return;
        }
        currentFolder = requested;
        selected = true;
        send(`* ${messages.filter((m) => m.folder === currentFolder).length} EXISTS`);
        send(`* OK [UIDVALIDITY ${uidvalidityOf(currentFolder)}] UIDs valid`);
        send(`* OK [UIDNEXT ${uidnext}] Predicted next UID`);
        send("* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)");
        send(
          options.noPermanentDeleted === true
            ? "* OK [PERMANENTFLAGS (\\Answered \\Flagged \\Seen \\Draft)] Mailbox writable"
            : "* OK [PERMANENTFLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)] Mailbox writable",
        );
        send(`${tag} OK [READ-WRITE] SELECT completed`);
        return;
      }
      case "STATUS": {
        // Counts are the named folder's own, as a real server gives them.
        const folder = parseMailboxName(args) ?? "INBOX";
        const inFolder = messages.filter((m) => m.folder === folder);
        const items: string[] = [];
        if (/\bMESSAGES\b/i.test(args)) {
          items.push(`MESSAGES ${inFolder.length}`);
        }
        if (/\bUNSEEN\b/i.test(args)) {
          items.push(`UNSEEN ${inFolder.filter((m) => !m.flags.has("\\Seen")).length}`);
        }
        if (/\bUIDNEXT\b/i.test(args)) {
          items.push(`UIDNEXT ${uidnext}`);
        }
        if (/\bUIDVALIDITY\b/i.test(args)) {
          items.push(`UIDVALIDITY ${uidvalidityOf(folder)}`);
        }
        if (/\bHIGHESTMODSEQ\b/i.test(args) && options.condstore === true) {
          items.push(`HIGHESTMODSEQ ${modseq}`);
        }
        send(`* STATUS ${imapQuote(folder)} (${items.join(" ")})`);
        send(`${tag} OK STATUS completed`);
        return;
      }
      case "UID": {
        if (/^MOVE\b/i.test(args)) {
          // UID MOVE <set> <folder>
          // The destination may be quoted and hold a space ("Deleted Messages").
          const m = /^MOVE\s+(\S+)\s+(.+)$/i.exec(args);
          const folderName = parseMailboxName(m?.[2] ?? "");
          if (!m || folderName === null) {
            send(`${tag} BAD malformed UID MOVE`);
            return;
          }
          const setSpec = m[1] ?? "";
          if (rejectMove) {
            send(`${tag} NO MOVE rejected`);
            return;
          }
          const moved: number[] = [];
          const landed: number[] = [];
          for (const uid of messages
            .filter((msg) => msg.folder === currentFolder)
            .map((msg) => msg.uid)
            .filter((u) => uidSpecMatches(setSpec, u))) {
            const idx = messages.findIndex(
              (msg) => msg.uid === uid && msg.folder === currentFolder,
            );
            if (idx === -1) {
              continue;
            }
            const msg = messages[idx];
            if (msg === undefined || msg.folder !== currentFolder) continue;
            // Apply the move: the message leaves the current folder's
            // UID set and joins the destination's. folderUids drives
            // both snapshot().folders and subsequent UID SEARCHes.
            const srcSet = folderUids.get(currentFolder) ?? new Set<number>();
            srcSet.delete(uid);
            folderUids.set(currentFolder, srcSet);
            const destSet = folderUids.get(folderName) ?? new Set<number>();
            // With moveReportsCopyUid the destination assigns a fresh
            // UID (RFC 4315 COPYUID), as Fastmail and iCloud do.
            const destUid = options.moveReportsCopyUid === true ? nextUidFor(folderName) : uid;
            destSet.add(destUid);
            folderUids.set(folderName, destSet);
            msg.folder = folderName;
            msg.uid = destUid;
            moved.push(uid);
            landed.push(destUid);
          }
          if (
            options.moveReportsCopyUid === true &&
            moved.length > 0 &&
            options.noUidplus !== true
          ) {
            // RFC 4315: the COPYUID response code names the destination
            // UIDVALIDITY and the source->destination UID map.
            send(
              `* OK [COPYUID ${uidvalidityOf(folderName)} ${moved.join(",")} ${landed.join(",")}] Moved`,
            );
          }
          if (moved.length > 0 && failMoveTransportQueue.length > 0) {
            const applyMode = failMoveTransportQueue.shift() ?? true;
            if (!applyMode) {
              for (const [i, uid] of moved.entries()) {
                const destUid = landed[i] ?? uid;
                const dest = folderUids.get(folderName);
                dest?.delete(destUid);
                const source = folderUids.get(currentFolder) ?? new Set<number>();
                source.add(uid);
                folderUids.set(currentFolder, source);
                const msg = messages.find((m) => m.uid === destUid);
                if (msg !== undefined) {
                  msg.folder = currentFolder;
                  msg.uid = uid;
                }
              }
            }
            socket?.destroy();
            return;
          }
          send(`${tag} OK UID MOVE completed`);
          return;
        }
        if (/^COPY\b/i.test(args)) {
          // UID COPY <set> <folder>: the source stays; each copy gets a
          // fresh destination UID, reported in the tagged OK's COPYUID
          // (RFC 4315) when UIDPLUS is advertised.
          const m = /^COPY\s+(\S+)\s+(.+)$/i.exec(args);
          const destName = parseMailboxName(m?.[2] ?? "");
          if (!m || destName === null) {
            send(`${tag} BAD malformed UID COPY`);
            return;
          }
          if (rejectCopy) {
            send(`${tag} NO COPY rejected`);
            return;
          }
          const copySet = m[1] ?? "";
          const sources: number[] = [];
          const copies: number[] = [];
          for (const msg of messages.filter(
            (candidate) =>
              candidate.folder === currentFolder && uidSpecMatches(copySet, candidate.uid),
          )) {
            const destUid = nextUidFor(destName);
            const destSet = folderUids.get(destName) ?? new Set<number>();
            destSet.add(destUid);
            folderUids.set(destName, destSet);
            messages.push({ ...msg, flags: new Set(msg.flags), folder: destName, uid: destUid });
            sources.push(msg.uid);
            copies.push(destUid);
          }
          const reportsCopyUid =
            sources.length > 0 && options.noUidplus !== true && options.copyOmitsCopyUid !== true;
          const code = reportsCopyUid
            ? `[COPYUID ${uidvalidityOf(destName)} ${
                options.copyUidNamesOtherSource === true ? "999999" : sources.join(",")
              } ${copies.join(",")}] `
            : "";
          send(`${tag} OK ${code}UID COPY completed`);
          return;
        }
        const sub = /^(\S+)\s+(\S+)\s+(.*)$/i.exec(args);
        const subCmd = (sub?.[1] ?? "").toUpperCase();
        if (subCmd === "SEARCH" || /^SEARCH\b/i.test(args)) {
          if (rejectSearch) {
            send(`${tag} NO SEARCH rejected`);
            return;
          }
          // Supports the criteria the client sends: `UID <set>`, a bare
          // set, or ALL. Two-token forms ("SEARCH ALL") do not match
          // the generic three-token split, so parse from raw args.
          // UID SEARCH reflects UIDs in the CURRENTLY SELECTED folder.
          const searchArgs = args.replace(/^SEARCH\s+/i, "").trim();
          const afterUid = searchArgs.toUpperCase().startsWith("UID ")
            ? searchArgs.slice(4)
            : searchArgs;
          const spec = afterUid.trim().replace(/^"|"$/g, "");
          const scopeUids = folderUids.get(currentFolder) ?? new Set<number>();
          const sinceMatch = /\bSINCE\s+"?(\d{1,2}-[A-Za-z]{3}-\d{4})"?/i.exec(searchArgs);
          const since = sinceMatch?.[1] ? new Date(`${sinceMatch[1]} 00:00:00 GMT`) : null;
          // HEADER <field> <value> (the value quoted or bare): a substring
          // match against the message's header, as RFC 3501 defines it.
          const headerMatch = /^HEADER\s+([^\s"]+)\s+(?:"(.*)"|(\S*))$/i.exec(afterUid.trim());
          const matched = headerMatch
            ? messages
                .filter((msg) => {
                  if (!scopeUids.has(msg.uid)) return false;
                  const field = (headerMatch[1] ?? "").toLowerCase();
                  const value = (headerMatch[2] ?? headerMatch[3] ?? "").toLowerCase();
                  const actual = parseRaw(msg.raw).headers.get(field);
                  return actual?.toLowerCase().includes(value) === true;
                })
                .map((msg) => msg.uid)
                .sort((a, b) => a - b)
            : messages
                .filter(
                  (msg) =>
                    msg.folder === currentFolder &&
                    scopeUids.has(msg.uid) &&
                    (since !== null ? msg.internalDate >= since : uidSpecMatches(spec, msg.uid)),
                )
                .map((msg) => msg.uid)
                .sort((a, b) => a - b);
          send(`* SEARCH ${matched.join(" ")}`);
          send(`${tag} OK SEARCH completed`);
          return;
        }
        if (subCmd !== "FETCH") {
          // UID STORE <set> +FLAGS[.SILENT] (\Deleted): the flag-setting
          // step the purge session uses before UID EXPUNGE. The
          // synthetic server accepts any STORE op; the audit law in
          // `src/imap/purge-audit.ts` enforces the shape the purge
          // session actually emits, not the server.
          const storeMatch = /^STORE\s+(\S+)\s+([+-]?FLAGS(?:\.SILENT)?)\s*(?:\((.*)\))?\s*$/i.exec(
            args,
          );
          if (storeMatch) {
            if (rejectStore) {
              send(`${tag} NO STORE rejected`);
              return;
            }
            const storeSet = storeMatch[1] ?? "";
            const op = (storeMatch[2] ?? "").toUpperCase();
            const flagList = (storeMatch[3] ?? "").split(/\s+/).filter(Boolean);
            for (const msg of messages.filter(
              (candidate) =>
                candidate.folder === currentFolder && uidSpecMatches(storeSet, candidate.uid),
            )) {
              if (op.startsWith("+")) {
                for (const f of flagList) msg.flags.add(f);
              } else if (op.startsWith("-")) {
                for (const f of flagList) msg.flags.delete(f);
              } else {
                msg.flags.clear();
                for (const f of flagList) msg.flags.add(f);
              }
            }
            send(`${tag} OK UID STORE completed`);
            return;
          }
          // UID EXPUNGE <set> (RFC 4315): a TWO-token subcommand (the
          // generic three-token split above does not match it).
          // Permanently removes ONLY the \Deleted messages in the set;
          // other UIDs are silently ignored. Untagged EXPUNGE replies
          // are optional; we emit them in ascending sequence order.
          const expungeMatch = /^EXPUNGE\s+(\S+)$/i.exec(args);
          if (expungeMatch) {
            const expSet = expungeMatch[1] ?? "";
            const removed: number[] = [];
            for (let i = messages.length - 1; i >= 0; i -= 1) {
              const msg = messages[i];
              if (!msg) continue;
              if (msg.folder !== currentFolder) continue;
              if (!msg.flags.has("\\Deleted")) continue;
              if (!uidSpecMatches(expSet, msg.uid)) continue;
              const seq = i + 1;
              messages.splice(i, 1);
              folderUids.get(currentFolder)?.delete(msg.uid);
              removed.push(seq);
            }
            removed.sort((a, b) => a - b);
            for (const seq of removed) {
              send(`* ${seq} EXPUNGE`);
            }
            send(`${tag} OK UID EXPUNGE completed`);
            return;
          }
          send(`${tag} BAD unsupported UID subcommand`);
          return;
        }
        const set = sub?.[2] ?? "";
        const items = sub?.[3] ?? "";
        const spec = set.replace(/^"|"$/g, "");
        const mailboxMessages = messages.filter((msg) => msg.folder === currentFolder);
        if (omitRawFetches > 0 && /BODY(?:\.PEEK)?\[\]/i.test(items)) {
          omitRawFetches -= 1;
          send(`${tag} OK UID FETCH completed`);
          return;
        }
        if (
          /BODY(?:\.PEEK)?\[\]/i.test(items) &&
          mailboxMessages.some(
            (msg) =>
              uidSpecMatches(spec, msg.uid) && withheldRaw.has(`${msg.folder}\u0000${msg.uid}`),
          )
        ) {
          send(`${tag} OK UID FETCH completed`);
          return;
        }
        const delay = rawFetchDelayMs;
        if (delay > 0 && /BODY(?:\.PEEK)?\[\]/i.test(items)) {
          // The slow-link knob: the whole answer leaves later, on this
          // connection's own socket, while other connections are served.
          const target = socket;
          const segments = mailboxMessages.flatMap((msg, index) =>
            uidSpecMatches(spec, msg.uid) ? fetchSegments(index + 1, msg, items) : [],
          );
          setTimeout(() => {
            if (target === null || target.destroyed) return;
            for (const segment of segments) target.write(segment);
            target.write(`${tag} OK UID FETCH completed\r\n`);
          }, delay);
          return;
        }
        for (const [index, msg] of mailboxMessages.entries()) {
          if (uidSpecMatches(spec, msg.uid)) {
            if (dropAfterFetch !== null) {
              const remaining = dropAfterFetch--;
              if (remaining <= 0) {
                // Mid-stream drop: emit some responses then close the
                // socket before sending the tagged completion. Mirrors a
                // real server killing the TCP connection mid-FETCH
                //.
                sendSegments(fetchSegments(index + 1, msg, items));
                socket?.end();
                return;
              }
            }
            sendSegments(fetchSegments(index + 1, msg, items));
          }
        }
        send(`${tag} OK UID FETCH completed`);
        return;
      }
      case "FETCH": {
        const set = args.split(/\s+/)[0] ?? "";
        const items = args.slice(set.length).trim();
        const spec = set.replace(/^"|"$/g, "");
        const mailboxMessages = messages.filter((msg) => msg.folder === currentFolder);
        const seqs = parseSequenceNumbers(spec, mailboxMessages.length);
        for (const seq of seqs) {
          const msg = mailboxMessages[seq - 1];
          if (msg) {
            sendSegments(fetchSegments(seq, msg, items));
          }
        }
        send(`${tag} OK FETCH completed`);
        return;
      }
      case "IDLE": {
        if (options.noIdle === true || options.refuseIdle === true) {
          send(`${tag} BAD IDLE is not supported`);
          return;
        }
        idleTag = tag;
        send("+ idling");
        return;
      }
      case "APPEND": {
        // The client waits for a continuation before the literal, and this
        // server answers the tagged OK at once (the drafts and composer
        // suites check the folder, not the bytes), so the copy is recorded
        // under the folder the command names, with the default raw.
        const folder = parseMailboxName(args) ?? "INBOX";
        const uid = nextUidFor(folder);
        messages.push({
          flags: new Set(["\\Seen"]),
          folder,
          internalDate: new Date(),
          nilBodyPart: false,
          raw: DEFAULT_RAW,
          size: 1,
          uid,
        });
        const uids = folderUids.get(folder) ?? new Set<number>();
        uids.add(uid);
        folderUids.set(folder, uids);
        emitExists();
        send(`${tag} OK APPEND completed`);
        return;
      }
      case "STORE": {
        const m = /^(\S+)\s+(\S+)\s+(.*)$/.exec(args);
        if (m) {
          for (const seq of parseSequenceNumbers(m[1] ?? "", messages.length)) {
            const msg = messages[seq - 1];
            if (!msg) {
              continue;
            }
            const flagList = (m[3] ?? "").replace(/[()]/g, "").split(/\s+/).filter(Boolean);
            const op = m[2] ?? "";
            if (op.startsWith("+")) {
              for (const f of flagList) {
                msg.flags.add(f);
              }
            } else if (op.startsWith("-")) {
              for (const f of flagList) {
                msg.flags.delete(f);
              }
            } else {
              msg.flags.clear();
              for (const f of flagList) {
                msg.flags.add(f);
              }
            }
          }
        }
        send(`${tag} OK STORE completed`);
        return;
      }
      case "EXPUNGE":
      case "CLOSE": {
        // CLOSE after SELECT expunges \Deleted; after EXAMINE it is a no-op.
        // We apply expunge semantics either way: the audit must not depend
        // on our mercy.
        const isPlainExpunge = cmd === "EXPUNGE";
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          if (messages[i]?.flags.has("\\Deleted")) {
            messages.splice(i, 1);
            if (isPlainExpunge) {
              send(`* ${i + 1} EXPUNGE`);
            }
          }
        }
        send(`${tag} OK ${cmd} completed`);
        return;
      }
      case "LOGOUT": {
        send("* BYE synthetic server logging out");
        send(`${tag} OK LOGOUT completed`);
        socket?.end();
        return;
      }
      default: {
        send(`${tag} BAD unsupported command`);
      }
    }
  };

  interface ConnectionState {
    buffer: string;
    currentFolder: string;
    idleTag: string | null;
    selected: boolean;
    readonly socket: Socket;
  }
  const connections = new Set<ConnectionState>();
  let newest: ConnectionState | null = null;
  const activate = (state: ConnectionState): void => {
    socket = state.socket;
    selected = state.selected;
    currentFolder = state.currentFolder;
    idleTag = state.idleTag;
  };
  const save = (state: ConnectionState): void => {
    state.selected = selected;
    state.currentFolder = currentFolder;
    state.idleTag = idleTag;
  };

  const server: Server = createServer((conn) => {
    const state: ConnectionState = {
      buffer: "",
      currentFolder: "INBOX",
      idleTag: null,
      selected: false,
      socket: conn,
    };
    connections.add(state);
    if (newest !== null) save(newest);
    newest = state;
    activate(state);
    conn.setEncoding("utf8");
    const greetingCaps = options.noIdle === true ? ["IMAP4rev1"] : ["IMAP4rev1", "IDLE"];
    if (options.noUidplus !== true) {
      greetingCaps.push("UIDPLUS");
    }
    send(`* OK [CAPABILITY ${greetingCaps.join(" ")}] synthetic ready`);
    conn.on("data", (chunk: Buffer) => {
      // The handler is synchronous: swap this connection's state in for
      // its lines, then hand the globals back to the newest connection.
      if (newest !== null && newest !== state) save(newest);
      activate(state);
      state.buffer += chunk.toString("utf8");
      let newline = state.buffer.indexOf("\r\n");
      while (newline !== -1) {
        const line = state.buffer.slice(0, newline);
        state.buffer = state.buffer.slice(newline + 2);
        if (line.trim().length > 0) {
          handleLine(line);
        }
        newline = state.buffer.indexOf("\r\n");
      }
      save(state);
      if (newest !== null) activate(newest);
    });
    conn.on("close", () => {
      connections.delete(state);
    });
    conn.on("error", () => {
      // Client aborts during close paths are expected in tests.
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address == null || typeof address === "string") {
        reject(new Error("no port"));
        return;
      }
      resolve({
        commands,
        port: address.port,
        async close(): Promise<void> {
          for (const connection of connections) connection.socket.destroy();
          socket?.destroy();
          await new Promise<void>((done) => {
            server.close(() => done());
          });
        },
        failMoveTransport(n: number, apply: boolean): void {
          for (let i = 0; i < n; i += 1) {
            failMoveTransportQueue.push(apply);
          }
        },
        rejectMove(): void {
          rejectMove = true;
        },
        rejectCopy(): void {
          rejectCopy = true;
        },
        rejectStore(): void {
          rejectStore = true;
        },
        rejectSearch(): void {
          rejectSearch = true;
        },
        stopRawFetchDelay(): void {
          rawFetchDelayMs = 0;
        },
        inject(internalDate: Date, size: number, flags: string[] = [], raw?: string): number {
          modseq += 1;
          const uid = uidnext;
          uidnext += 1;
          highestUid = Math.max(highestUid, uid);
          messages.push({
            flags: new Set(flags),
            folder: "INBOX",
            internalDate,
            nilBodyPart: false,
            raw: raw ?? DEFAULT_RAW,
            size,
            uid,
          });
          const inbox = folderUids.get("INBOX") ?? new Set<number>();
          inbox.add(uid);
          folderUids.set("INBOX", inbox);
          emitExists();
          return uid;
        },
        dropConnection(): void {
          // Drop the client socket immediately, no BYE, no LOGOUT. This
          // simulates a transport-layer drop mid-command (the case that
          // hung fetch iteration).
          socket?.destroy();
        },
        closeWrite(): void {
          // Half-close: server stops sending data and closes its write
          // side. Client socket emits 'end' (FIN received) but no 'error'.
          // imapflow's _socketEnd calls this.close(), which rejects pending
          // requests; but only if those rejections reach a live consumer.
          socket?.end();
        },
        dropAfterNextFetch(messagesBeforeDrop: number): void {
          // After the next UID FETCH/UID SEARCH emits this many message
          // responses, destroy the client socket mid-stream (before the
          // tagged completion). Models a server-side TCP drop.
          dropAfterFetch = messagesBeforeDrop;
        },
        setFolderUidvalidity(folder: string, value: number): void {
          folderUidvalidity.set(folder, value);
        },
        injectInto(folder: string, internalDate: Date, raw: string, flags: string[] = []): number {
          const uid = nextUidFor(folder);
          uidnext = Math.max(uidnext, uid + 1);
          highestUid = Math.max(highestUid, uid);
          messages.push({
            flags: new Set(flags),
            folder,
            internalDate,
            nilBodyPart: false,
            raw,
            size: Buffer.byteLength(raw),
            uid,
          });
          const uids = folderUids.get(folder) ?? new Set<number>();
          uids.add(uid);
          folderUids.set(folder, uids);
          modseq += 1;
          return uid;
        },
        moveOutOfBand(from: string, uid: number, to: string): number {
          const msg = messages.find(
            (candidate) => candidate.folder === from && candidate.uid === uid,
          );
          if (msg === undefined) throw new Error(`no message ${uid} in ${from}`);
          const landed = nextUidFor(to);
          uidnext = Math.max(uidnext, landed + 1);
          highestUid = Math.max(highestUid, landed);
          folderUids.get(from)?.delete(uid);
          const destination = folderUids.get(to) ?? new Set<number>();
          destination.add(landed);
          folderUids.set(to, destination);
          msg.folder = to;
          msg.uid = landed;
          modseq += 1;
          return landed;
        },
        omitNextRawFetch(): void {
          omitRawFetches += 1;
        },
        rejectExamine(folder: string): void {
          examineRejected.add(folder);
        },
        withholdRaw(folder: string, uid: number): void {
          withheldRaw.add(`${folder}\u0000${uid}`);
        },
        deleteFolderOutOfBand(folder: string): void {
          deletedFolders.add(folder);
          for (let i = messages.length - 1; i >= 0; i -= 1) {
            if (messages[i]?.folder === folder) messages.splice(i, 1);
          }
          folderUids.delete(folder);
          modseq += 1;
        },
        setFlagsOutOfBand(folder: string, uid: number, flags: string[]): void {
          const msg = messages.find(
            (candidate) => candidate.folder === folder && candidate.uid === uid,
          );
          if (msg === undefined) throw new Error(`no message ${uid} in ${folder}`);
          msg.flags = new Set(flags);
          modseq += 1;
        },
        snapshot,
      });
    });
  });
}
