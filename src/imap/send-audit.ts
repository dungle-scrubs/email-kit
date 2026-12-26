/**
 * The send-session command law. The session's surface is the read-only allowlist plus exactly
 * `APPEND` (the Sent-folder copy, which the caller issues only
 * AFTER SMTP acceptance). Everything else mutating - MOVE, STORE,
 * EXPUNGE, plain DELETE, COPY - is forbidden anywhere on the line.
 *
 * The law lives in one place so the send-session test and any live
 * verification worker share the same source of truth.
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

const SEND_SESSION_COMMANDS = new Set([...READ_ONLY_COMMANDS, "APPEND"]);

const FORBIDDEN_SEND_KEYWORDS = ["CLOSE", "COPY", "DELETE", "EXPUNGE", "MOVE", "STORE"];

function stripTag(line: string): string {
  return line.replace(/^[A-Za-z0-9]+\s+/, "");
}

function commandName(line: string): string {
  const stripped = stripTag(line);
  if (stripped.startsWith("(*")) return "MASKED CONTINUATION";
  const parts = stripped.split(/\s+/);
  const first = parts[0] ?? "";
  if (/^UID$/i.test(first)) {
    const sub = (parts[1] ?? "").toUpperCase();
    if (sub === "SEARCH") return "UID SEARCH";
    if (sub === "FETCH") return "UID FETCH";
    return sub;
  }
  return first.toUpperCase();
}

/** Returns the first violating line, or null when the set is send-session-legal. */
export function findSendSessionViolation(commands: readonly string[]): string | null {
  for (const line of commands) {
    const name = commandName(line);
    if (!SEND_SESSION_COMMANDS.has(name)) {
      return `command not in send-session allowlist: ${line}`;
    }
  }
  for (const keyword of FORBIDDEN_SEND_KEYWORDS) {
    const offender = commands.find((c) => {
      const stripped = stripTag(c).toUpperCase();
      return stripped.startsWith(`${keyword} `);
    });
    if (offender) {
      return `send-session forbidden command ${keyword} sent: ${offender}`;
    }
  }
  return null;
}
