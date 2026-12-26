/**
 * The reversible-move JMAP session. It moves one message at a time from
 * one mailbox to another and puts a moved message back in the Inbox, and
 * does nothing else: each change is one `Email/set` that updates one id
 * with two patch keys, the source mailbox removed and the destination
 * added. The interface has no member that sets a keyword, creates a
 * message or destroys one.
 *
 * An email id names one message wherever it lies, so nothing is looked
 * up by Message-ID. Before each change the session reads the message's
 * mailboxes and refuses a move whose source no longer holds it: a patch
 * that removes a mailbox the message is not in would still add the
 * destination, and the message would lie in two places.
 *
 * The read and the change are two requests. Another client that moves
 * the message between them can leave it in two mailboxes: the law allows
 * no `ifInState`, so nothing ties the change to the read. A caller runs
 * one change at a time on a session.
 *
 * The law in move-audit.ts checks the record of what it sent
 * independently of this module; the caller collects the calls through
 * `sink` and holds them against the law once the session has closed.
 */

import type { MoveSurface } from "../imap/move-session.ts";
import type { JmapAccount, JmapCallSink } from "./account.ts";
import { JmapError, openTransport } from "./transport.ts";

/** A mailbox as a move needs it: its id and its RFC 8621 role, lower case. */
export interface JmapMoveMailbox {
  readonly id: string;
  readonly name: string;
  readonly role: string | null;
}

export type JmapMoveOutcome =
  | { readonly moved: true }
  /**
   * `gone`: the server holds no such message. `not-in-source`: it lies
   * in neither the source nor the destination, so somebody moved it.
   */
  | { readonly moved: false; readonly refused: "gone" | "not-in-source" };

export type JmapPutBackOutcome =
  /** `already` when the message was in the Inbox and nothing was sent. */
  | { readonly moved: true; readonly already: boolean }
  /** `no-inbox`: the account has no mailbox with the inbox role. */
  | { readonly moved: false; readonly refused: "gone" | "no-inbox" | "not-in-source" };

export interface JmapMutatingSession {
  readonly accountId: string;
  /** Every mailbox with its role. */
  mailboxes(): Promise<readonly JmapMoveMailbox[]>;
  /** The id of the mailbox a move surface names on this account, by role; null when there is none. */
  resolveTarget(surface: MoveSurface): Promise<string | null>;
  /** The ids of the mailboxes the message lies in; null when it is gone. */
  mailboxIds(emailId: string): Promise<readonly string[] | null>;
  /**
   * Moves one message from `from` to `to`. A message already in `to`
   * and no longer in `from` counts as moved, so a move whose answer
   * was lost can be asked again. Rejects when the server refuses.
   */
  move(emailId: string, from: string, to: string): Promise<JmapMoveOutcome>;
  /**
   * Put back: makes sure a message moved to `from` is in the Inbox again
   * and no longer in `from`. A message in the Inbox and not in `from` is
   * left as it is.
   */
  putBackToInbox(emailId: string, from: string): Promise<JmapPutBackOutcome>;
  close(): Promise<void>;
}

export type JmapMutatingSessionFactory = (
  account: JmapAccount,
  options: { readonly sink: JmapCallSink; readonly timeoutMs?: number },
) => Promise<JmapMutatingSession>;

// RFC 8620 section 1.2: an Id is 1-255 characters of the URL-safe base64 alphabet.
const ID = /^[A-Za-z0-9_-]{1,255}$/;

const ROLE_BY_SURFACE: Record<MoveSurface, string> = {
  archive: "archive",
  spam: "junk",
  trash: "trash",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertId(id: string, what: string): void {
  if (!ID.test(id)) throw new JmapError(`not ${what} id`);
}

export const openJmapMutating: JmapMutatingSessionFactory = async (account, options) => {
  const transport = await openTransport(account, options.sink, options.timeoutMs ?? 30_000);
  const accountId = transport.accountId;
  const answer = (
    responses: readonly (readonly [string, Record<string, unknown>, string])[],
    name: string,
  ): Record<string, unknown> => {
    const found = responses.find(([n]) => n === name);
    if (found === undefined) throw new JmapError(`no ${name} response`);
    return found[1];
  };

  const mailboxes = async (): Promise<readonly JmapMoveMailbox[]> => {
    const responses = await transport.call([["Mailbox/get", { accountId, ids: null }, "m"]]);
    const list = answer(responses, "Mailbox/get").list;
    return (Array.isArray(list) ? list : []).filter(isRecord).map((m) => ({
      id: typeof m.id === "string" ? m.id : "",
      name: typeof m.name === "string" ? m.name : "",
      role: typeof m.role === "string" ? m.role.toLowerCase() : null,
    }));
  };

  const byRole = async (role: string): Promise<string | null> =>
    (await mailboxes()).find((m) => m.role === role && m.id !== "")?.id ?? null;

  const mailboxIds = async (emailId: string): Promise<readonly string[] | null> => {
    const responses = await transport.call([
      ["Email/get", { accountId, ids: [emailId], properties: ["id", "mailboxIds"] }, "g"],
    ]);
    const list = answer(responses, "Email/get").list;
    const entry = (Array.isArray(list) ? list : []).find(
      (candidate): candidate is Record<string, unknown> =>
        isRecord(candidate) && candidate.id === emailId,
    );
    if (entry === undefined) return null;
    return isRecord(entry.mailboxIds)
      ? Object.entries(entry.mailboxIds)
          .filter(([, value]) => value === true)
          .map(([key]) => key)
      : [];
  };

  /** One `Email/set`: `from` removed, `to` added. `gone` when the server holds no such message. */
  const patch = async (emailId: string, from: string, to: string): Promise<"gone" | "moved"> => {
    const responses = await transport.call([
      [
        "Email/set",
        {
          accountId,
          update: { [emailId]: { [`mailboxIds/${from}`]: null, [`mailboxIds/${to}`]: true } },
        },
        "s",
      ],
    ]);
    const result = answer(responses, "Email/set");
    // Own keys only: an id may be spelled like a member of Object.prototype.
    if (isRecord(result.updated) && Object.hasOwn(result.updated, emailId)) return "moved";
    const refused =
      isRecord(result.notUpdated) && Object.hasOwn(result.notUpdated, emailId)
        ? result.notUpdated[emailId]
        : undefined;
    if (isRecord(refused) && refused.type === "notFound") return "gone";
    throw new JmapError(
      `Email/set was refused: ${isRecord(refused) ? String(refused.type ?? "unknown") : "no answer for the id"}`,
    );
  };

  return {
    accountId,
    mailboxes,
    async mailboxIds(emailId) {
      assertId(emailId, "an email");
      return mailboxIds(emailId);
    },

    resolveTarget: (surface) => byRole(ROLE_BY_SURFACE[surface]),

    async move(emailId, from, to) {
      assertId(emailId, "an email");
      assertId(from, "a mailbox");
      assertId(to, "a mailbox");
      if (from === to) throw new JmapError("a move needs two mailboxes");
      const held = await mailboxIds(emailId);
      if (held === null) return { moved: false, refused: "gone" };
      if (!held.includes(from)) {
        return held.includes(to) ? { moved: true } : { moved: false, refused: "not-in-source" };
      }
      return (await patch(emailId, from, to)) === "gone"
        ? { moved: false, refused: "gone" }
        : { moved: true };
    },

    async putBackToInbox(emailId, from) {
      assertId(emailId, "an email");
      assertId(from, "a mailbox");
      const inbox = await byRole("inbox");
      if (inbox === null) return { moved: false, refused: "no-inbox" };
      const held = await mailboxIds(emailId);
      if (held === null) return { moved: false, refused: "gone" };
      // Still in `from`: take it out, also when the Inbox already holds it.
      if (from !== inbox && held.includes(from)) {
        return (await patch(emailId, from, inbox)) === "gone"
          ? { moved: false, refused: "gone" }
          : { already: false, moved: true };
      }
      return held.includes(inbox)
        ? { already: true, moved: true }
        : { moved: false, refused: "not-in-source" };
    },

    async close() {
      transport.close();
    },
  };
};
