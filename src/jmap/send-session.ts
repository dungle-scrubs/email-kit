/**
 * The send session: it submits one message through the account's own API,
 * on a token that may send. One request makes the message and submits it:
 *
 *   Email/set { create: { draft } }
 *   EmailSubmission/set { create: { send: { identityId, emailId: "#draft" } },
 *     onSuccessUpdateEmail or onSuccessDestroyEmail }
 *
 * The message the server keeps is the one it sent, so Sent holds one copy,
 * or none when `saveSent` is false. The server takes the recipients from
 * To, Cc and Bcc and removes Bcc from what it delivers; the Sent copy
 * keeps it.
 *
 * What a caller depends on:
 *   - `accepted`: the server took the submission. `filed` is false when it
 *     then failed to move or remove its copy, which stays in Drafts.
 *   - `rejected`: a definite no, with nothing submitted. `reason` is an
 *     error type this module knows, `unknown`, or its own; never the
 *     server's text, which may hold an address.
 *   - `uncertain`: the request went out and no answer says for certain what
 *     became of it. That covers an error that can also follow a message
 *     already handed on (`serverFail`), one this module does not know, and
 *     any answer that does not fit the request. The message may be on its
 *     way. Only a person may decide to send it again.
 *   - thrown before the send: nothing was submitted.
 *
 * Email/set and EmailSubmission/set are two methods, so a refused
 * submission can leave its message in Drafts. The session then reads the
 * message the server named, and destroys it only when it is the one just
 * made. When that fails the draft stays; the send is `rejected` all the same.
 *
 * The law in send-audit.ts checks the record of what it sent independently
 * of this module.
 */

import type { JmapAccount, JmapCallSink } from "./account.ts";
import { DRAFT, SEND } from "./send-audit.ts";
import { JmapError, type MethodResponse, openTransport, SUBMISSION } from "./transport.ts";

export interface JmapSendAddress {
  readonly email: string;
  readonly name: string | null;
}

export interface JmapSendAttachment {
  readonly bytes: Uint8Array;
  /** A bare Content-ID makes the attachment inline. */
  readonly cid?: string;
  readonly name: string;
  readonly type: string;
}

export interface JmapSendMessage {
  readonly attachments: readonly JmapSendAttachment[];
  readonly bcc: readonly JmapSendAddress[];
  readonly cc: readonly JmapSendAddress[];
  readonly from: JmapSendAddress;
  readonly html: string;
  /** Message-IDs, with or without their angle brackets. */
  readonly inReplyTo: readonly string[];
  readonly messageId: string;
  readonly references: readonly string[];
  readonly sentAt: Date;
  readonly subject: string;
  readonly text: string;
  readonly to: readonly JmapSendAddress[];
}

export type JmapSendOutcome =
  | {
      readonly kind: "accepted";
      readonly filed: boolean;
      readonly emailId: string;
      readonly submissionId: string;
    }
  | { readonly kind: "rejected"; readonly reason: string }
  | { readonly kind: "uncertain" };

export interface JmapSendIdentity extends JmapSendAddress {
  readonly id: string;
}

export interface JmapSendSession {
  readonly accountId: string;
  listIdentities(): Promise<readonly JmapSendIdentity[]>;
  /** Submits one message; a session sends once. */
  send(
    message: JmapSendMessage,
    options: {
      /**
       * Asked last, when nothing of the message but its files is at the
       * server: a reason refuses the send there, null lets it go on.
       */
      readonly beforeSubmit?: (() => Promise<string | null>) | undefined;
      /** Require a matching address, ignoring case. Excludes domain wildcards. */
      readonly exactIdentity?: boolean;
      readonly saveSent: boolean;
    },
  ): Promise<JmapSendOutcome>;
  close(): Promise<void>;
}

export type JmapSendSessionFactory = (
  account: JmapAccount,
  options: {
    readonly sink: JmapCallSink;
    readonly timeoutMs?: number;
    /** How long one file's upload may take; two minutes by default. */
    readonly uploadTimeoutMs?: number;
  },
) => Promise<JmapSendSession>;

// RFC 8620 section 1.2: an Id is 1-255 characters of the URL-safe base64 alphabet.
const ID = /^[A-Za-z0-9_-]{1,255}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Why a record was refused, each a reason nothing was made or sent (RFC 8620 5.3, RFC 8621 4.6, 7.5). */
const REFUSALS: ReadonlySet<string> = new Set([
  "blobNotFound",
  "forbidden",
  "forbiddenFrom",
  "forbiddenMailFrom",
  "forbiddenToSend",
  "invalidEmail",
  "invalidProperties",
  "invalidRecipients",
  "noRecipients",
  "notFound",
  "overQuota",
  "rateLimit",
  "tooLarge",
  "tooManyKeywords",
  "tooManyMailboxes",
  "tooManyRecipients",
]);

/**
 * The method errors that say the method never ran (RFC 8620 sections 3.6.2
 * and 5.3). `serverFail` and `serverUnavailable` are not among them: the
 * server can fail, or lose something it needs, after it handed the message
 * on.
 */
const NOT_RUN: ReadonlySet<string> = new Set([
  "accountNotFound",
  "accountNotSupportedByMethod",
  "accountReadOnly",
  "forbidden",
  "invalidArguments",
  "invalidResultReference",
  "requestTooLarge",
  "stateMismatch",
  "unknownMethod",
]);

/** An error's type when `known` holds it, else null. */
function knownType(error: unknown, known: ReadonlySet<string>): string | null {
  const type = isRecord(error) ? error.type : undefined;
  return typeof type === "string" && known.has(type) ? type : null;
}

const MESSAGE_ID = /^[^\s<>()@]+@[^\s<>()@]+$/;

/** JMAP spells a Message-ID without its angle brackets; null for what is not one. */
function bare(id: string): string | null {
  const text = id.trim().replace(/^<|>$/g, "");
  return MESSAGE_ID.test(text) ? text : null;
}

function bareIds(ids: readonly string[]): string[] {
  return ids.map(bare).filter((id) => id !== null);
}

/** Text as JMAP spells it: line ends are LF, and the server writes the wire's. */
function lines(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

/** A file's media type without its parameters, which a body part's `type` does not take. */
function mediaType(type: string): string {
  return type.replace(/;.*$/s, "").trim().toLowerCase();
}

/** Whether an identity lets the account send as `address`: its own, or any of its domain's. */
function covers(identity: string, address: string, exact: boolean): boolean {
  const own = identity.toLowerCase();
  const from = address.toLowerCase();
  return own.startsWith("*@") ? !exact && from.endsWith(own.slice(1)) : own === from;
}

function listOf(responses: readonly MethodResponse[], name: string): Record<string, unknown>[] {
  const found = responses.find(([n]) => n === name)?.[1].list;
  if (!Array.isArray(found)) throw new JmapError(`no ${name} response`);
  return found.filter(isRecord);
}

function identitiesOf(responses: readonly MethodResponse[]): JmapSendIdentity[] {
  return listOf(responses, "Identity/get").flatMap(({ email, id, name }) =>
    typeof email === "string" && typeof id === "string"
      ? [{ email, id, name: typeof name === "string" ? name : null }]
      : [],
  );
}

/** `record[key]` when it is the record's own: an id may be spelled like a member of Object.prototype. */
function own(record: unknown, key: string): unknown {
  return isRecord(record) && Object.hasOwn(record, key) ? record[key] : undefined;
}

/** What became of one created record. */
type Made =
  | { readonly kind: "made"; readonly id: string }
  /** `reason` is null when the type is not one this module knows. */
  | { readonly kind: "refused"; readonly reason: string | null }
  | { readonly kind: "unclear" };

function madeBy(
  answer: MethodResponse | undefined,
  method: string,
  accountId: string,
  key: string,
): Made {
  if (answer === undefined) return { kind: "unclear" };
  const [name, args] = answer;
  if (name === "error") return { kind: "refused", reason: knownType(args, NOT_RUN) };
  if (name !== method || args.accountId !== accountId) return { kind: "unclear" };
  const created = own(args.created, key);
  const refused = own(args.notCreated, key);
  if (refused !== undefined && created === undefined) {
    return { kind: "refused", reason: knownType(refused, REFUSALS) };
  }
  if (refused === undefined && isRecord(created)) {
    const { id } = created;
    if (typeof id === "string" && ID.test(id)) return { id, kind: "made" };
  }
  return { kind: "unclear" };
}

/** What the server's answer says of the send, and the id of a message it left behind. */
function read(
  responses: readonly MethodResponse[],
  accountId: string,
  saveSent: boolean,
): { readonly leftover: string | null; readonly outcome: JmapSendOutcome } {
  const uncertain = { leftover: null, outcome: { kind: "uncertain" } } as const;
  // One answer for each call in order, then the implicit Email/set, which
  // answers under the submission's call id too (RFC 8621 section 7.5).
  const [first, second, filing] = responses;
  if (
    responses.length > 3 ||
    first?.[2] !== "e" ||
    second?.[2] !== "s" ||
    (filing !== undefined && filing[2] !== "s")
  ) {
    return uncertain;
  }
  const draft = madeBy(first, "Email/set", accountId, DRAFT);
  const submission = madeBy(second, "EmailSubmission/set", accountId, SEND);
  if (submission.kind === "made" && draft.kind === "made") {
    const args = filing?.[0] === "Email/set" && filing[1].accountId === accountId ? filing[1] : {};
    const filed = saveSent
      ? own(args.updated, draft.id) !== undefined
      : Array.isArray(args.destroyed) && args.destroyed.includes(draft.id);
    return {
      leftover: null,
      outcome: { emailId: draft.id, filed, kind: "accepted", submissionId: submission.id },
    };
  }
  // Something was filed, so something was sent, whatever the rest says.
  if (submission.kind !== "refused" || submission.reason === null || filing !== undefined) {
    return uncertain;
  }
  // A submission of a message that was not made says only that; why it was
  // not made is the reason.
  const reason = draft.kind === "refused" ? (draft.reason ?? "unknown") : submission.reason;
  return {
    leftover: draft.kind === "made" ? draft.id : null,
    outcome: { kind: "rejected", reason },
  };
}

export const openJmapSend: JmapSendSessionFactory = async (account, options) => {
  const transport = await openTransport(account, options.sink, options.timeoutMs ?? 30_000, [
    SUBMISSION,
  ]);
  const accountId = transport.accountId;
  if (!transport.maySubmit) {
    transport.close();
    throw new JmapError("this token may not send");
  }
  let used = false;

  const addresses = (list: readonly JmapSendAddress[]) =>
    list.map(({ email, name }) => ({ email, name }));

  /** Destroys the draft a refused submission left, once it is seen to be this session's own. */
  const removeDraft = async (id: string, messageId: string, drafts: string): Promise<void> => {
    try {
      const properties = ["id", "keywords", "mailboxIds", "messageId"];
      const answers = await transport.call([
        ["Email/get", { accountId, ids: [id], properties }, "g"],
      ]);
      if (answers.some(([, args]) => args.accountId !== accountId)) return;
      const [found, ...others] = listOf(answers, "Email/get");
      const ids = found?.messageId;
      const isOwn =
        others.length === 0 &&
        found?.id === id &&
        Array.isArray(ids) &&
        ids.length === 1 &&
        ids[0] === messageId &&
        own(found.keywords, "$draft") === true &&
        isRecord(found.mailboxIds) &&
        own(found.mailboxIds, drafts) === true &&
        Object.keys(found.mailboxIds).length === 1;
      if (isOwn) await transport.submit([["Email/set", { accountId, destroy: [id] }, "d"]]);
    } catch {
      // The draft stays; the send was refused all the same.
    }
  };

  return {
    accountId,
    async listIdentities() {
      return identitiesOf(await transport.call([["Identity/get", { accountId, ids: null }, "i"]]));
    },
    async send(message, { beforeSubmit, exactIdentity = false, saveSent }) {
      if (used) throw new JmapError("a send session sends once");
      used = true;
      const messageId = bare(message.messageId);
      if (messageId === null) throw new JmapError("the message has no usable Message-ID");
      let total = 0;
      for (const { bytes, cid } of message.attachments) {
        if (cid !== undefined && (!MESSAGE_ID.test(cid) || !/^[!-~]+$/.test(cid))) {
          throw new JmapError("invalid attachment Content-ID");
        }
        if (transport.maxSizeUpload !== null && bytes.byteLength > transport.maxSizeUpload) {
          return { kind: "rejected", reason: "upload-limit" };
        }
        total += bytes.byteLength;
      }
      if (
        transport.maxSizeAttachmentsPerEmail !== null &&
        total > transport.maxSizeAttachmentsPerEmail
      ) {
        return { kind: "rejected", reason: "attachment-limit" };
      }
      const answers = await transport.call([
        ["Identity/get", { accountId, ids: null }, "i"],
        ["Mailbox/get", { accountId, ids: null, properties: ["id", "role"] }, "m"],
      ]);
      const identities = identitiesOf(answers).filter(({ email }) =>
        covers(email, message.from.email, exactIdentity),
      );
      // The address as it is spelled, then in another case, then one that
      // covers its whole domain.
      const identity =
        identities.find(({ email }) => email === message.from.email) ??
        identities.find(({ email }) => !email.startsWith("*@")) ??
        identities[0];
      if (identity === undefined) return { kind: "rejected", reason: "no-identity" };
      const mailboxes = listOf(answers, "Mailbox/get");
      const byRole = (role: string): string | null => {
        const id = mailboxes.find(
          (entry) => typeof entry.role === "string" && entry.role.toLowerCase() === role,
        )?.id;
        return typeof id === "string" && ID.test(id) ? id : null;
      };
      const drafts = byRole("drafts");
      const sent = byRole("sent");
      if (drafts === null) return { kind: "rejected", reason: "no-drafts-mailbox" };
      if (saveSent && sent === null) return { kind: "rejected", reason: "no-sent-mailbox" };

      const attachments: Record<string, unknown>[] = [];
      for (const { bytes, cid, name, type } of message.attachments) {
        try {
          const blobId = await transport.upload(bytes, type, options.uploadTimeoutMs ?? 120_000);
          attachments.push({
            blobId,
            name,
            type: mediaType(type),
            ...(cid === undefined ? { disposition: "attachment" } : { cid, disposition: "inline" }),
          });
        } catch (error) {
          if (error instanceof JmapError && error.status === 413) {
            return { kind: "rejected", reason: "upload-limit" };
          }
          throw error;
        }
      }

      const inReplyTo = bareIds(message.inReplyTo);
      const references = bareIds(message.references);
      const answer = await transport.submit(
        [
          [
            "Email/set",
            {
              accountId,
              create: {
                [DRAFT]: {
                  bodyValues: {
                    html: { value: lines(message.html) },
                    text: { value: lines(message.text) },
                  },
                  from: addresses([message.from]),
                  htmlBody: [{ partId: "html", type: "text/html" }],
                  keywords: { $draft: true, $seen: true },
                  mailboxIds: { [drafts]: true },
                  messageId: [messageId],
                  // Whole seconds, so with no fraction (RFC 8620 section 1.4).
                  sentAt: message.sentAt.toISOString().replace(/\.\d+Z$/, "Z"),
                  subject: message.subject,
                  textBody: [{ partId: "text", type: "text/plain" }],
                  ...(attachments.length === 0 ? {} : { attachments }),
                  ...(message.bcc.length === 0 ? {} : { bcc: addresses(message.bcc) }),
                  ...(message.cc.length === 0 ? {} : { cc: addresses(message.cc) }),
                  ...(inReplyTo.length === 0 ? {} : { inReplyTo }),
                  ...(references.length === 0 ? {} : { references }),
                  ...(message.to.length === 0 ? {} : { to: addresses(message.to) }),
                },
              },
            },
            "e",
          ],
          [
            "EmailSubmission/set",
            {
              accountId,
              create: { [SEND]: { emailId: `#${DRAFT}`, identityId: identity.id } },
              ...(saveSent
                ? {
                    onSuccessUpdateEmail: {
                      [`#${SEND}`]: {
                        "keywords/$draft": null,
                        [`mailboxIds/${drafts}`]: null,
                        [`mailboxIds/${sent}`]: true,
                      },
                    },
                  }
                : { onSuccessDestroyEmail: [`#${SEND}`] }),
            },
            "s",
          ],
        ],
        beforeSubmit,
      );
      if (answer.kind === "refused") return { kind: "rejected", reason: answer.reason };
      if (answer.kind === "unknown") return { kind: "uncertain" };
      const { leftover, outcome } = read(answer.responses, accountId, saveSent);
      if (leftover !== null) await removeDraft(leftover, messageId, drafts);
      return outcome;
    },
    async close() {
      transport.close();
    },
  };
};
