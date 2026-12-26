/**
 * The seen-session command law. The seen session's
 * command surface is the read-only allowlist plus exactly `SELECT` and one shape of `UID
 * STORE`:
 *
 *   UID STORE <uid> +FLAGS (\Seen)
 *   UID STORE <uid> +FLAGS.SILENT (\Seen)
 *
 * The STORE names one UID, only adds, and adds only `\Seen`. Every
 * STORE a session sends names the same UID, because a session marks one
 * message read. A session opens one mailbox, once (one SELECT or
 * EXAMINE), and a STORE must follow its SELECT, because the same UID
 * names a different message in another mailbox. A body fetch without PEEK sets `\Seen` as a side effect,
 * so it is a violation here as it is under the read-only law. Every
 * other command - `MOVE`, `COPY`, `APPEND`, `EXPUNGE`, `CLOSE`,
 * `DELETE`, plain `STORE`, a STORE that removes or replaces flags - is
 * outside the set.
 *
 * The law lives in one place so the seen-session test and the mark-read
 * step that checks every session's command lines share it.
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

const SEEN_SESSION_COMMANDS = new Set([...READ_ONLY_COMMANDS, "SELECT", "UID STORE"]);

/** The one STORE shape the law allows, after the tag. */
const SEEN_STORE = /^UID\s+STORE\s+(\d+)\s+\+FLAGS(?:\.SILENT)?\s+\(\\Seen\)$/i;

function stripTag(line: string): string {
  // Captured lines carry the IMAP tag ("A4 UID STORE ..." or "4 UID STORE ...").
  return line.replace(/^[A-Za-z0-9]+\s+/, "");
}

function commandName(line: string): string {
  if (line.startsWith("(*")) return "MASKED CONTINUATION";
  const parts = stripTag(line).split(/\s+/);
  const first = (parts[0] ?? "").toUpperCase();
  if (first === "UID") return `UID ${(parts[1] ?? "").toUpperCase()}`;
  return first;
}

/** Returns the first violating line, or null when the set is seen-session-legal. */
export function findSeenSessionViolation(commands: readonly string[]): string | null {
  let storedUid: string | null = null;
  let selections = 0;
  let selected = false;
  for (const line of commands) {
    const name = commandName(line);
    if (!SEEN_SESSION_COMMANDS.has(name)) {
      return `command not in seen-session allowlist: ${line}`;
    }
    // A UID means a different message in another mailbox, so a session
    // opens one mailbox, once, and stores only after a SELECT.
    if (name === "SELECT" || name === "EXAMINE") {
      selections += 1;
      if (selections > 1) {
        return `a seen session opens one mailbox; a second was opened: ${line}`;
      }
      selected = name === "SELECT";
    }
    // Non-PEEK body items set \Seen on every message they fetch.
    if (
      /FETCH/i.test(line) &&
      /BODY(?!\.PEEK)\[|BINARY(?!\.PEEK)\[|RFC822(?![.\w])|RFC822\.TEXT(?!\w)/i.test(line)
    ) {
      return `fetch requests a non-PEEK body item (sets \\Seen): ${line}`;
    }
    if (name === "UID STORE") {
      if (!selected) {
        return `UID STORE must follow the session's one SELECT: ${line}`;
      }
      const match = SEEN_STORE.exec(stripTag(line).trim());
      if (match === null) {
        return `UID STORE may only add \\Seen to one UID: ${line}`;
      }
      const uid = match[1] ?? "";
      if (storedUid !== null && uid !== storedUid) {
        return `a seen session marks one UID; a second UID was stored: ${line}`;
      }
      storedUid = uid;
    }
  }
  return null;
}
