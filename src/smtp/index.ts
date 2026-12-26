/**
 * The minimal submission client. No dependency: SMTP over
 * node:net (tests, plain) or node:tls: implicit TLS (port 465) or
 * STARTTLS (port 587, iCloud's submission port). The command surface is
 * exactly what a send needs: EHLO, STARTTLS and EHLO again when asked
 * for, optional AUTH PLAIN, MAIL FROM, RCPT TO per recipient, DATA, ".",
 * QUIT.
 *
 * STARTTLS: the server must offer it, or nothing more is sent; anything
 * the server sends after its 220 and before the handshake ends the
 * connection (a reply injected in the clear would otherwise be read as
 * if it came over TLS); the upgraded connection verifies the server's
 * certificate as implicit TLS does. AUTH is never sent over a plain
 * connection.
 *
 * One command, one reply: a reply that arrives before its command ends
 * the conversation, so it is never read as that command's answer.
 *
 * Error taxonomy a caller depends on:
 *   - `rejected`: the server answered a definitive NO (4xx/5xx). The
 *     send failed; never retried. `reply` holds only the codes of the
 *     server's final line for the refused stage, as in "550 5.7.1": its
 *     text may echo the AUTH token, so it never leaves the client.
 *   - `uncertain`: the body went out and no valid answer came back - the
 *     connection died or timed out, or the reply was neither a 250 nor
 *     a 4xx/5xx refusal with one code - so acceptance is genuinely
 *     unknown. Only a person may decide to send it again.
 *   - thrown transport errors BEFORE DATA: nothing was sent.
 *
 * AUTH material is never logged; the command audit sees "AUTH ***".
 */

import { connect as connectNet, isIP, type Socket } from "node:net";
import { connect as connectTls, TLSSocket } from "node:tls";

/**
 * `tls` is implicit TLS (465), `starttls` upgrades a plain connection
 * (587), `none` is a plain socket for the synthetic test server.
 */
export type SmtpSecurity = "none" | "starttls" | "tls";

export interface SmtpOptions {
  readonly host: string;
  readonly port: number;
  /** Absent means `none`, as the synthetic test server speaks. */
  readonly security?: SmtpSecurity;
  /** Certificates to trust in place of the system's: the synthetic server's, in tests. */
  readonly ca?: string;
  readonly timeoutMs?: number;
  /** Never logged. */
  readonly auth?: { readonly pass: string; readonly user: string };
  readonly commandSink?: ((line: string) => void) | undefined;
  /**
   * Asked after the last RCPT and before DATA, when nothing of the
   * message has been written: a reason refuses the send there (`QUIT`,
   * and `rejected` with the reason as its stage), null lets it go on.
   */
  readonly beforeData?: (() => Promise<string | null>) | undefined;
}

export type SmtpResult =
  | { readonly kind: "accepted" }
  | { readonly kind: "rejected"; readonly reply: string; readonly stage: string }
  | { readonly kind: "uncertain"; readonly stage: string };

/**
 * Only the final line's codes, as in "535 5.7.8". A server's text may
 * echo what the client sent, the AUTH token included, so it never leaves
 * the client.
 */
function replyCodes(reply: readonly string[]): string {
  const codes = /^\d{3}(?:[ -]\d\.\d{1,3}\.\d{1,3}(?=\s|$))?/.exec(reply.at(-1) ?? "");
  return codes?.[0] ?? "";
}

/** The reply's code when every line carries the same one (RFC 5321 4.2.1), else null. */
function replyCode(reply: readonly string[]): number | null {
  if (reply.some((line) => !/^\d{3}(?:[ -][^\r\n]*)?$/.test(line))) return null;
  const codes = new Set(reply.map((l) => l.slice(0, 3)));
  const [code] = codes;
  return codes.size === 1 && code !== undefined && /^\d{3}$/.test(code) ? Number(code) : null;
}

export class SmtpError extends Error {
  readonly code = "SMTP_ERROR";

  constructor(reason: string) {
    super(`smtp error: ${reason}`);
    this.name = "SmtpError";
  }
}

/** A connection has at most one outstanding command, including the initial greeting. */
function replyReader(socket: Socket, timeoutMs: number) {
  let buffer = "";
  let pending: ((lines: string[]) => void) | undefined;
  let lines: string[] = [];
  const onData = (chunk: Buffer): void => {
    buffer += chunk.toString("utf8");
    while (pending) {
      const end = buffer.indexOf("\r\n");
      if (end === -1) return;
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      lines.push(line);
      if (/^\d{3}-/.test(line)) continue;
      pending(lines);
      pending = undefined;
      lines = [];
    }
  };
  let failed = false;
  let fail!: (error: SmtpError) => void;
  const closed = new Promise<never>((_, reject) => {
    fail = (error) => {
      failed = true;
      reject(error);
    };
  });
  // The peer can close while the caller checks whether DATA is still allowed.
  closed.catch(() => {});
  const onClose = () => fail(new SmtpError("connection closed"));
  const onError = (err: NodeJS.ErrnoException) =>
    fail(
      new SmtpError(
        err.code === "ERR_TLS_CERT_ALTNAME_INVALID"
          ? "host does not match certificate"
          : "connection failed",
      ),
    );
  const onTimeout = () => {
    fail(new SmtpError("timeout"));
    socket.destroy();
  };
  socket.setTimeout(timeoutMs);
  socket.on("close", onClose);
  socket.on("error", onError);
  socket.on("timeout", onTimeout);
  socket.on("data", onData);
  return {
    closed,
    quiet: () => buffer === "" && pending === undefined && socket.readableLength === 0,
    expectReply(): Promise<string[]> {
      if (failed || socket.destroyed) throw new SmtpError("connection closed");
      const reply = new Promise<string[]>((resolve) => {
        pending = resolve;
      });
      return Promise.race([reply, closed]);
    },
    detach(): void {
      socket.off("data", onData);
      socket.off("close", onClose);
      socket.off("error", onError);
      socket.off("timeout", onTimeout);
      socket.setTimeout(0);
      socket.on("error", () => {});
    },
  };
}

/** Both implicit TLS and STARTTLS must finish verification before commands. */
async function verified(socket: TLSSocket, closed: Promise<never>): Promise<void> {
  await Promise.race([
    new Promise<void>((resolve) => socket.once("secureConnect", resolve)),
    closed,
  ]);
  if (!socket.authorized) throw new SmtpError("TLS verification failed");
}

export async function smtpSend(
  message: { body: string; from: string; recipients: readonly string[] },
  options: SmtpOptions,
): Promise<SmtpResult> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const sink = options.commandSink;
  const security = options.security ?? "none";
  if (options.auth !== undefined && security !== "tls" && security !== "starttls") {
    // Credentials never cross a plain connection.
    throw new SmtpError("AUTH needs TLS");
  }
  const tlsOptions = {
    ...(options.ca === undefined ? {} : { ca: options.ca }),
    rejectUnauthorized: true,
    // SNI names a host, never an address.
    ...(isIP(options.host) === 0 ? { servername: options.host } : {}),
  };
  let socket: Socket;
  try {
    socket =
      security === "tls"
        ? connectTls({ ...tlsOptions, host: options.host, port: options.port })
        : connectNet({ host: options.host, port: options.port });
  } catch {
    throw new SmtpError("connection failed");
  }
  let reader = replyReader(socket, timeoutMs);
  let sentData = false;

  function exchange(line: string, body = false): Promise<string[]> {
    if (!reader.quiet()) throw new SmtpError("reply before its command");
    sink?.(body ? "DATA <message body>" : line.startsWith("AUTH") ? "AUTH ***" : line);
    const reply = reader.expectReply();
    if (body) sentData = true;
    try {
      socket.write(`${line}\r\n`);
    } catch {
      reply.catch(() => {});
      throw new SmtpError("write failed");
    }
    return reply;
  }

  try {
    const greeting = reader.expectReply();
    if (socket instanceof TLSSocket) {
      await Promise.all([verified(socket, reader.closed), greeting]);
    }
    if (replyCode(await greeting) !== 220) throw new SmtpError("invalid greeting");
    let ehlo = await exchange("EHLO harness.local");
    if (replyCode(ehlo) !== 250) {
      return { kind: "rejected", reply: replyCodes(ehlo), stage: "EHLO" };
    }
    if (security === "starttls") {
      // The extension itself, not a keyword that starts with its name.
      if (!ehlo.some((l) => /^250[ -]STARTTLS\s*$/i.test(l))) {
        return { kind: "rejected", reply: replyCodes(ehlo), stage: "STARTTLS" };
      }
      const ready = await exchange("STARTTLS");
      // A whole 220 reply: every line 220.
      if (replyCode(ready) !== 220) {
        return { kind: "rejected", reply: replyCodes(ready), stage: "STARTTLS" };
      }
      // Nothing read in the clear after the 220 may count as a reply.
      if (!reader.quiet()) throw new SmtpError("data after STARTTLS");
      reader.detach();
      let upgraded: TLSSocket;
      try {
        upgraded = connectTls({ ...tlsOptions, host: options.host, socket });
      } catch {
        throw new SmtpError("TLS upgrade failed");
      }
      socket = upgraded;
      reader = replyReader(socket, timeoutMs);
      await verified(upgraded, reader.closed);
      ehlo = await exchange("EHLO harness.local");
      if (replyCode(ehlo) !== 250) {
        return { kind: "rejected", reply: replyCodes(ehlo), stage: "EHLO" };
      }
    }
    if (options.auth !== undefined) {
      const token = Buffer.from(
        `\u0000${options.auth.user}\u0000${options.auth.pass}`,
        "utf8",
      ).toString("base64");
      const auth = await exchange(`AUTH PLAIN ${token}`);
      if (replyCode(auth) !== 235) {
        return { kind: "rejected", reply: replyCodes(auth), stage: "AUTH" };
      }
    }
    const mail = await exchange(`MAIL FROM:<${message.from}>`);
    if (replyCode(mail) !== 250) {
      return { kind: "rejected", reply: replyCodes(mail), stage: "MAIL FROM" };
    }
    for (const recipient of message.recipients) {
      const rcpt = await exchange(`RCPT TO:<${recipient}>`);
      const code = replyCode(rcpt);
      if (code === null || Math.floor(code / 10) !== 25) {
        return { kind: "rejected", reply: replyCodes(rcpt), stage: "RCPT TO" };
      }
    }
    const refused = options.beforeData === undefined ? null : await options.beforeData();
    if (refused !== null) {
      // Nothing of the message was written: the conversation ends here.
      try {
        await exchange("QUIT");
      } catch {
        // Nothing to learn from a lost goodbye.
      }
      return { kind: "rejected", reply: "", stage: refused };
    }
    const data = await exchange("DATA");
    if (replyCode(data) !== 354) {
      return { kind: "rejected", reply: replyCodes(data), stage: "DATA" };
    }
    // Dot-stuff the body per RFC 5321 section 4.5.2.
    const stuffed = message.body.replace(/\r\n\./g, "\r\n..").replace(/^\./, "..");
    const final = await exchange(`${stuffed}\r\n.`, true);
    sentData = false;
    // Extra bytes already received can contradict a refusal. Do not
    // reopen the draft when the peer gave more than one answer.
    const verdict = reader.quiet() ? replyCode(final) : null;
    if (verdict !== 250) {
      // Only a definitive refusal is a refusal; anything else after the
      // body leaves delivery unknown.
      return verdict !== null && verdict >= 400 && verdict < 600
        ? { kind: "rejected", reply: replyCodes(final), stage: "DATA-END" }
        : { kind: "uncertain", stage: "DATA-END" };
    }
    // The server took the message: whatever becomes of QUIT, even a
    // connection closed before its reply, the send was accepted.
    try {
      await exchange("QUIT");
      socket.end();
    } catch {
      // Nothing to learn from a lost goodbye.
    }
    return { kind: "accepted" };
  } catch (err) {
    // After DATA was accepted for transmission, an unobserved final
    // response is genuine uncertainty: the message may or may
    // not have been delivered. Before DATA, the socket died with
    // nothing sent - surface as transport error.
    if (sentData) {
      return { kind: "uncertain", stage: "DATA-END" };
    }
    throw err instanceof Error ? err : new SmtpError("unknown transport failure");
  } finally {
    reader.detach();
    socket.destroy();
  }
}
