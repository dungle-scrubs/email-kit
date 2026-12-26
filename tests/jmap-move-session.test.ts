import { afterEach, expect, test } from "vitest";
import {
  findJmapMutatingViolation,
  type JmapAccount,
  type JmapCall,
  jmapCallSink,
  openJmapMutating,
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

type Held = { id: string; mailboxIds: object }[];

test("moves one invented message, puts it back, and changes nothing else", async () => {
  server = await startFakeJmap({
    emails: [invented("m1", { keywords: { $flagged: true } }), invented("m2")],
  });
  const before = JSON.parse(server.snapshot()) as Held;
  const { calls, sink } = jmapCallSink();
  const session = await openJmapMutating(account(server.sessionUrl), { sink });
  try {
    expect(await session.resolveTarget("archive")).toBe("archive");
    expect(await session.resolveTarget("trash")).toBe("trash");
    expect(await session.resolveTarget("spam")).toBe("junk");
    expect(await session.move("m1", "inbox", "archive")).toEqual({ moved: true });
    expect(await session.mailboxIds("m1")).toEqual(["archive"]);
    expect(JSON.parse(server.snapshot())).toEqual(
      before.map((email) =>
        email.id === "m1" ? { ...email, mailboxIds: { archive: true } } : email,
      ),
    );
    expect(await session.putBackToInbox("m1", "archive")).toEqual({ already: false, moved: true });
  } finally {
    await session.close();
  }
  expect(JSON.parse(server.snapshot())).toEqual(before);
  expect(server.log.filter(([name]) => name === "Email/set").map(([, args]) => args)).toEqual([
    { accountId: "acc", update: { m1: { "mailboxIds/archive": true, "mailboxIds/inbox": null } } },
    { accountId: "acc", update: { m1: { "mailboxIds/archive": null, "mailboxIds/inbox": true } } },
  ]);
  expect(findJmapMutatingViolation(calls)).toBeNull();
});

test("a move asked again after it landed is moved, and sends nothing", async () => {
  server = await startFakeJmap({ emails: [invented("m1", { mailboxIds: { archive: true } })] });
  const { calls, sink } = jmapCallSink();
  const session = await openJmapMutating(account(server.sessionUrl), { sink });
  try {
    expect(await session.move("m1", "inbox", "archive")).toEqual({ moved: true });
    expect(await session.putBackToInbox("m1", "archive")).toEqual({ already: false, moved: true });
    expect(await session.putBackToInbox("m1", "archive")).toEqual({ already: true, moved: true });
  } finally {
    await session.close();
  }
  expect(server.log.filter(([name]) => name === "Email/set")).toHaveLength(1);
  expect(findJmapMutatingViolation(calls)).toBeNull();
});

test("put back takes a message out of its source when the Inbox already holds it", async () => {
  server = await startFakeJmap({
    emails: [invented("m1", { mailboxIds: { archive: true, inbox: true } })],
  });
  const { calls, sink } = jmapCallSink();
  const session = await openJmapMutating(account(server.sessionUrl), { sink });
  try {
    expect(await session.putBackToInbox("m1", "archive")).toEqual({ already: false, moved: true });
    expect(await session.mailboxIds("m1")).toEqual(["inbox"]);
    expect(await session.putBackToInbox("m1", "archive")).toEqual({ already: true, moved: true });
  } finally {
    await session.close();
  }
  expect(server.log.filter(([name]) => name === "Email/set")).toHaveLength(1);
  expect(findJmapMutatingViolation(calls)).toBeNull();
});

test("a message that is gone or lies elsewhere is refused, and nothing is sent", async () => {
  server = await startFakeJmap({ emails: [invented("m1", { mailboxIds: { trash: true } })] });
  const before = server.snapshot();
  const session = await openJmapMutating(account(server.sessionUrl), { sink: () => {} });
  try {
    expect(await session.move("m9", "inbox", "archive")).toEqual({ moved: false, refused: "gone" });
    expect(await session.move("m1", "inbox", "archive")).toEqual({
      moved: false,
      refused: "not-in-source",
    });
    expect(await session.putBackToInbox("m9", "archive")).toEqual({
      moved: false,
      refused: "gone",
    });
    expect(await session.putBackToInbox("m1", "archive")).toEqual({
      moved: false,
      refused: "not-in-source",
    });
    expect(await session.mailboxIds("m9")).toBeNull();
  } finally {
    await session.close();
  }
  expect(server.snapshot()).toBe(before);
  expect(server.log.some(([name]) => name === "Email/set")).toBe(false);
});

test("an account without the role has no target, and put back says so", async () => {
  server = await startFakeJmap({
    emails: [invented("m1", { mailboxIds: { box: true } })],
    mailboxes: [{ id: "box", name: "Box", role: null }],
  });
  const session = await openJmapMutating(account(server.sessionUrl), { sink: () => {} });
  try {
    expect(await session.resolveTarget("archive")).toBeNull();
    expect(await session.putBackToInbox("m1", "box")).toEqual({
      moved: false,
      refused: "no-inbox",
    });
  } finally {
    await session.close();
  }
  expect(server.log.some(([name]) => name === "Email/set")).toBe(false);
});

test("an id outside the JMAP alphabet, or one mailbox twice, is refused before any method call", async () => {
  server = await startFakeJmap({ emails: [invented("m1")] });
  const session = await openJmapMutating(account(server.sessionUrl), { sink: () => {} });
  try {
    await expect(session.move("m1/../x", "inbox", "archive")).rejects.toThrow(/not an email id/);
    await expect(session.move("m1", "in box", "archive")).rejects.toThrow(/not a mailbox id/);
    await expect(session.move("m1", "inbox", "")).rejects.toThrow(/not a mailbox id/);
    await expect(session.move("m1", "inbox", "inbox")).rejects.toThrow(/two mailboxes/);
    await expect(session.putBackToInbox("", "archive")).rejects.toThrow(/not an email id/);
    await expect(session.mailboxIds("a b")).rejects.toThrow(/not an email id/);
  } finally {
    await session.close();
  }
  expect(server.log).toEqual([]);
});

test("an id spelled like an object member is gone when the server does not hold it", async () => {
  server = await startFakeJmap({ emails: [invented("toString")] });
  const session = await openJmapMutating(account(server.sessionUrl), { sink: () => {} });
  try {
    expect(await session.move("constructor", "inbox", "archive")).toEqual({
      moved: false,
      refused: "gone",
    });
    expect(await session.move("toString", "inbox", "archive")).toEqual({ moved: true });
  } finally {
    await session.close();
  }
});

test("any refusal but notFound rejects, as does an answer that names no outcome", async () => {
  for (const refuseSet of [{ type: "forbidden" }, "silent"] as const) {
    server = await startFakeJmap({ emails: [invented("m1")], refuseSet });
    const session = await openJmapMutating(account(server.sessionUrl), { sink: () => {} });
    try {
      await expect(session.move("m1", "inbox", "archive")).rejects.toThrow(
        /Email\/set was refused/,
      );
    } finally {
      await session.close();
      await server.close();
      server = undefined;
    }
  }
});

const move = (id: string, from: string, to: string): JmapCall =>
  recordCall("Email/set", {
    accountId: "acc",
    update: { [id]: { [`mailboxIds/${from}`]: null, [`mailboxIds/${to}`]: true } },
  });
const set = (args: Record<string, unknown>): JmapCall =>
  recordCall("Email/set", { accountId: "acc", ...args });

test("the move law allows reads and one-message moves, and nothing else", () => {
  const read = recordCall("Email/get", { accountId: "acc", ids: ["m1"], properties: ["id"] });
  const boxes = recordCall("Mailbox/get", { accountId: "acc", ids: null });
  expect(
    findJmapMutatingViolation([
      boxes,
      read,
      move("m1", "inbox", "archive"),
      move("m2", "inbox", "trash"),
      move("m1", "archive", "inbox"),
      // The patch keys in the other order.
      set({ update: { m1: { "mailboxIds/archive": true, "mailboxIds/inbox": null } } }),
    ]),
  ).toBeNull();

  const refused: readonly (readonly JmapCall[])[] = [
    // a keyword, alone, beside a move or in place of one half
    [set({ update: { m1: { "keywords/$seen": true } } })],
    [
      set({
        update: {
          m1: { "keywords/$seen": true, "mailboxIds/archive": true, "mailboxIds/inbox": null },
        },
      }),
    ],
    [set({ update: { m1: { "keywords/$seen": null, "mailboxIds/archive": true } } })],
    [set({ update: { m1: { "keywords/$seen": true, "mailboxIds/inbox": null } } })],
    // added without leaving, removed without entering, both added, both removed
    [set({ update: { m1: { "mailboxIds/archive": true } } })],
    [set({ update: { m1: { "mailboxIds/inbox": null } } })],
    [set({ update: { m1: { "mailboxIds/archive": true, "mailboxIds/trash": true } } })],
    [set({ update: { m1: { "mailboxIds/archive": null, "mailboxIds/inbox": null } } })],
    // a third mailbox
    [
      set({
        update: {
          m1: { "mailboxIds/archive": true, "mailboxIds/inbox": null, "mailboxIds/trash": true },
        },
      }),
    ],
    // a whole mailboxIds object, or a value that is neither true nor null
    [set({ update: { m1: { mailboxIds: { archive: true } } } })],
    [set({ update: { m1: { "mailboxIds/archive": "true", "mailboxIds/inbox": null } } })],
    [set({ update: { m1: { "mailboxIds/archive": true, "mailboxIds/inbox": false } } })],
    // a key that is not one mailbox id
    [set({ update: { m1: { "mailboxIds/": null, "mailboxIds/archive": true } } })],
    [set({ update: { m1: { "mailboxIds/a/b": null, "mailboxIds/archive": true } } })],
    // two ids, in one call
    [
      set({
        update: {
          m1: { "mailboxIds/archive": true, "mailboxIds/inbox": null },
          m2: { "mailboxIds/archive": true, "mailboxIds/inbox": null },
        },
      }),
    ],
    [set({ update: { m1: { "mailboxIds/archive": true, "mailboxIds/inbox": null }, m2: {} } })],
    // a create or a destroy, alone or beside the update
    [set({ create: { d: {} } })],
    [set({ destroy: ["m1"] })],
    [set({ destroy: ["m1"], update: { m1: { "mailboxIds/a": null, "mailboxIds/b": true } } })],
    [set({ create: { d: {} }, update: { m1: { "mailboxIds/a": null, "mailboxIds/b": true } } })],
    // an update that names nothing
    [set({ update: {} })],
    // any other argument
    [set({ ifInState: "1", update: { m1: { "mailboxIds/a": null, "mailboxIds/b": true } } })],
    // shapes the record keeps only in part
    [set({ update: null })],
    [set({ update: ["m1"] })],
    [set({ update: { m1: null } })],
    [recordCall("Email/set", { "#update": { path: "/ids" }, accountId: "acc" })],
    // an id that is a back-reference, and one argument spelled like two
    [set({ update: { "#t": { "mailboxIds/a": null, "mailboxIds/b": true } } })],
    [recordCall("Email/set", { "accountId,update": {} })],
    // anything else that changes mail
    [recordCall("Mailbox/set", { accountId: "acc", update: { inbox: { name: "x" } } })],
    [recordCall("Email/copy", { accountId: "acc" })],
    [recordCall("Email/import", { accountId: "acc" })],
    [recordCall("EmailSubmission/set", { accountId: "acc" })],
    [{ kind: "upload" }],
    // a lawful move does not excuse a later call
    [move("m1", "inbox", "archive"), set({ destroy: ["m1"] })],
  ];
  for (const calls of refused) {
    expect(findJmapMutatingViolation(calls), JSON.stringify(calls)).not.toBeNull();
  }
});
