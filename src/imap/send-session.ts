/**
 * The send IMAP session. Its mutation surface is exactly APPEND - the
 * Sent-folder copy the send executor appends only after SMTP
 * acceptance, so a present Sent copy proves the send. It never
 * SELECTs read-write, never moves, stores, or expunges anything.
 *
 * The Sent folder is resolved through LIST special-use (\\Sent), the
 * same canonical-folder discipline the mutating session uses; the
 * append carries the full outgoing message (the
 * caller's own words, never received mail).
 */

import { ImapFlow } from "imapflow";
import type { ImapAccount, OnImapEvent } from "./account.ts";
import { connectGuarded } from "./connect.ts";

export class SendSessionError extends Error {
  readonly code = "SEND_SESSION_ERROR";

  constructor(reason: string) {
    super(`send session error: ${reason}`);
    this.name = "SendSessionError";
  }
}

export interface SendSession {
  /** Resolve the canonical \\Sent folder for this account (null: none found). */
  resolveSentFolder(): Promise<string | null>;
  /** Append the outgoing message to the Sent folder. */
  appendSent(folder: string, message: string): Promise<boolean>;
  close(): Promise<void>;
}

export async function openSendSession(
  account: ImapAccount,
  options?: {
    commandSink?: ((line: string) => void) | undefined;
    onEvent?: OnImapEvent;
    timeoutMs?: number;
  },
): Promise<SendSession> {
  const timeoutMs = options?.timeoutMs ?? 30_000;
  const onEvent = options?.onEvent ?? (() => {});
  const auditLogger =
    options?.commandSink !== undefined
      ? {
          debug: (entry: { msg?: string; src?: string }) => {
            if (entry?.src === "c" && typeof entry.msg === "string") {
              if (/^\S+\s+[A-Z]/.test(entry.msg)) {
                options?.commandSink?.(entry.msg);
              }
            }
          },
          error: () => {},
          fatal: () => {},
          info: () => {},
          trace: () => {},
          warn: () => {},
        }
      : false;

  const client = new ImapFlow({
    auth: { pass: account.pass.reveal(), user: account.user },
    disableAutoIdle: true,
    emitLogs: false,
    host: account.host,
    logger: auditLogger,
    port: account.port,
    secure: account.secure,
    socketTimeout: timeoutMs + 60_000,
  });

  let busy = false;
  const guard = async <T>(op: () => Promise<T>): Promise<T> => {
    if (busy) {
      throw new SendSessionError("another operation is in flight");
    }
    busy = true;
    try {
      return await op();
    } finally {
      busy = false;
    }
  };

  let dead: SendSessionError | null = null;
  client.on("error", (err: Error) => {
    onEvent("imap-client-error", account.name, { hasMessage: err.message.length > 0 });
    dead = new SendSessionError(`client error: ${err.message}`);
  });
  client.on("close", () => {
    onEvent("imap-client-close", account.name, {});
    dead = dead ?? new SendSessionError("connection closed");
  });

  await connectGuarded(client, account.name, onEvent);
  onEvent("session-open", account.name);

  return {
    async resolveSentFolder(): Promise<string | null> {
      return guard(async () => {
        if (dead) throw dead;
        const list = await client.list();
        const sent = list.find((f) => f.specialUse === "\\Sent");
        return sent ? sent.path : null;
      });
    },

    async appendSent(folder: string, message: string): Promise<boolean> {
      return guard(async () => {
        if (dead) throw dead;
        const result = await client.append(folder, message, ["\\Seen"], new Date());
        return result !== false;
      });
    },

    async close(): Promise<void> {
      if (dead) {
        onEvent("session-close", account.name);
        return;
      }
      try {
        await client.logout();
      } finally {
        onEvent("session-close", account.name);
      }
    },
  };
}
