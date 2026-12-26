import { afterEach, expect, test } from "vitest";
import {
  findJmapPurgeViolation,
  type JmapAccount,
  type JmapCall,
  jmapCallSink,
  openJmapPurge,
} from "../src/jmap/index.ts";
import { recordCall } from "../src/jmap/transport.ts";
import { type FakeServer, invented, startFakeJmap, TOKEN } from "./jmap/server.ts";

let server: FakeServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

function account(sessionUrl: string): JmapAccount {
  return { name: "work", sessionUrl, token: { reveal: () => TOKEN } };
}

const ACTION = "x-0123456789ab";

test("destroys one invented message and leaves the others as they were", async () => {
  server = await startFakeJmap({ emails: [invented("m1"), invented("m2")] });
  const before = JSON.parse(server.snapshot()) as { id: string }[];
  const { calls, sink } = jmapCallSink();
  const session = await openJmapPurge(account(server.sessionUrl), ACTION, { sink });
  try {
    expect(session.actionId()).toBe(ACTION);
    expect(await session.mailboxIds("m1")).toEqual(["inbox"]);
    expect(await session.destroy("m1")).toBe("destroyed");
    expect(await session.mailboxIds("m1")).toBeNull();
  } finally {
    await session.close();
  }
  expect(JSON.parse(server.snapshot())).toEqual(before.filter((email) => email.id !== "m1"));
  expect(server.log.filter(([name]) => name === "Email/set").map(([, args]) => args)).toEqual([
    { accountId: "acc", destroy: ["m1"] },
  ]);
  expect(findJmapPurgeViolation(calls)).toBeNull();
});

test("a message the server does not hold is gone", async () => {
  server = await startFakeJmap({ emails: [invented("m1")] });
  const before = server.snapshot();
  const { calls, sink } = jmapCallSink();
  const session = await openJmapPurge(account(server.sessionUrl), ACTION, { sink });
  try {
    expect(await session.destroy("constructor")).toBe("gone");
  } finally {
    await session.close();
  }
  expect(server.snapshot()).toBe(before);
  expect(findJmapPurgeViolation(calls)).toBeNull();
});

test("a session destroys once: a second destroy is refused before it is sent", async () => {
  server = await startFakeJmap({ emails: [invented("m1"), invented("m2")] });
  const session = await openJmapPurge(account(server.sessionUrl), ACTION, { sink: () => {} });
  try {
    expect(await session.destroy("m1")).toBe("destroyed");
    await expect(session.destroy("m2")).rejects.toThrow(/destroys one message/);
  } finally {
    await session.close();
  }
  expect(server.emails.has("m2")).toBe(true);
  expect(server.log.filter(([name]) => name === "Email/set")).toHaveLength(1);
});

test("an id outside the JMAP alphabet or an unminted action id is refused before any request", async () => {
  server = await startFakeJmap({ emails: [invented("m1")] });
  await expect(
    openJmapPurge(account(server.sessionUrl), "x-nothex", { sink: () => {} }),
  ).rejects.toThrow(/minted actionId/);
  const session = await openJmapPurge(account(server.sessionUrl), ACTION, { sink: () => {} });
  try {
    await expect(session.destroy("m1/../x")).rejects.toThrow(/not an email id/);
    await expect(session.mailboxIds("")).rejects.toThrow(/not an email id/);
    // A refused id spends nothing: the session can still destroy.
    expect(await session.destroy("m1")).toBe("destroyed");
  } finally {
    await session.close();
  }
  expect(server.log.map(([name]) => name)).toEqual(["Email/set"]);
});

test("any refusal but notFound rejects, as does an answer that names no outcome", async () => {
  for (const refuseSet of [{ type: "forbidden" }, "silent"] as const) {
    server = await startFakeJmap({ emails: [invented("m1")], refuseSet });
    const session = await openJmapPurge(account(server.sessionUrl), ACTION, { sink: () => {} });
    try {
      await expect(session.destroy("m1")).rejects.toThrow(/Email\/set was refused/);
    } finally {
      await session.close();
      expect(server.emails.has("m1")).toBe(true);
      await server.close();
      server = undefined;
    }
  }
});

const set = (args: Record<string, unknown>): JmapCall =>
  recordCall("Email/set", { accountId: "acc", ...args });

test("the purge law allows reads and one destroy of one message, and nothing else", () => {
  const read = recordCall("Email/get", { accountId: "acc", ids: ["m1"], properties: ["id"] });
  expect(findJmapPurgeViolation([read, set({ destroy: ["m1"] }), read])).toBeNull();
  expect(findJmapPurgeViolation([read])).toBeNull();

  const refused: readonly (readonly JmapCall[])[] = [
    // a second destroy, of the same message or another
    [set({ destroy: ["m1"] }), set({ destroy: ["m1"] })],
    [set({ destroy: ["m1"] }), set({ destroy: ["m2"] })],
    // two ids, or none
    [set({ destroy: ["m1", "m2"] })],
    [set({ destroy: [] })],
    // an update or a create, alone or beside the destroy
    [set({ update: { m1: { "keywords/$seen": true } } })],
    [set({ update: { m1: { "mailboxIds/a": null, "mailboxIds/b": true } } })],
    [set({ create: { d: {} } })],
    [set({ destroy: ["m1"], update: {} })],
    [set({ create: {}, destroy: ["m1"] })],
    // any other argument
    [set({ destroy: ["m1"], ifInState: "1" })],
    // a back-reference, an entry that is not an id, and one argument spelled like two
    [set({ destroy: ["#t"] })],
    [set({ destroy: ["m1", 42] })],
    [set({ destroy: [42] })],
    [recordCall("Email/set", { "accountId,destroy": [] })],
    // shapes the record keeps only in part
    [set({ destroy: null })],
    [set({ destroy: "m1" })],
    [recordCall("Email/set", { "#destroy": { path: "/ids" }, accountId: "acc" })],
    // anything else that changes mail
    [recordCall("Mailbox/set", { accountId: "acc", destroy: ["inbox"] })],
    [recordCall("Email/import", { accountId: "acc" })],
    [recordCall("EmailSubmission/set", { accountId: "acc" })],
    [{ kind: "upload" }],
  ];
  for (const calls of refused) {
    expect(findJmapPurgeViolation(calls), JSON.stringify(calls)).not.toBeNull();
  }
});
