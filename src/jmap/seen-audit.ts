/**
 * The seen-session JMAP law. A seen session marks one message read: its
 * calls are the read-only set plus `Email/set` calls of one shape,
 *
 *   Email/set { accountId, update: { <id>: { "keywords/$seen": true } } }
 *
 * Each names exactly one id and sets exactly that one patch key to true,
 * and every `Email/set` of the session names the same id. A `create`, a
 * `destroy`, any other argument, any other patch key, a `$seen` removed
 * (null) or a second id is a violation, as is every call outside the
 * read-only set (read-audit.ts).
 *
 * The law lives in one place so the session's test and the app that
 * checks every session's record share it.
 */

import type { JmapCall } from "./account.ts";
import { describeCall, isJmapId, isReadOnlyCall, namesExactly } from "./read-audit.ts";

const SEEN_KEY = "keywords/$seen";

/** The first call outside the seen-session law, described, or null when every call is inside it. */
export function findJmapSeenViolation(calls: readonly JmapCall[]): string | null {
  let marked: string | null = null;
  for (const call of calls) {
    if (isReadOnlyCall(call)) continue;
    if (call.kind !== "method" || call.name !== "Email/set") return describeCall(call);
    if (!namesExactly(call.args, ["accountId", "update"])) {
      return `Email/set may name only accountId and update: ${call.args.join(",")}`;
    }
    const [id, ...others] = call.ids;
    if (id === undefined || others.length > 0 || !isJmapId(id)) {
      return "Email/set must update exactly one message, by its id";
    }
    const [only, ...more] = call.patch;
    if (only === undefined || more.length > 0 || only[1] !== SEEN_KEY || only[2] !== true) {
      return `Email/set may only set ${SEEN_KEY} to true`;
    }
    if (marked !== null && id !== marked) {
      return "a seen session marks one message; a second was updated";
    }
    marked = id;
  }
  return null;
}
