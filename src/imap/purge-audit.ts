/**
 * The purge-session command law. The purge session's command surface
 * is the read-only allowlist (the same set `findReadOnlyViolation` uses)
 * PLUS exactly `SELECT`, `UID STORE` (only when the line carries
 * `+FLAGS.SILENT` or `+FLAGS` on a single UID and sets only \Deleted),
 * and `UID EXPUNGE` (single UID). Forbidden ANYWHERE: `MOVE`,
 * `APPEND`, `COPY`, `DELETE`, plain `EXPUNGE`, `CLOSE` (after SELECT
 * it would expunge every \Deleted message), any other STORE op.
 *
 * The law lives in one place so the tests and the apps share the
 * same source of truth.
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

const PURGE_SESSION_COMMANDS = new Set([
  ...READ_ONLY_COMMANDS,
  "SELECT",
  "UID STORE",
  "UID EXPUNGE",
]);

// Forbidden anywhere on a purge-session line. The session never
// issues these; if a line carries one, either the audit miscounts or
// the session is leaking a capability it must not have.
const FORBIDDEN_PURGE_KEYWORDS = ["APPEND", "CLOSE", "COPY", "DELETE", "MOVE"];

function commandName(line: string): string {
  if (line.startsWith("(*")) return "MASKED CONTINUATION";
  const parts = line.split(/\s+/);
  const first = parts[1] ?? parts[0] ?? "";
  if (/^UID$/i.test(first)) {
    const sub = (parts[2] ?? "").toUpperCase();
    if (sub === "SEARCH") return "UID SEARCH";
    if (sub === "FETCH") return "UID FETCH";
    if (sub === "STORE") return "UID STORE";
    if (sub === "EXPUNGE") return "UID EXPUNGE";
    if (sub === "MOVE") return "UID MOVE";
    return sub;
  }
  return first.toUpperCase();
}

function stripTag(line: string): string {
  // Captured lines carry the IMAP tag ("A4 UID STORE ..." or
  // "4 UID STORE ..."); the law parses the command itself.
  return line.replace(/^[A-Za-z0-9]+\s+/, "");
}

function parseStoreFlags(line: string): { op: string | null; flags: string[]; set: string } {
  // The purge session always emits `UID STORE <uid> +FLAGS.SILENT (\Deleted)`
  // via imapflow (verified in lib/commands/expunge.js + lib/commands/store.js).
  // We accept both `+FLAGS.SILENT (\Deleted)` and `+FLAGS (\Deleted)` so a
  // future imapflow variant without .SILENT still passes.
  const match = /^UID\s+STORE\s+(\S+)\s+([+-]?FLAGS(?:\.SILENT)?)\s*(?:\(([^)]*)\))?/i.exec(
    stripTag(line),
  );
  if (!match) return { flags: [], op: null, set: "" };
  const set = match[1] ?? "";
  const op = (match[2] ?? "").toUpperCase();
  const flagList = (match[3] ?? "").split(/\s+/).filter(Boolean);
  return { flags: flagList, op, set };
}

function parseExpungeSet(line: string): string {
  const match = /^UID\s+EXPUNGE\s+(\S+)/i.exec(stripTag(line));
  return match?.[1] ?? "";
}

function isSingleUid(spec: string): boolean {
  return /^\d+$/.test(spec);
}

/** Returns the first violating line, or null when the set is purge-session-legal. */
export function findPurgeSessionViolation(commands: readonly string[]): string | null {
  for (const line of commands) {
    const name = commandName(line);
    if (!PURGE_SESSION_COMMANDS.has(name)) {
      return `command not in purge-session allowlist: ${line}`;
    }
    if (name === "UID STORE") {
      const { flags, op, set } = parseStoreFlags(line);
      if (op === null) {
        return `UID STORE must be +FLAGS[.SILENT] (...); got: ${line}`;
      }
      if (op !== "+FLAGS" && op !== "+FLAGS.SILENT") {
        return `UID STORE must add Deleted; got op ${op}: ${line}`;
      }
      if (!isSingleUid(set)) {
        return `UID STORE must target exactly one UID; got set ${set}: ${line}`;
      }
      const normalized = flags.map((f) => (f.startsWith("\\") ? f : `\\${f}`));
      if (normalized.length !== 1 || normalized[0] !== "\\Deleted") {
        return `UID STORE may only set \\Deleted; got [${normalized.join(",")}]: ${line}`;
      }
    }
    if (name === "UID EXPUNGE") {
      const set = parseExpungeSet(line);
      if (!isSingleUid(set)) {
        return `UID EXPUNGE must target exactly one UID; got set ${set}: ${line}`;
      }
    }
  }
  // Plain EXPUNGE (no UID prefix) is forbidden anywhere.
  for (const offender of commands) {
    const stripped = stripTag(offender).toUpperCase();
    if (/(?:^|\s)EXPUNGE(?:\s|$)/.test(stripped) && !/^UID\s+EXPUNGE/.test(stripped)) {
      return `purge-session forbidden plain EXPUNGE: ${offender}`;
    }
  }
  for (const keyword of FORBIDDEN_PURGE_KEYWORDS) {
    const offender = commands.find((c) => {
      const upper = c.toUpperCase();
      return upper.includes(` ${keyword} `) || upper.startsWith(`${keyword} `);
    });
    if (offender) {
      return `purge-session forbidden command ${keyword} sent: ${offender}`;
    }
  }
  return null;
}
