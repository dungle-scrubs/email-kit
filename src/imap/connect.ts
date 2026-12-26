/**
 * Connects an ImapFlow client and keeps a lasting `error` listener on
 * every socket it uses, from the moment the socket exists.
 *
 * imapflow 1.7.8 listens for a socket's `error` with `once` and drops
 * its handlers when the connection closes, so a second error on the
 * same socket - a TLS read ECONNRESET after the first failure or after
 * close - has no listener and Node throws it as an uncaught exception.
 * This is the suspected cause of the hourly classify run dying with an
 * uncaught ECONNRESET on 2026-11-14 (the mechanism is reproduced in
 * tests/imap-connect.test.ts; production attribution is not proven).
 *
 * Without a proxy, imapflow creates its socket synchronously inside
 * `connect()`, before its first await, so the guard attaches right
 * after the call starts and covers the greeting, authentication and
 * connect failures too. It attaches again once `connect()` settles,
 * which covers a socket STARTTLS replaced (and a proxied socket).
 *
 * Known limit: a TLS socket STARTTLS creates is guarded only once
 * `connect()` settles, so two errors on it during the handshake could
 * still throw. Every configured account uses implicit TLS on port 993
 * (`secure: true`), where imapflow never runs STARTTLS; revisit this if
 * an account ever connects with `secure: false`.
 *
 * The listener only reports the event; the session's own `error` and
 * `close` listeners still mark the connection dead.
 */
import type { OnImapEvent } from "./account.ts";

/** The part of an IMAP client this needs; the sanctioned session modules pass theirs. */
interface ConnectableClient {
  connect(): Promise<void>;
}

export async function connectGuarded(
  client: ConnectableClient,
  accountName: string,
  onEvent: OnImapEvent,
): Promise<void> {
  const guarded = new WeakSet<NodeJS.EventEmitter>();
  const guardCurrentSocket = (): void => {
    const socket = (client as unknown as { socket?: NodeJS.EventEmitter | null }).socket;
    if (socket === undefined || socket === null || guarded.has(socket)) return;
    guarded.add(socket);
    socket.on("error", (err: Error) => {
      onEvent("imap-client-error", accountName, {
        hasMessage: err.message.length > 0,
        socket: true,
      });
    });
  };
  const connecting = client.connect();
  guardCurrentSocket();
  try {
    await connecting;
  } finally {
    guardCurrentSocket();
  }
}
