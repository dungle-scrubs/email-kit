import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { openMailAccounts } from "../src/imap/index.ts";

async function settings(accounts: unknown) {
  const folder = await mkdtemp(join(tmpdir(), "email-accounts-"));
  const paths = { config: folder, data: folder, state: folder };
  await writeFile(join(folder, "config.json"), JSON.stringify({ accounts }));
  return paths;
}

const print = (secret: string) => ["printf", secret];

test("each account with a mail login becomes an IMAP and SMTP account", async () => {
  const paths = await settings({
    home: {
      address: "me@icloud.example",
      credential: print("app-one"),
      login: "me",
      provider: "icloud",
    },
    notes: { address: "me@notes.example", provider: "maildir", root: "/nowhere" },
    plain: { address: "me@plain.example", credential: print("token"), provider: "fastmail" },
    work: {
      address: "me@work.example",
      credential: print("token"),
      mailCredential: print("app-two"),
      mailLogin: "login@work.example",
      provider: "fastmail",
    },
  });
  const opened = await openMailAccounts({ paths });
  if (!opened.ok) throw opened.error;
  expect(opened.value.skipped).toEqual(["notes", "plain"]);
  const [home, work] = opened.value.accounts;
  expect(home).toMatchObject({
    address: "me@icloud.example",
    imap: {
      host: "imap.mail.me.com",
      name: "home",
      port: 993,
      secure: true,
      user: "me@icloud.example",
    },
    smtp: { host: "smtp.mail.me.com", port: 587, security: "starttls", user: "me@icloud.example" },
  });
  expect(work).toMatchObject({
    imap: { host: "imap.fastmail.com", port: 993, user: "login@work.example" },
    smtp: { host: "smtp.fastmail.com", port: 465, security: "tls", user: "login@work.example" },
  });
  expect(home?.imap.pass.reveal()).toBe("app-one");
  expect(work?.smtp.pass.reveal()).toBe("app-two");
  expect(JSON.stringify(opened.value)).not.toContain("app-");
});

test("a mail credential that gives nothing fails without repeating its output", async () => {
  const paths = await settings({
    work: {
      address: "me@work.example",
      credential: print("token"),
      mailCredential: ["sh", "-c", "echo hunter2; exit 1"],
      provider: "fastmail",
    },
  });
  const opened = await openMailAccounts({ paths });
  expect(opened).toMatchObject({ error: { code: "not-set-up" }, ok: false });
  expect(opened.ok || opened.error.message).not.toContain("hunter2");
});

test("settings that do not parse are refused", async () => {
  const paths = await settings({ work: { address: "me@work.example", provider: "fastmail" } });
  expect(await openMailAccounts({ paths })).toMatchObject({ ok: false });
});
