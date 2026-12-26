/**
 * The mutating-session command law. The mutating session's command
 * surface is the read-only allowlist (read-audit.ts) plus `SELECT`, `UID
 * MOVE`, and the three commands of the confirmed copy-then-remove move
 * a server without MOVE needs: `UID COPY`, `UID STORE` and `UID
 * EXPUNGE`. Those three are legal only in that shape:
 *
 *  - each names exactly one UID;
 *  - `UID STORE` only adds `\Deleted`;
 *  - a `UID STORE` of a UID follows a `UID COPY` of that UID, and a
 *    `UID EXPUNGE` follows that `UID STORE`, all three in the same
 *    selected mailbox: a UID means a different message in another
 *    mailbox, so `SELECT` and `EXAMINE` end every sequence in flight,
 *    and an expunge ends its own. Nothing is removed that was not
 *    copied first.
 *
 * `APPEND` and `DELETE` are rejected anywhere they appear, and the
 * non-UID `COPY`, `STORE`, `EXPUNGE` and `CLOSE` are not in the set: a
 * plain EXPUNGE or CLOSE would remove every \Deleted message.
 * `EXAMINE` is in the read-only set, but this session opens read-write
 * deliberately.
 *
 * The law reads the client's command lines, so it cannot see whether
 * the server confirmed the copy; `copyThenRemove` in
 * `move-session.ts` owns that, and its tests cover it.
 *
 * The law lives in one place so the tests and
 * the apps share the same source of truth.
 */

const READ_ONLY_COMMANDS = new Set([
  "AUTHENTICATE",
  "CAPABILITY",
  "COMPRESS",
  "ENABLE",
  "EXAMINE",
  "FETCH",
  "ID",
  "IDLE",
  "LIST",
  "LOGIN",
  "LOGOUT",
  "LSUB",
  "NAMESPACE",
  "NOOP",
  "SEARCH",
  "STATUS",
  "UID FETCH",
  "UID SEARCH",
  "MASKED CONTINUATION",
]);

const MUTATING_SESSION_COMMANDS = new Set([
  ...READ_ONLY_COMMANDS,
  "SELECT",
  "UID MOVE",
  "UID COPY",
  "UID STORE",
  "UID EXPUNGE",
]);

// Forbidden anywhere on a mutating-session line. The session never
// issues these; if a line carries one, either the audit miscounts or
// the session is leaking a capability it must not have.
const FORBIDDEN_MUTATION_KEYWORDS = ["APPEND", "DELETE"];

/** The command without its IMAP tag ("A4 UID COPY ..." -> "UID COPY ..."). */
function stripTag(line: string): string {
  return line.replace(/^[A-Za-z0-9]+\s+/, "");
}

/** The single UID a `UID <verb> <uid> ...` line names, or null for a set or range. */
function singleUid(line: string, verb: string): string | null {
  const match = new RegExp(`^UID\\s+${verb}\\s+(\\d+)(?:\\s|$)`, "i").exec(stripTag(line));
  return match?.[1] ?? null;
}

/** Whether a UID STORE line only adds \Deleted (`+FLAGS[.SILENT] (\Deleted)`). */
function storeOnlyAddsDeleted(line: string): boolean {
  return /^UID\s+STORE\s+\S+\s+\+FLAGS(?:\.SILENT)?\s+\(\\Deleted\)\s*$/i.test(stripTag(line));
}

function commandName(line: string): string {
  if (line.startsWith("(*")) {
    return "MASKED CONTINUATION";
  }
  const parts = line.split(/\s+/);
  const first = parts[1] ?? parts[0] ?? "";
  if (/^UID$/i.test(first)) {
    const sub = parts[2] ?? "";
    if (sub.toUpperCase() === "SEARCH") {
      return "UID SEARCH";
    }
    if (sub.toUpperCase() === "FETCH") {
      return "UID FETCH";
    }
    if (sub.toUpperCase() === "MOVE") {
      return "UID MOVE";
    }
    if (sub.toUpperCase() === "COPY") {
      return "UID COPY";
    }
    if (sub.toUpperCase() === "STORE") {
      return "UID STORE";
    }
    if (sub.toUpperCase() === "EXPUNGE") {
      return "UID EXPUNGE";
    }
    return sub.toUpperCase();
  }
  return first.toUpperCase();
}

/** Returns the first violating line, or null when the set is mutating-session-legal. */
export function findMutatingSessionViolation(commands: readonly string[]): string | null {
  // The copy-then-remove sequences in flight in the selected mailbox:
  // UIDs a UID COPY named, and of those the ones a UID STORE flagged.
  const copied = new Set<string>();
  const flagged = new Set<string>();
  for (const line of commands) {
    const name = commandName(line);
    if (!MUTATING_SESSION_COMMANDS.has(name)) {
      return `command not in mutating-session allowlist: ${line}`;
    }
    if (name === "SELECT" || name === "EXAMINE") {
      copied.clear();
      flagged.clear();
    }
    if (name === "UID COPY") {
      const uid = singleUid(line, "COPY");
      if (uid === null) {
        return `UID COPY must name exactly one UID: ${line}`;
      }
      copied.add(uid);
    }
    if (name === "UID STORE") {
      const uid = singleUid(line, "STORE");
      if (uid === null) {
        return `UID STORE must name exactly one UID: ${line}`;
      }
      if (!storeOnlyAddsDeleted(line)) {
        return `UID STORE must only add \\Deleted: ${line}`;
      }
      if (!copied.has(uid)) {
        return `UID STORE of a UID that was not copied first: ${line}`;
      }
      flagged.add(uid);
    }
    if (name === "UID EXPUNGE") {
      const uid = singleUid(line, "EXPUNGE");
      if (uid === null) {
        return `UID EXPUNGE must name exactly one UID: ${line}`;
      }
      if (!flagged.has(uid)) {
        return `UID EXPUNGE of a UID that was not copied and flagged first: ${line}`;
      }
      copied.delete(uid);
      flagged.delete(uid);
    }
    // Non-PEEK body items mutate (set \Seen); PEEK forms never do.
    if (
      /FETCH/i.test(line) &&
      /BODY(?!\.PEEK)\[|BINARY(?!\.PEEK)\[|RFC822(?![.\w])|RFC822\.TEXT(?!\w)/i.test(line)
    ) {
      return `fetch requests a non-PEEK body item (sets \\Seen): ${line}`;
    }
  }
  for (const keyword of FORBIDDEN_MUTATION_KEYWORDS) {
    const offender = commands.find((c) => {
      const upper = c.toUpperCase();
      return upper.includes(` ${keyword} `) || upper.startsWith(`${keyword} `);
    });
    if (offender) {
      return `mutating-session forbidden command ${keyword} sent: ${offender}`;
    }
  }
  return null;
}
