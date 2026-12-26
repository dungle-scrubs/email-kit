/**
 * The read-only JMAP law, in one place. Tests and apps check a session's
 * recorded calls (account.ts, JmapCall) against it.
 *
 * Allowed: the `/get`, `/query`, `/changes` and `/queryChanges` methods of
 * mailboxes, emails and threads, search snippets, blob downloads and push
 * requests. Reading a body over JMAP never sets `$seen`, so every
 * `Email/get` is read-only. Every `/set`, `/copy`, `/import`, submission,
 * identity change and upload is a violation.
 */

import type { JmapCall } from "./account.ts";

const READ_ONLY_METHODS: ReadonlySet<string> = new Set([
  "Email/changes",
  "Email/get",
  "Email/query",
  "Email/queryChanges",
  "Mailbox/changes",
  "Mailbox/get",
  "Mailbox/query",
  "Mailbox/queryChanges",
  "SearchSnippet/get",
  "Thread/changes",
  "Thread/get",
]);

function describe(call: JmapCall): string {
  return call.kind === "method" ? call.name : call.kind;
}

/** Whether one call is inside the read-only set. */
export function isReadOnlyCall(call: JmapCall): boolean {
  if (call.kind === "download" || call.kind === "eventsource") return true;
  return call.kind === "method" && READ_ONLY_METHODS.has(call.name);
}

/** What a violation names: a method's name, or the kind of a request. */
export function describeCall(call: JmapCall): string {
  return describe(call);
}

// RFC 8620 section 1.2: an Id is 1-255 characters of the URL-safe base64 alphabet.
const ID = /^[A-Za-z0-9_-]{1,255}$/;

/** Whether `text` is a JMAP id, so not a back-reference or a mark the record left. */
export function isJmapId(text: string): boolean {
  return ID.test(text);
}

/** Whether a call's argument names are exactly `names`, given sorted as the record sorts them. */
export function namesExactly(args: readonly string[], names: readonly string[]): boolean {
  return args.length === names.length && args.every((arg, index) => arg === names[index]);
}

/** The first call outside the read-only set, or null when every call is read-only. */
export function findJmapReadOnlyViolation(calls: readonly JmapCall[]): string | null {
  for (const call of calls) {
    if (!isReadOnlyCall(call)) return describe(call);
  }
  return null;
}

/** A sink that keeps every call, for the law to check afterwards. */
export function jmapCallSink(): {
  readonly calls: JmapCall[];
  readonly sink: (call: JmapCall) => void;
} {
  const calls: JmapCall[] = [];
  return { calls, sink: (call) => calls.push(call) };
}
