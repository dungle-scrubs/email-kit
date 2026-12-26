/**
 * The purge-session JMAP law. A purge session destroys one message: its
 * calls are the read-only set plus at most one `Email/set` of the shape
 *
 *   Email/set { accountId, destroy: [<id>] }
 *
 * It names exactly one id and nothing else. An `update`, a `create`, any
 * other argument, two ids or a second destroy is a violation, as is
 * every call outside the read-only set (read-audit.ts).
 *
 * The law lives in one place so the session's test and the app that
 * checks every session's record share it.
 */

import type { JmapCall } from "./account.ts";
import { describeCall, isJmapId, isReadOnlyCall, namesExactly } from "./read-audit.ts";

/** The first call outside the purge-session law, described, or null when every call is inside it. */
export function findJmapPurgeViolation(calls: readonly JmapCall[]): string | null {
  let destroyed = false;
  for (const call of calls) {
    if (isReadOnlyCall(call)) continue;
    if (call.kind !== "method" || call.name !== "Email/set") return describeCall(call);
    if (!namesExactly(call.args, ["accountId", "destroy"])) {
      return `Email/set may name only accountId and destroy: ${call.args.join(",")}`;
    }
    const [id, ...others] = call.ids;
    if (id === undefined || others.length > 0 || !isJmapId(id)) {
      return "Email/set must destroy exactly one message, by its id";
    }
    if (destroyed) return "a purge session destroys one message; a second destroy was sent";
    destroyed = true;
  }
  return null;
}
