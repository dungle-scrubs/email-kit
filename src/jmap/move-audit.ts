/**
 * The move-session JMAP law. A mutating session moves messages between
 * mailboxes: its calls are the read-only set plus `Email/set` calls of
 * one shape,
 *
 *   Email/set { accountId, update: { <id>: {
 *     "mailboxIds/<from>": null, "mailboxIds/<to>": true } } }
 *
 * Each names exactly one id and exactly those two patch keys: one
 * mailbox removed, a different one added. A `create`, a `destroy`, any
 * other argument, a keyword or any other patch key, a whole `mailboxIds`
 * object, a message added to a mailbox without leaving one or removed
 * without entering one is a violation, as is every call outside the
 * read-only set (read-audit.ts).
 *
 * The law lives in one place so the session's test and the app that
 * checks every session's record share it.
 */

import type { JmapCall } from "./account.ts";
import { describeCall, isJmapId, isReadOnlyCall, namesExactly } from "./read-audit.ts";

const MAILBOX_KEY = /^mailboxIds\/([A-Za-z0-9_-]{1,255})$/;

/** The first call outside the move-session law, described, or null when every call is inside it. */
export function findJmapMutatingViolation(calls: readonly JmapCall[]): string | null {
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
    const [first, second, ...more] = call.patch;
    if (first === undefined || second === undefined || more.length > 0) {
      return "a move sets exactly two patch keys";
    }
    const removed = [first, second].find((entry) => entry[2] === null);
    const added = [first, second].find((entry) => entry[2] === true);
    const from = removed === undefined ? null : MAILBOX_KEY.exec(removed[1]);
    const to = added === undefined ? null : MAILBOX_KEY.exec(added[1]);
    if (from === null || to === null || from[1] === to[1]) {
      return "a move removes one mailbox and adds another, and sets nothing else";
    }
  }
  return null;
}
