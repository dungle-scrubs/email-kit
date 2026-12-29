/**
 * The send-session JMAP law. A send session sends one message: its calls
 * are the read-only set, `Identity/get`, uploads, and one send, which is
 * two calls side by side,
 *
 *   Email/set { accountId, create: { draft: ... } }
 *   EmailSubmission/set { accountId, create: { send: { emailId: "#draft" } },
 *     onSuccessUpdateEmail: { "#send": {
 *       "mailboxIds/<drafts>": null, "mailboxIds/<sent>": true,
 *       "keywords/$draft": null } } }
 *
 * or the same with `onSuccessDestroyEmail: ["#send"]` when no copy is
 * kept. So what is submitted is always the message the session made, never
 * one that was there before. After the send, one `Email/set` may destroy
 * one message: the draft a refused submission left behind. A second send,
 * a submission alone or in a later request, a message made and not
 * submitted, an upload after the send, or any other shape is a violation.
 * So is a submission that sets anything but its message and identity: an
 * `envelope` could name recipients the message does not.
 *
 * The law lives in one place so the session's test and the app that
 * checks every session's record share it.
 */

import type { JmapCall } from "./account.ts";
import { describeCall, isJmapId, isReadOnlyCall, namesExactly } from "./read-audit.ts";

/** The creation ids of the message and of its submission. */
export const DRAFT = "draft";
export const SEND = "send";

const MAILBOX_KEY = /^mailboxIds\/([A-Za-z0-9_-]{1,255})$/;

/** What the session's message may set: no raw header, and nothing the server would keep quiet about. */
const MESSAGE_KEYS: ReadonlySet<string> = new Set([
  "attachments",
  "bcc",
  "bodyValues",
  "cc",
  "from",
  "htmlBody",
  "inReplyTo",
  "keywords",
  "mailboxIds",
  "messageId",
  "references",
  "sentAt",
  "subject",
  "textBody",
  "to",
]);

type MethodRecord = Extract<JmapCall, { readonly kind: "method" }>;

/** Whether the submission files its message in another mailbox and ends its being a draft. */
function filesTheMessage(call: MethodRecord): boolean {
  if (!namesExactly(call.args, ["accountId", "create", "onSuccessUpdateEmail"])) return false;
  if (!namesExactly(call.ids, [`#${SEND}`, SEND, `#${DRAFT}`])) return false;
  if (call.patch.length !== 3 || call.patch.some(([id]) => id !== `#${SEND}`)) return false;
  const find = (matches: (key: string) => boolean, value: true | null) =>
    call.patch.find((entry) => matches(entry[1]) && entry[2] === value)?.[1];
  const from = find((key) => MAILBOX_KEY.test(key), null);
  const to = find((key) => MAILBOX_KEY.test(key), true);
  const draft = find((key) => key === "keywords/$draft", null);
  return from !== undefined && to !== undefined && draft !== undefined && from !== to;
}

/** Whether the submission destroys its message once it is on its way. */
function destroysTheMessage(call: MethodRecord): boolean {
  return (
    namesExactly(call.args, ["accountId", "create", "onSuccessDestroyEmail"]) &&
    namesExactly(call.ids, [`#${SEND}`, SEND, `#${DRAFT}`]) &&
    call.patch.length === 0
  );
}

/** The first call outside the send-session law, described, or null when every call is inside it. */
export function findJmapSendViolation(calls: readonly JmapCall[]): string | null {
  let stage: "before" | "made" | "sent" | "cleaned" = "before";
  let request = 0;
  for (const call of calls) {
    if (stage === "made") {
      if (call.kind !== "method" || call.name !== "EmailSubmission/set") {
        return "a message is made only to be sent by the next call";
      }
      if (!filesTheMessage(call) && !destroysTheMessage(call)) {
        return "a submission sends the message just made, and files or destroys that message only";
      }
      if (call.request !== request) return "a message is made and sent in one request";
      const [[, keys] = ["", []], ...others] = call.made;
      if (others.length > 0 || !namesExactly(keys, ["emailId", "identityId"])) {
        return "a submission names its message and its identity, and nothing else";
      }
      stage = "sent";
      continue;
    }
    if (isReadOnlyCall(call)) continue;
    if (call.kind === "method" && call.name === "Identity/get") continue;
    if (call.kind === "upload" && stage === "before") continue;
    if (call.kind !== "method" || call.name !== "Email/set") return describeCall(call);
    if (stage === "before") {
      if (!namesExactly(call.args, ["accountId", "create"]) || !namesExactly(call.ids, [DRAFT])) {
        return "a send session makes one message before it sends";
      }
      if (call.made.some(([, keys]) => keys.some((key) => !MESSAGE_KEYS.has(key)))) {
        return "a message sets a property a send session does not";
      }
      request = call.request;
      stage = "made";
      continue;
    }
    const [id, ...others] = call.ids;
    if (
      stage !== "sent" ||
      !namesExactly(call.args, ["accountId", "destroy"]) ||
      id === undefined ||
      others.length > 0 ||
      !isJmapId(id)
    ) {
      return "after its send a session may only destroy one message, once";
    }
    stage = "cleaned";
  }
  return stage === "made" ? "a message was made and not sent" : null;
}
