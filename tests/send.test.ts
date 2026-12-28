import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, test } from "vitest";
import { openEmail } from "../src/client/index.ts";
import { type Letter, own, sample, sarah, value } from "./sample.ts";

/** What Fastmail does with a submission, and whether its answer arrives. */
type Server = "broken" | "canceled" | "deaf" | "lost" | "refuses" | "refuses late" | "sends";

/**
 * A stand-in for Fastmail's side. It keeps every submission it took in, so a
 * test can count what would really have gone out. The mailbox is a made-up one.
 */
async function fastmail(server: Server, { key = true } = {}) {
  const mail = await sample();
  const home = dirname(mail.root);
  const program = join(home, "data/himalaya-3.0.0/himalaya");
  const config = join(home, "real.toml");
  const sent = join(home, "submissions.json");
  const mode = join(home, "mode");
  await mkdir(dirname(program), { recursive: true });
  await writeFile(sent, "[]");
  await writeFile(mode, server);
  await writeFile(
    config,
    ["again", "work"]
      .map(
        (name) =>
          `[accounts.${name}]\nmaildir.root = ${JSON.stringify(mail.root)}\nmailbox.alias.drafts = "Drafts"\nmailbox.alias.sent = "Sent"\n`,
      )
      .join(""),
  );
  await writeFile(
    program,
    `#!${process.execPath}
const { readFileSync, readdirSync, writeFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const line = args.join(" ");
const mode = readFileSync(${JSON.stringify(mode)}, "utf8");
const list = () => JSON.parse(readFileSync(${JSON.stringify(sent)}, "utf8"));
const say = (value) => { console.log(JSON.stringify(value)); process.exit(0); };
if (line.includes("jmap submission") || line.includes("jmap identity"))
  if (process.env.EMAIL_CREDENTIAL !== "send-key")
    say({ refusal: { code: "permission-denied", message: "Forbidden", reason: null, status: 403 } });
if (line.includes("jmap identity get"))
  say({ identities: [{ email: "other@work.example", id: "I0" }, { email: ${JSON.stringify(own)}, id: "I1" }] });
if (line.includes("jmap submission create")) {
  if (mode === "refuses late") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
  if (mode.startsWith("refuses"))
    say({ refusal: { code: null, message: "Too many recipients", reason: "tooManyRecipients", status: null } });
  if (mode === "deaf") process.exit(1);
  const undoStatus = mode === "canceled" ? "canceled" : "final";
  const submission = { emailId: args.at(-1), id: "S1", identity: args[args.indexOf("--identity-id") + 1], sendAt: new Date().toISOString(), undoStatus };
  writeFileSync(${JSON.stringify(sent)}, JSON.stringify([...list(), submission]));
  if (mode === "broken") say({ refusal: { code: null, message: "Oops", reason: null, status: 502 } });
  if (mode !== "sends") process.exit(1);
  say({ errors: [], nextPage: null, submissions: [{ id: "S1" }] });
}
if (line.includes("jmap submission query")) {
  const after = args[args.indexOf("--after") + 1];
  say({ errors: [], nextPage: null, submissions: list().filter(({ sendAt }) => sendAt >= after) });
}
if (line.includes("jmap email get")) {
  const id = args.at(-1);
  const has = (box) => ["cur", "new"].some((part) => readdirSync(${JSON.stringify(mail.root)} + "/" + box + "/" + part).some((name) => name.startsWith(id)));
  const box = ["Drafts", "Sent", "INBOX"].find(has);
  say({ emails: box ? [{ id, mailboxIds: { [box]: true }, receivedAt: "2026-12-23T10:00:00Z", threadId: "T1" }] : [], errors: [] });
}
const real = spawnSync(${JSON.stringify(join(mail.paths.data, "himalaya-3.0.0/himalaya"))}, ["-c", ${JSON.stringify(config)}, ...args.slice(2)], { stdio: ["inherit", "inherit", "inherit"] });
process.exit(real.status ?? 1);
`,
  );
  await chmod(program, 0o755);
  const account = { address: own, credential: ["echo", "read-key"], provider: "fastmail" };
  const work = key ? { ...account, sendCredential: ["echo", "send-key"] } : account;
  // A second name for the same mailbox.
  const accounts = { again: work, work };
  await writeFile(join(mail.paths.config, "config.json"), JSON.stringify({ accounts }));
  const paths = { ...mail.paths, data: join(home, "data") };
  const start = async () => value(await openEmail({ paths, settleMs: 5 }));
  const email = await start();
  const draft = async () => {
    const saved = value(
      await email.draft({ account: "work", subject: "Terms", text: "Hi Sarah", to: [sarah] }),
    );
    if (saved.id === null) throw new Error("The draft has no id");
    return { account: "work", id: saved.id };
  };
  return {
    draft,
    email,
    mail,
    restart: start,
    submitted: async (): Promise<{ emailId: string; identity: string }[]> =>
      JSON.parse(await readFile(sent, "utf8")),
    turn: (next: Server) => writeFile(mode, next),
  };
}

test("a draft goes out once, as its own address, and moves to Sent", async () => {
  const { draft, email, mail, submitted } = await fastmail("sends");
  const request = await draft();
  expect(value(await email.send(request))).toEqual({ filed: true, id: request.id });
  expect(await submitted()).toMatchObject([{ emailId: request.id, identity: "I1" }]);
  expect(await mail.files("Drafts")).toEqual([]);
  const [sent] = await mail.files("Sent");
  expect(sent).toContain("Hi Sarah");
});

test("asking again never sends again, even after a restart", async () => {
  const { draft, email, restart, submitted } = await fastmail("sends");
  const request = await draft();
  // Another program with its own client may ask at the same moment.
  const other = await restart();
  const many = await Promise.all([email, email, other, other].map((one) => one.send(request)));
  expect(many.filter((result) => result.ok).length).toBeGreaterThan(0);
  expect((await (await restart()).send(request)).ok).toBe(true);
  expect((await email.send({ ...request, account: "again" })).ok).toBe(true);
  expect(await submitted()).toHaveLength(1);
});

for (const server of ["lost", "broken"] as const)
  test(`a send whose answer was ${server} is found in Fastmail's own list`, async () => {
    const { draft, email, mail, submitted } = await fastmail(server);
    const request = await draft();
    expect(value(await email.send(request)).filed).toBe(true);
    expect((await email.send(request)).ok).toBe(true);
    expect(await submitted()).toHaveLength(1);
    expect(await mail.files("Drafts")).toEqual([]);
  });

test("a send nobody can confirm is unclear and never tried again", async () => {
  const { draft, email, restart, submitted, turn } = await fastmail("deaf");
  const request = await draft();
  expect(await email.send(request)).toMatchObject({ error: { code: "unclear" } });
  await turn("sends");
  expect(await (await restart()).send(request)).toMatchObject({ error: { code: "unclear" } });
  expect(await submitted()).toEqual([]);
});

test("a refused draft was not sent and can be sent later", async () => {
  const { draft, email, submitted, turn } = await fastmail("refuses");
  const request = await draft();
  const refused = await email.send(request);
  expect(refused).toMatchObject({ error: { code: "failed" } });
  expect(refused.ok || refused.error.message).toContain("Too many recipients");
  await turn("sends");
  expect((await email.send(request)).ok).toBe(true);
  expect(await submitted()).toHaveLength(1);
});

test("asking twice at once about a refused draft says nothing was sent", async () => {
  // Late, so the second ask cannot be answered by looking a few times.
  const { draft, email } = await fastmail("refuses late");
  const request = await draft();
  for (const result of await Promise.all([email.send(request), email.send(request)]))
    expect(result).toMatchObject({ error: { code: "failed" } });
});

test("a send canceled at Fastmail is not reported as sent", async () => {
  const { draft, email } = await fastmail("canceled");
  expect(await email.send(await draft())).toMatchObject({ error: { code: "failed" } });
});

test("only this account's own draft, with a recipient, can be sent", async () => {
  const { email, mail, submitted } = await fastmail("sends");
  /** Marked as a draft, as Fastmail marks its own. */
  const written = async (letter: Letter) => {
    const id = await mail.deliver("Drafts", letter);
    const box = join(mail.root, "Drafts");
    await rename(join(box, "new", id), join(box, "cur", `${id}:2,D`));
    return id;
  };
  const refusal = async (id: string) => {
    const result = await email.send({ account: "work", id });
    return result.ok ? "sent" : result.error.message;
  };
  expect(await refusal(await mail.deliver("INBOX", { id: "q1@x.test" }))).toContain("not a draft");
  expect(await refusal(await written({ id: "d1@x.test" }))).toContain("is not from");
  expect(await refusal(await written({ from: own, id: "n1@x.test", to: "" }))).toContain(
    "no recipient",
  );
  expect(await email.send({ account: "work", id: "gone" })).toMatchObject({
    error: { code: "not-found" },
  });
  expect(await submitted()).toEqual([]);
});

test("without a key that may send, nothing can be sent", async () => {
  const { draft, email, submitted } = await fastmail("sends", { key: false });
  expect(await email.send(await draft())).toMatchObject({ error: { code: "not-set-up" } });
  expect(await submitted()).toEqual([]);
});
