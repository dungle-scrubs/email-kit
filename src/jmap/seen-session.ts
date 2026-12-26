/**
 * The seen JMAP session. It marks one message read and does nothing
 * else: one `Email/set` that sets `keywords/$seen` on one id, and an
 * `Email/get` of that id's keywords that reads back what the server
 * holds. The interface has no member that sets anything else.
 *
 * The law in seen-audit.ts checks the record of what it sent
 * independently of this module; the caller collects the calls through
 * `sink` and holds them against the law once the session has closed.
 */

import type { JmapAccount, JmapCallSink } from "./account.ts";
import { JmapError, openTransport } from "./transport.ts";

export interface JmapSeenSession {
  readonly accountId: string;
  /**
   * Sets `$seen` on one message. `gone` when the server holds no such
   * message; rejects when it refuses the update for any other reason.
   */
  addSeen(emailId: string): Promise<"gone" | "set">;
  /** The message's keywords as the server holds them; null when it is gone. */
  keywords(emailId: string): Promise<readonly string[] | null>;
  close(): Promise<void>;
}

export type JmapSeenSessionFactory = (
  account: JmapAccount,
  options: { readonly sink: JmapCallSink; readonly timeoutMs?: number },
) => Promise<JmapSeenSession>;

// RFC 8620 section 1.2: an Id is 1-255 characters of the URL-safe base64 alphabet.
const EMAIL_ID = /^[A-Za-z0-9_-]{1,255}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertEmailId(emailId: string): void {
  if (!EMAIL_ID.test(emailId)) throw new JmapError("not an email id");
}

export const openJmapSeen: JmapSeenSessionFactory = async (account, options) => {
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

  return {
    accountId,

    async addSeen(emailId) {
      assertEmailId(emailId);
      const responses = await transport.call([
        ["Email/set", { accountId, update: { [emailId]: { "keywords/$seen": true } } }, "s"],
      ]);
      const result = answer(responses, "Email/set");
      // Own keys only: an id may be spelled like a member of Object.prototype.
      if (isRecord(result.updated) && Object.hasOwn(result.updated, emailId)) return "set";
      const refused =
        isRecord(result.notUpdated) && Object.hasOwn(result.notUpdated, emailId)
          ? result.notUpdated[emailId]
          : undefined;
      if (isRecord(refused) && refused.type === "notFound") return "gone";
      throw new JmapError(
        `Email/set was refused: ${isRecord(refused) ? String(refused.type ?? "unknown") : "no answer for the id"}`,
      );
    },

    async keywords(emailId) {
      assertEmailId(emailId);
      const responses = await transport.call([
        ["Email/get", { accountId, ids: [emailId], properties: ["id", "keywords"] }, "g"],
      ]);
      const result = answer(responses, "Email/get");
      const entry = (Array.isArray(result.list) ? result.list : []).find(
        (candidate): candidate is Record<string, unknown> =>
          isRecord(candidate) && candidate.id === emailId,
      );
      if (entry === undefined) return null;
      return isRecord(entry.keywords)
        ? Object.entries(entry.keywords)
            .filter(([, value]) => value === true)
            .map(([key]) => key)
        : [];
    },

    async close() {
      transport.close();
    },
  };
};
