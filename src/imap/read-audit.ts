/**
 * The read-only command law, in one place. The tests and
 * the apps check client command lines against it.
 *
 * A command line is `tag COMMAND [args...]` (or `tag UID FETCH ...`).
 * imapflow's logging compile masks credentials and literals before the
 * line reaches a sink, so the law sees the command shape only.
 *
 * Content fetches are allowed: BODY.PEEK / BINARY.PEEK sections
 * never set the seen flag, so they are read-only. A bare BODY[...] or
 * BINARY[...] fetch (no PEEK) sets \Seen and stays a violation, as do
 * the RFC822 body macros.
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

function commandName(line: string): string {
  // imapflow logs masked literal/continuation placeholders as
  // "(* ... *)"; tagged command lines carry the shape the law checks.
  // Untagged continuation payloads never reach the audit: read-session.ts
  // drops them at the sink.
  if (line.startsWith("(*")) {
    return "MASKED CONTINUATION";
  }
  const parts = line.split(/\s+/);
  const first = parts[1] ?? parts[0] ?? "";
  if (/^UID$/i.test(first)) {
    // UID MOVE, UID STORE, UID EXPUNGE and the rest are their own names,
    // and none is on the allowlist.
    return `UID ${(parts[2] ?? "").toUpperCase()}`;
  }
  return first.toUpperCase();
}

/**
 * Returns the first violating line, or null when the set is read-only.
 *
 * Only a line's command words are judged, never its arguments: a mailbox
 * name such as "Work Copy 2026" or "Deleted Messages" rides in the
 * arguments of EXAMINE, STATUS and LIST, and is not a command.
 */
export function findReadOnlyViolation(commands: readonly string[]): string | null {
  for (const line of commands) {
    const name = commandName(line);
    if (!READ_ONLY_COMMANDS.has(name)) {
      return `command not in read-only allowlist: ${line}`;
    }
    // Non-PEEK body items mutate (set \Seen); PEEK forms never do.
    if (
      (name === "FETCH" || name === "UID FETCH") &&
      /BODY(?!\.PEEK)\[|BINARY(?!\.PEEK)\[|RFC822(?![.\w])|RFC822\.TEXT(?!\w)/i.test(line)
    ) {
      return `fetch requests a non-PEEK body item (sets \\Seen): ${line}`;
    }
  }
  return null;
}
