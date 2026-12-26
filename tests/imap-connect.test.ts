import assert from "node:assert/strict";
import net from "node:net";
import { ImapFlow } from "imapflow";
import { onTestFinished, test } from "vitest";
import { connectGuarded } from "../src/imap/connect.ts";

/**
 * A minimal plaintext IMAP server: greets (unless told not to), accepts
 * login, says OK to the rest. Commands are buffered through CRLF so a
 * fragmented command line is answered once, whole.
 */
function fakeImapServer(options: { greet: boolean }): Promise<{
  port: number;
  close: () => void;
}> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    if (options.greet) socket.write("* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN] ready\r\n");
    let buffered = "";
    socket.on("data", (data) => {
      buffered += data.toString();
      let end = buffered.indexOf("\r\n");
      while (end !== -1) {
        const line = buffered.slice(0, end);
        buffered = buffered.slice(end + 2);
        end = buffered.indexOf("\r\n");
        const [tag, command = ""] = line.split(" ");
        if (/CAPABILITY/i.test(command)) {
          socket.write(`* CAPABILITY IMAP4rev1\r\n${tag} OK done\r\n`);
        } else if (/LOGOUT/i.test(command)) {
          socket.end(`* BYE\r\n${tag} OK bye\r\n`);
        } else {
          socket.write(`${tag} OK\r\n`);
        }
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as net.AddressInfo;
      resolve({
        close: () => {
          for (const socket of sockets) socket.destroy();
          server.close();
        },
        port: address.port,
      });
    });
  });
}

const reset = (): Error => Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

/** A client for the fake server, closed after the test whatever happens. */
function clientFor(port: number): ImapFlow {
  const client = new ImapFlow({
    auth: { pass: "p", user: "u" },
    host: "127.0.0.1",
    logger: false,
    port,
    secure: false,
  });
  client.on("error", () => {});
  onTestFinished(() => client.close());
  return client;
}

/** Collects uncaught exceptions for the test's duration. */
function watchUncaught(): unknown[] {
  const uncaught: unknown[] = [];
  const onUncaught = (err: unknown): void => {
    uncaught.push(err);
  };
  // The explicit listener makes the assertion say what happened.
  process.on("uncaughtException", onUncaught);
  onTestFinished(() => {
    process.off("uncaughtException", onUncaught);
  });
  return uncaught;
}

test("connectGuarded: a second socket error after the first is logged, not thrown", async () => {
  const server = await fakeImapServer({ greet: true });
  onTestFinished(() => server.close());
  const client = clientFor(server.port);
  const uncaught = watchUncaught();

  await connectGuarded(client, "fastmail", () => {});
  const socket = (client as unknown as { socket: net.Socket }).socket;
  // imapflow handles the first error with `once` and closes; without the
  // guard the second error has no listener.
  socket.emit("error", reset());
  await tick();
  socket.emit("error", reset());
  await tick();
  assert.deepEqual(uncaught, []);
});

test("connectGuarded: errors before the greeting reject connect, and a second is not thrown", async () => {
  const server = await fakeImapServer({ greet: false });
  onTestFinished(() => server.close());
  const client = clientFor(server.port);
  const uncaught = watchUncaught();

  const connecting = connectGuarded(client, "fastmail", () => {});
  // The socket exists synchronously once connect() starts.
  const socket = (client as unknown as { socket: net.Socket }).socket;
  assert.ok(socket, "imapflow creates the socket synchronously inside connect()");
  await tick();
  socket.emit("error", reset());
  await assert.rejects(connecting);
  socket.emit("error", reset());
  await tick();
  assert.deepEqual(uncaught, []);
});
