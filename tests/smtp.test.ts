// The SMTP client's STARTTLS path (port 587, iCloud's submission port):
// the connection is upgraded before AUTH, the server's certificate is
// verified, and a server that does not offer STARTTLS, refuses it or
// sends a reply in the clear behind its 220 gets no credentials. Also the
// client's framing (one command, one reply) and its codes-only refusals.
import assert from "node:assert/strict";
import { afterAll, beforeAll, test } from "vitest";
import { SmtpError, smtpSend } from "../src/smtp/index.ts";
import { type SyntheticSmtpServer, startSyntheticSmtpServer } from "./synthetic/smtp-server.ts";
import { selfSignedCertificate, type TestCertificate } from "./synthetic/tls-cert.ts";

const MESSAGE = {
  body: "From: owner@synthetic.test\r\nTo: friend@synthetic.test\r\nSubject: Invented\r\n\r\nAn invented line.",
  from: "owner@synthetic.test",
  recipients: ["friend@synthetic.test"],
};
const AUTH = { pass: "invented-pass", user: "owner@synthetic.test" };

let certificate: TestCertificate;
const servers: SyntheticSmtpServer[] = [];

beforeAll(() => {
  certificate = selfSignedCertificate();
});

afterAll(async () => {
  await Promise.all(servers.map((server) => server.close()));
});

async function server(): Promise<SyntheticSmtpServer> {
  const started = await startSyntheticSmtpServer(certificate);
  servers.push(started);
  return started;
}

// What the client tried to send, as its command audit sees it: a line
// written before the handshake ends counts though the server never reads it.
let sent: string[] = [];
const options = (port: number) => {
  sent = [];
  return {
    auth: AUTH,
    ca: certificate.cert,
    commandSink: (line: string) => {
      sent.push(line);
    },
    host: "127.0.0.1",
    port,
    security: "starttls" as const,
    timeoutMs: 5_000,
  };
};
const UPGRADE_ONLY = ["EHLO harness.local", "STARTTLS"];

test("STARTTLS upgrades the connection, then authenticates and sends", async () => {
  const smtp = await server();
  const result = await smtpSend(MESSAGE, options(smtp.port));
  assert.deepEqual(result, { kind: "accepted" });
  assert.equal(smtp.authInClear(), false);
  assert.deepEqual(smtp.commands.slice(0, 5), [
    "EHLO harness.local",
    "STARTTLS",
    "EHLO harness.local",
    "AUTH ***",
    "MAIL FROM:<owner@synthetic.test>",
  ]);
  assert.equal(smtp.acceptedData(), true);
});

test("implicit TLS verifies before the first command and masks AUTH", async () => {
  const smtp = await startSyntheticSmtpServer(certificate, "implicit");
  servers.push(smtp);
  const result = await smtpSend(MESSAGE, { ...options(smtp.port), security: "tls" });
  assert.deepEqual(result, { kind: "accepted" });
  assert.deepEqual(sent.slice(0, 2), ["EHLO harness.local", "AUTH ***"]);
  assert.equal(smtp.authInClear(), false);
  assert.equal(smtp.acceptedData(), true);
});

test("untrusted implicit TLS stops before the first command", async () => {
  const smtp = await startSyntheticSmtpServer(certificate, "implicit");
  servers.push(smtp);
  const { ca: _trusted, ...untrusted } = options(smtp.port);
  await assert.rejects(smtpSend(MESSAGE, { ...untrusted, security: "tls" }), {
    name: "SmtpError",
    message: "smtp error: connection failed",
  });
  assert.deepEqual(sent, []);
  assert.deepEqual(smtp.commands, []);
});

test("a server that does not offer STARTTLS gets nothing more", async () => {
  const smtp = await server();
  smtp.withoutStartTls();
  const result = await smtpSend(MESSAGE, options(smtp.port));
  assert.equal(result.kind, "rejected");
  assert.equal(result.kind === "rejected" ? result.stage : "", "STARTTLS");
  assert.deepEqual(smtp.commands, ["EHLO harness.local"]);
  assert.equal(smtp.authInClear(), false);
});

test("a keyword that only starts with STARTTLS is not the extension", async () => {
  const smtp = await server();
  smtp.advertiseInstead("STARTTLS-EXTRA");
  const result = await smtpSend(MESSAGE, options(smtp.port));
  assert.equal(result.kind === "rejected" ? result.stage : result.kind, "STARTTLS");
  assert.deepEqual(sent, ["EHLO harness.local"]);
});

test("a reply that mixes a refusal with 220 is no agreement to upgrade", async () => {
  const smtp = await server();
  smtp.answerStartTls("454-not yet\r\n220 ready\r\n");
  const result = await smtpSend(MESSAGE, options(smtp.port));
  assert.equal(result.kind === "rejected" ? result.stage : result.kind, "STARTTLS");
  assert.deepEqual(sent, UPGRADE_ONLY);
  assert.equal(smtp.authInClear(), false);
});

test("a 220 sent ahead of STARTTLS, with the EHLO reply, stops the conversation", async () => {
  const smtp = await server();
  smtp.trail("EHLO", "220 ready\r\n220 again\r\n");
  await assert.rejects(smtpSend(MESSAGE, options(smtp.port)), /reply before its command/);
  assert.deepEqual(sent, ["EHLO harness.local"]);
  assert.equal(smtp.authInClear(), false);
});

test("replies sent ahead of DATA stop the send before DATA", async () => {
  const smtp = await server();
  smtp.trail("RCPT", "354 go ahead\r\n250 OK: message accepted\r\n");
  await assert.rejects(smtpSend(MESSAGE, options(smtp.port)), /reply before its command/);
  assert.equal(sent.includes("DATA"), false);
  assert.equal(smtp.acceptedData(), false);
});

test("a 250 sent with the 354 stops the send before the body", async () => {
  const smtp = await server();
  smtp.trail("DATA", "250 OK: message accepted\r\n");
  await assert.rejects(smtpSend(MESSAGE, options(smtp.port)), /reply before its command/);
  assert.equal(sent.includes("DATA <message body>"), false);
  assert.equal(smtp.acceptedData(), false);
});

for (const [answer, expected] of [
  ["250 OK: message accepted\r\n", { kind: "accepted" }],
  ["250-queued\r\n451 4.3.0 try later\r\n", { kind: "uncertain", stage: "DATA-END" }],
  ["451 try later\r\n250 accepted\r\n", { kind: "uncertain", stage: "DATA-END" }],
  ["250 accepted\r\n451", { kind: "uncertain", stage: "DATA-END" }],
  ["250invalid\r\n", { kind: "uncertain", stage: "DATA-END" }],
  ["451invalid\r\n", { kind: "uncertain", stage: "DATA-END" }],
  ["250-queued\r\n250 ok\r\n", { kind: "accepted" }],
  ["221 bye\r\n", { kind: "uncertain", stage: "DATA-END" }],
  ["451 4.3.0 try later\r\n", { kind: "rejected", reply: "451 4.3.0", stage: "DATA-END" }],
  ["554 5.7.1 refused\r\n", { kind: "rejected", reply: "554 5.7.1", stage: "DATA-END" }],
] as const) {
  test(`the body answered ${JSON.stringify(answer)} is ${expected.kind}`, async () => {
    const smtp = await server();
    smtp.answerBody(answer);
    assert.deepEqual(await smtpSend(MESSAGE, options(smtp.port)), expected);
  });
}

test("an audit callback that throws at the body leaves the send unsent, not uncertain", async () => {
  const smtp = await server();
  const result = smtpSend(MESSAGE, {
    ...options(smtp.port),
    commandSink: (line: string) => {
      if (line === "DATA <message body>") throw new Error("audit down");
    },
  });
  await assert.rejects(result, /audit down/);
  assert.equal(smtp.acceptedData(), false);
});

for (const stage of ["AUTH", "MAIL"] as const) {
  test(`a ${stage} refusal returns its codes, never the text that echoes the token`, async () => {
    const smtp = await server();
    smtp.echoToken(stage);
    const result = await smtpSend(MESSAGE, options(smtp.port));
    assert.deepEqual(
      result,
      stage === "AUTH"
        ? { kind: "rejected", reply: "535 5.7.8", stage: "AUTH" }
        : { kind: "rejected", reply: "550 5.7.1", stage: "MAIL FROM" },
    );
    assert.equal(smtp.authInClear(), false);
  });
}

test("a refused STARTTLS sends no credentials", async () => {
  const smtp = await server();
  smtp.refuseStartTls();
  const result = await smtpSend(MESSAGE, options(smtp.port));
  assert.equal(result.kind === "rejected" ? result.stage : result.kind, "STARTTLS");
  assert.deepEqual(smtp.commands, ["EHLO harness.local", "STARTTLS"]);
  assert.equal(smtp.authInClear(), false);
});

for (const [kind, what] of [
  ["line", "a reply"],
  ["partial", "part of a reply"],
] as const) {
  test(`${what} sent in the clear behind the 220 ends the connection`, async () => {
    const smtp = await server();
    smtp.injectAfterStartTls(kind);
    await assert.rejects(smtpSend(MESSAGE, options(smtp.port)), (error: unknown) => {
      assert.ok(error instanceof SmtpError);
      assert.match(error.message, /data after STARTTLS/);
      return true;
    });
    assert.deepEqual(sent, UPGRADE_ONLY);
    assert.deepEqual(smtp.commands, UPGRADE_ONLY);
    assert.equal(smtp.authInClear(), false);
  });
}

test("plaintext in answer to the TLS hello fails the handshake before AUTH", async () => {
  const smtp = await server();
  smtp.injectAfterStartTls("after-handoff");
  await assert.rejects(smtpSend(MESSAGE, options(smtp.port)), SmtpError);
  assert.deepEqual(sent, UPGRADE_ONLY);
  assert.equal(smtp.authInClear(), false);
});

test("an untrusted certificate fails the upgrade before AUTH", async () => {
  const smtp = await server();
  const { ca: _trusted, ...untrusted } = options(smtp.port);
  await assert.rejects(smtpSend(MESSAGE, untrusted), SmtpError);
  // No second EHLO or AUTH is even attempted before the handshake ends.
  assert.deepEqual(sent, UPGRADE_ONLY);
  assert.deepEqual(smtp.commands, UPGRADE_ONLY);
  assert.equal(smtp.authInClear(), false);
});

test("a trusted certificate for another host fails the upgrade before AUTH", async () => {
  const elsewhere = selfSignedCertificate("127.0.0.2");
  const smtp = await startSyntheticSmtpServer(elsewhere);
  servers.push(smtp);
  await assert.rejects(smtpSend(MESSAGE, { ...options(smtp.port), ca: elsewhere.cert }), {
    name: "SmtpError",
    message: "smtp error: host does not match certificate",
  });
  assert.deepEqual(sent, UPGRADE_ONLY);
  assert.deepEqual(smtp.commands, UPGRADE_ONLY);
  assert.equal(smtp.authInClear(), false);
});

test("credentials never cross a plain connection", async () => {
  const smtp = await server();
  await assert.rejects(
    smtpSend(MESSAGE, { auth: AUTH, host: "127.0.0.1", port: smtp.port, security: "none" }),
    /AUTH needs TLS/,
  );
  assert.deepEqual(smtp.commands, []);
});
