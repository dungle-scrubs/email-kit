/**
 * Test-only synthetic SMTP server. Speaks the minimal
 * submission subset the client uses (220 greeting, EHLO/AUTH/MAIL/
 * RCPT/DATA/QUIT), captures every command line (AUTH masked), and
 * carries two failure knobs:
 *
 *   - rejectAt(stage): answer 550 at that stage instead of 250;
 *   - dropAfterData(): destroy the socket after receiving the message
 *     body WITHOUT the final "." response - the genuine uncertainty
 *     case (acceptance unknown);
 *   - delayGreeting(run): hold the next connection's 220 until `run`
 *     settles, as a slow server does.
 *
 * Given a certificate, it also speaks STARTTLS: it offers it in EHLO,
 * answers 220 and upgrades the connection. Knobs exercise the client's
 * refusals: `withoutStartTls()` stops offering it, `refuseStartTls()`
 * answers 454, and `injectAfterStartTls(kind)` sends plaintext a client
 * must never read as a reply: a whole line or part of one right behind
 * the 220, or a line in answer to the client's TLS hello.
 */

import type { Socket } from "node:net";
import { createServer, type Server } from "node:net";
import { createServer as createTlsServer, TLSSocket } from "node:tls";
import type { TestCertificate } from "./tls-cert.ts";

export interface SyntheticSmtpServer {
  readonly commands: readonly string[];
  /** Each message body the server took, dot-unstuffed and CRLF-joined, in order. */
  readonly bodies: readonly string[];
  /** True once the server answered 250 to the end-of-data "." */
  readonly acceptedData: () => boolean;
  readonly port: number;
  rejectAt(stage: "AUTH" | "DATA" | "MAIL FROM" | "RCPT TO"): void;
  dropAfterData(): void;
  /** Accept the message (250), then close the connection without waiting for QUIT. */
  closeAfterAccept(): void;
  /** Hold the next connection's 220 greeting until `run` settles. */
  delayGreeting(run: () => Promise<void>): void;
  /** True when an AUTH command arrived before the connection was upgraded. */
  readonly authInClear: () => boolean;
  withoutStartTls(): void;
  refuseStartTls(): void;
  injectAfterStartTls(kind: "after-handoff" | "line" | "partial"): void;
  /** Advertise this keyword in place of STARTTLS. */
  advertiseInstead(keyword: string): void;
  /** Answer STARTTLS with these raw lines and do not upgrade. */
  answerStartTls(raw: string): void;
  /** Answer the message body (the "." line) with these raw lines. */
  answerBody(raw: string): void;
  /** Append these raw lines to the next reply to this verb, in the same write. */
  trail(verb: "DATA" | "EHLO" | "RCPT", raw: string): void;
  /** Refuse this stage with a reply that echoes the client's AUTH token. */
  echoToken(stage: "AUTH" | "MAIL"): void;
  close(): Promise<void>;
}

export function startSyntheticSmtpServer(
  certificate?: TestCertificate,
  mode: "starttls" | "implicit" = "starttls",
): Promise<SyntheticSmtpServer> {
  const commands: string[] = [];
  const bodies: string[] = [];
  let body: string[] = [];
  let offerStartTls = certificate !== undefined;
  let refuseStartTls = false;
  let injectAfterStartTls: "after-handoff" | "line" | "partial" | null = null;
  let keyword = "STARTTLS";
  let startTlsAnswer: string | null = null;
  let bodyAnswer: string | null = null;
  const trailers = new Map<string, string>();
  let echoStage: "AUTH" | "MAIL" | null = null;
  let token = "";
  let authInClear = false;
  const secured = new WeakSet<Socket>();
  let rejectStage: string | null = null;
  let dropAfterData = false;
  let closeAfterAccept = false;
  let acceptedData = false;
  let dataMode = false;
  let greetingDelay: (() => Promise<void>) | null = null;

  function greet(conn: Socket): void {
    if (conn instanceof TLSSocket) secured.add(conn);
    conn.setEncoding("utf8");
    // Teardown races between client and server are not test failures.
    conn.on("error", () => {});
    const delay = greetingDelay;
    greetingDelay = null;
    listen(conn);
    void (delay === null ? Promise.resolve() : delay().catch(() => {})).then(() => {
      if (!conn.destroyed) conn.write("220 synthetic-smtp ready\r\n");
    });
  }
  const server: Server =
    mode === "implicit" && certificate
      ? createTlsServer({ cert: certificate.cert, key: certificate.key }, greet)
      : createServer(greet);

  function listen(conn: Socket): void {
    let buffer = "";
    conn.on("data", (chunk: string) => {
      buffer += chunk;
      let index = buffer.indexOf("\r\n");
      while (index !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (handleLine(conn, line) === "upgraded") return;
        index = buffer.indexOf("\r\n");
      }
    });
  }

  // Answers 220, then hands the connection to TLS; replies continue on it.
  function upgrade(conn: Socket): void {
    if (certificate === undefined) return;
    conn.removeAllListeners("data");
    if (injectAfterStartTls === "after-handoff") {
      // The client's TLS hello gets a plaintext reply, never a handshake.
      conn.write("220 go ahead\r\n");
      conn.once("data", () => conn.end("250 injected in the clear\r\n"));
      return;
    }
    conn.write(
      injectAfterStartTls === "line"
        ? "220 go ahead\r\n250 injected in the clear\r\n"
        : injectAfterStartTls === "partial"
          ? "220 go ahead\r\n250 injec"
          : "220 go ahead\r\n",
    );
    const tls = new TLSSocket(conn, {
      cert: certificate.cert,
      isServer: true,
      key: certificate.key,
    });
    tls.setEncoding("utf8");
    tls.on("error", () => {});
    secured.add(tls);
    listen(tls);
  }

  function handleLine(conn: Socket, line: string): "upgraded" | undefined {
    if (dataMode) {
      if (line !== ".") {
        body.push(line.startsWith(".") ? line.slice(1) : line);
        return;
      }
      if (line === ".") {
        dataMode = false;
        commands.push(".");
        bodies.push(body.join("\r\n"));
        body = [];
        if (dropAfterData) {
          // Accept the message for delivery, then die before the
          // response: acceptance is genuinely unknown to the client.
          conn.destroy();
          return;
        }
        acceptedData = true;
        if (bodyAnswer !== null) {
          conn.write(bodyAnswer);
          return;
        }
        if (closeAfterAccept) {
          conn.end("250 OK: message accepted\r\n");
          return;
        }
        conn.write("250 OK: message accepted\r\n");
      }
      return;
    }
    commands.push(line.startsWith("AUTH") ? "AUTH ***" : line);
    const verb = line.split(/\s+/)[0]?.toUpperCase() ?? "";
    const say = (text: string): void => {
      conn.write(text + (trailers.get(verb) ?? ""));
      trailers.delete(verb);
    };
    if (verb === "EHLO") {
      say(
        offerStartTls && !secured.has(conn)
          ? `250-synthetic-smtp\r\n250-${keyword}\r\n250 AUTH PLAIN\r\n`
          : "250-synthetic-smtp\r\n250 AUTH PLAIN\r\n",
      );
      return;
    }
    if (verb === "STARTTLS") {
      if (refuseStartTls || !offerStartTls || secured.has(conn)) {
        say("454 TLS not available\r\n");
        return;
      }
      if (startTlsAnswer !== null) {
        say(startTlsAnswer);
        return;
      }
      upgrade(conn);
      return "upgraded";
    }
    if (verb === "AUTH") {
      if (!secured.has(conn)) authInClear = true;
      token = line.split(/\s+/)[2] ?? "";
      if (echoStage === "AUTH") {
        say(`535 5.7.8 ${token} rejected\r\n`);
        return;
      }
      say(rejectStage === "AUTH" ? "535 auth failed\r\n" : "235 ok\r\n");
      return;
    }
    if (verb === "MAIL") {
      if (echoStage === "MAIL") {
        say(`550 5.7.1 ${token} not allowed\r\n`);
        return;
      }
      say(rejectStage === "MAIL FROM" ? "550 no\r\n" : "250 ok\r\n");
      return;
    }
    if (verb === "RCPT") {
      say(rejectStage === "RCPT TO" ? "550 no such user\r\n" : "250 ok\r\n");
      return;
    }
    if (verb === "DATA") {
      if (rejectStage === "DATA") {
        say("554 no\r\n");
        return;
      }
      dataMode = true;
      say("354 go ahead\r\n");
      return;
    }
    if (verb === "QUIT") {
      say("221 bye\r\n");
      conn.end();
      return;
    }
    say("250 ok\r\n");
  }

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      resolve({
        acceptedData: () => acceptedData,
        authInClear: () => authInClear,
        advertiseInstead: (instead) => {
          keyword = instead;
        },
        answerBody: (raw) => {
          bodyAnswer = raw;
        },
        answerStartTls: (raw) => {
          startTlsAnswer = raw;
        },
        echoToken: (stage) => {
          echoStage = stage;
        },
        trail: (verb, raw) => {
          trailers.set(verb, raw);
        },
        injectAfterStartTls: (kind) => {
          injectAfterStartTls = kind;
        },
        refuseStartTls: () => {
          refuseStartTls = true;
        },
        withoutStartTls: () => {
          offerStartTls = false;
        },
        close: async () => {
          await new Promise<void>((done) => server.close(() => done()));
        },
        bodies,
        commands,
        delayGreeting: (run) => {
          greetingDelay = run;
        },
        closeAfterAccept: () => {
          closeAfterAccept = true;
        },
        dropAfterData: () => {
          dropAfterData = true;
        },
        port,
        rejectAt: (stage) => {
          rejectStage = stage;
        },
      });
    });
  });
}
