/**
 * The purge JMAP session. It destroys one message for good and does
 * nothing else: one `Email/set` whose `destroy` names one id. The
 * interface has no member that updates or creates anything.
 *
 * The session requires a minted purge record id on every open, as the
 * IMAP purge session does: that id is the unit of accountability in the
 * purge log.
 *
 * The law in purge-audit.ts checks the record of what it sent
 * independently of this module; the caller collects the calls through
 * `sink` and holds them against the law once the session has closed.
 */

import type { JmapAccount, JmapCallSink } from "./account.ts";
import { JmapError, openTransport } from "./transport.ts";

export interface JmapPurgeSession {
  readonly accountId: string;
  /** The ids of the mailboxes the message lies in; null when it is gone. */
  mailboxIds(emailId: string): Promise<readonly string[] | null>;
  /**
   * Destroys one message. `gone` when the server holds no such message;
   * rejects when it refuses for any other reason. A session destroys
   * once: a second call rejects before anything is sent.
   */
  destroy(emailId: string): Promise<"destroyed" | "gone">;
  /** The minted purge record id this session was opened for. */
  actionId(): string;
  close(): Promise<void>;
}

export type JmapPurgeSessionFactory = (
  account: JmapAccount,
  actionId: string,
  options: { readonly sink: JmapCallSink; readonly timeoutMs?: number },
) => Promise<JmapPurgeSession>;

// RFC 8620 section 1.2: an Id is 1-255 characters of the URL-safe base64 alphabet.
const EMAIL_ID = /^[A-Za-z0-9_-]{1,255}$/;
const PURGE_RECORD_ID_PATTERN = /^x-[0-9a-f]{12}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertEmailId(emailId: string): void {
  if (!EMAIL_ID.test(emailId)) throw new JmapError("not an email id");
}

export const openJmapPurge: JmapPurgeSessionFactory = async (account, actionId, options) => {
  if (!PURGE_RECORD_ID_PATTERN.test(actionId)) {
    throw new JmapError("a purge session requires a minted actionId (x-<12 hex chars>)");
  }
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
  let spent = false;

  return {
    accountId,
    actionId: () => actionId,

    async mailboxIds(emailId) {
      assertEmailId(emailId);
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
    },

    async destroy(emailId) {
      assertEmailId(emailId);
      if (spent) throw new JmapError("a purge session destroys one message");
      spent = true;
      const responses = await transport.call([
        ["Email/set", { accountId, destroy: [emailId] }, "d"],
      ]);
      const result = answer(responses, "Email/set");
      if (Array.isArray(result.destroyed) && result.destroyed.includes(emailId)) {
        return "destroyed";
      }
      // Own keys only: an id may be spelled like a member of Object.prototype.
      const refused =
        isRecord(result.notDestroyed) && Object.hasOwn(result.notDestroyed, emailId)
          ? result.notDestroyed[emailId]
          : undefined;
      if (isRecord(refused) && refused.type === "notFound") return "gone";
      throw new JmapError(
        `Email/set was refused: ${isRecord(refused) ? String(refused.type ?? "unknown") : "no answer for the id"}`,
      );
    },

    async close() {
      transport.close();
    },
  };
};
