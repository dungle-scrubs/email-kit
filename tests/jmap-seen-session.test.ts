import { afterEach, expect, test } from "vitest";
import {
  findJmapSeenViolation,
  type JmapAccount,
  type JmapCall,
  jmapCallSink,
  openJmapSeen,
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

test("marks one invented message read and changes nothing else", async () => {
  server = await startFakeJmap({
    emails: [invented("m1", { keywords: { $flagged: true } }), invented("m2", { keywords: {} })],
  });
  const before = JSON.parse(server.snapshot()) as { id: string; keywords: object }[];
  const { calls, sink } = jmapCallSink();
  const session = await openJmapSeen(account(server.sessionUrl), { sink });
  try {
    expect(await session.addSeen("m1")).toBe("set");
    expect([...((await session.keywords("m1")) ?? [])].sort()).toEqual(["$flagged", "$seen"]);
    // Twice is the same as once.
    expect(await session.addSeen("m1")).toBe("set");
  } finally {
    await session.close();
  }
  const after = JSON.parse(server.snapshot()) as { id: string; keywords: object }[];
  expect(after).toEqual(
    before.map((email) =>
      email.id === "m1" ? { ...email, keywords: { ...email.keywords, $seen: true } } : email,
    ),
  );
  expect(server.log.map(([name]) => name)).toEqual(["Email/set", "Email/get", "Email/set"]);
  expect(findJmapSeenViolation(calls)).toBeNull();
});

test("a message the server does not hold is gone", async () => {
  server = await startFakeJmap({ emails: [invented("m1")] });
  const { calls, sink } = jmapCallSink();
  const session = await openJmapSeen(account(server.sessionUrl), { sink });
  try {
    expect(await session.addSeen("m9")).toBe("gone");
    expect(await session.keywords("m9")).toBeNull();
  } finally {
    await session.close();
  }
  expect(findJmapSeenViolation(calls)).toBeNull();
});

test("an id outside the JMAP alphabet is refused before any method call", async () => {
  server = await startFakeJmap({ emails: [invented("m1")] });
  const session = await openJmapSeen(account(server.sessionUrl), { sink: () => {} });
  try {
    await expect(session.addSeen("m1/../x")).rejects.toThrow(/not an email id/);
    await expect(session.keywords("")).rejects.toThrow(/not an email id/);
  } finally {
    await session.close();
  }
  expect(server.log).toEqual([]);
});

test("an id spelled like an object member is gone when the server does not hold it", async () => {
  server = await startFakeJmap({ emails: [invented("toString")] });
  const session = await openJmapSeen(account(server.sessionUrl), { sink: () => {} });
  try {
    expect(await session.addSeen("constructor")).toBe("gone");
    expect(await session.addSeen("__proto__")).toBe("gone");
    expect(await session.addSeen("toString")).toBe("set");
    expect(await session.keywords("constructor")).toBeNull();
  } finally {
    await session.close();
  }
});

test("any refusal but notFound rejects, as does an answer that names no outcome", async () => {
  for (const refuseSet of [{ type: "forbidden" }, "silent"] as const) {
    server = await startFakeJmap({ emails: [invented("m1")], refuseSet });
    const session = await openJmapSeen(account(server.sessionUrl), { sink: () => {} });
    try {
      await expect(session.addSeen("m1")).rejects.toThrow(/Email\/set was refused/);
    } finally {
      await session.close();
      await server.close();
      server = undefined;
    }
  }
});

const seen = (id: string): JmapCall =>
  recordCall("Email/set", { accountId: "acc", update: { [id]: { "keywords/$seen": true } } });

test("the seen law allows reads and one message's $seen, and nothing else", () => {
  const read = recordCall("Email/get", { accountId: "acc", ids: ["m1"], properties: ["keywords"] });
  expect(
    findJmapSeenViolation([read, seen("m1"), read, seen("m1"), { kind: "download" }]),
  ).toBeNull();

  const refused: readonly (readonly JmapCall[])[] = [
    // an id that is a back-reference, and one argument spelled like two
    [recordCall("Email/set", { accountId: "acc", update: { "#t": { "keywords/$seen": true } } })],
    [recordCall("Email/set", { "accountId,update": {} })],
    // another patch key, alone or beside $seen
    [recordCall("Email/set", { accountId: "acc", update: { m1: { "keywords/$flagged": true } } })],
    [
      recordCall("Email/set", {
        accountId: "acc",
        update: { m1: { "keywords/$seen": true, "mailboxIds/inbox": null } },
      }),
    ],
    // $seen removed
    [recordCall("Email/set", { accountId: "acc", update: { m1: { "keywords/$seen": null } } })],
    // a whole keywords object
    [recordCall("Email/set", { accountId: "acc", update: { m1: { keywords: { $seen: true } } } })],
    // a second id, in the same call or a later one
    [
      recordCall("Email/set", {
        accountId: "acc",
        update: { m1: { "keywords/$seen": true }, m2: { "keywords/$seen": true } },
      }),
    ],
    // a second id with an empty patch: the record still names it
    [
      recordCall("Email/set", {
        accountId: "acc",
        update: { m1: { "keywords/$seen": true }, m2: {} },
      }),
    ],
    [seen("m1"), seen("m2")],
    // a create or a destroy, alone or beside the update
    [recordCall("Email/set", { accountId: "acc", create: { d: {} } })],
    [recordCall("Email/set", { accountId: "acc", destroy: ["m1"] })],
    [
      recordCall("Email/set", {
        accountId: "acc",
        destroy: ["m1"],
        update: { m1: { "keywords/$seen": true } },
      }),
    ],
    // an update that names nothing
    [recordCall("Email/set", { accountId: "acc", update: {} })],
    // any other argument
    [
      recordCall("Email/set", {
        accountId: "acc",
        ifInState: "1",
        update: { m1: { "keywords/$seen": true } },
      }),
    ],
    // shapes the record keeps only in part
    [recordCall("Email/set", { accountId: "acc", update: null })],
    [recordCall("Email/set", { accountId: "acc", update: "m1" })],
    [recordCall("Email/set", { accountId: "acc", update: ["m1"] })],
    [recordCall("Email/set", { accountId: "acc", update: { m1: null } })],
    [recordCall("Email/set", { accountId: "acc", update: { m1: "keywords/$seen" } })],
    [recordCall("Email/set", { accountId: "acc", update: { m1: { "keywords/$seen": "true" } } })],
    [recordCall("Email/set", { "#update": { path: "/ids" }, accountId: "acc" })],
    // anything else that changes mail
    [recordCall("Mailbox/set", { accountId: "acc", update: { inbox: { name: "x" } } })],
    [recordCall("Email/import", { accountId: "acc" })],
    [recordCall("EmailSubmission/set", { accountId: "acc" })],
    [{ kind: "upload" }],
  ];
  for (const calls of refused) {
    expect(findJmapSeenViolation(calls), JSON.stringify(calls)).not.toBeNull();
  }
});
