import { chmod, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, test } from "vitest";
import { open, own, sample, sarah, value } from "./sample.ts";

/**
 * Fastmail's own commands cannot run on a made-up mailbox, so a stand-in
 * answers those two in the form the real account gave on 2026-12-23. The
 * rest is the real Himalaya.
 */
async function fastmail(answers: { readonly emails: unknown[]; readonly threads: unknown[] }) {
  const mail = await sample();
  const home = dirname(mail.root);
  const program = join(home, "data/himalaya-3.0.0/himalaya");
  await mkdir(dirname(program), { recursive: true });
  const config = join(home, "real.toml");
  await writeFile(
    config,
    `[accounts.work]\nmaildir.root = ${JSON.stringify(mail.root)}\nmailbox.alias.sent = "Sent"\nmailbox.alias.trash = "Trash"\n`,
  );
  for (const [name, answer] of Object.entries(answers))
    await writeFile(join(home, name), JSON.stringify({ errors: [], [name]: answer }));
  await writeFile(
    program,
    [
      "#!/bin/sh",
      'case "$*" in',
      `*"jmap email get"*) exec cat "${home}/emails";;`,
      `*"jmap thread get"*) exec cat "${home}/threads";;`,
      "esac",
      "shift 2",
      `exec "${join(mail.paths.data, "himalaya-3.0.0/himalaya")}" -c "${config}" "$@"`,
    ].join("\n"),
  );
  await chmod(program, 0o755);
  const accounts = {
    work: { address: own, credential: ["echo", "token"], provider: "fastmail" },
  };
  await writeFile(join(mail.paths.config, "config.json"), JSON.stringify({ accounts }));
  return { email: await open({ ...mail.paths, data: join(home, "data") }), mail };
}

test("Fastmail decides the threads, the order and what is missing", async () => {
  const place = { mailboxIds: { INBOX: true }, threadId: "T1" };
  const { email, mail } = await fastmail({
    emails: [
      { ...place, id: "a1.sample.host", receivedAt: "2026-12-02T10:00:00Z" },
      { ...place, id: "a2.sample.host", receivedAt: "2026-12-03T10:00:00Z" },
    ],
    threads: [{ emailIds: ["a1.sample.host", "a2.sample.host", "hidden"], id: "T1" }],
  });
  // The first sender's clock runs a week ahead, and nothing links the two messages.
  await mail.deliver("INBOX", { date: "2026-12-09T10:00:00Z", id: "a1@example.test" });
  await mail.deliver("INBOX", { date: "2026-12-03T10:00:00Z", id: "a2@example.test" });
  const { threads } = value(await email.conversations({ account: "work", address: sarah }));
  expect(threads.map((t) => [t.messages.map((m) => m.messageId), t.missing])).toEqual([
    [["a1@example.test", "a2@example.test"], ["hidden"]],
  ]);
  expect(threads[0]?.messages[0]?.receivedAt).toBe("2026-12-02T10:00:00Z");
});

test("a Fastmail message is found by its ID alone", async () => {
  const id = "s1.sample.host";
  const { email, mail } = await fastmail({
    emails: [
      { id, mailboxIds: { Sent: true }, receivedAt: "2026-12-02T10:00:00Z", threadId: "T1" },
    ],
    threads: [],
  });
  await mail.deliver("Sent", { from: own, id: "s1@work.example", to: sarah });
  expect(value(await email.read({ account: "work", id })).messageId).toBe("s1@work.example");
});

test("a message deleted at Fastmail is not found", async () => {
  const { email } = await fastmail({ emails: [], threads: [] });
  expect(await email.read({ account: "work", id: "gone" })).toMatchObject({
    error: { code: "not-found" },
  });
});
