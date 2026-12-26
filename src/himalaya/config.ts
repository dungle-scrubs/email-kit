import { createHash } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Account, Settings } from "../settings.ts";
import { variable } from "./credential.ts";

// A JSON string is also a valid TOML basic string, and an array of them a valid TOML array.
const toml = JSON.stringify;
const secret = toml(["/usr/bin/printenv", variable]);

/** The backend keys. No SMTP server is ever written. */
function backend(account: Account): readonly string[] {
  switch (account.provider) {
    case "fastmail":
      return [
        `jmap.server = "https://api.fastmail.com/jmap/session"`,
        `jmap.auth.bearer.token.command = ${secret}`,
      ];
    case "icloud":
      return [
        `imap.server = "imaps://imap.mail.me.com:993"`,
        `imap.sasl.plain.username = ${toml(account.login)}`,
        `imap.sasl.plain.password.command = ${secret}`,
        `mailbox.alias.sent = "Sent Messages"`,
        `mailbox.alias.trash = "Deleted Messages"`,
      ];
    case "maildir":
      return [
        `maildir.root = ${toml(account.root)}`,
        `mailbox.alias.drafts = "Drafts"`,
        `mailbox.alias.sent = "Sent"`,
        `mailbox.alias.trash = "Trash"`,
      ];
    default: {
      const unknown: never = account;
      return unknown;
    }
  }
}

/** Write the settings as Himalaya reads them. The file never holds a secret. */
export async function writeHimalayaConfig(settings: Settings, state: string): Promise<string> {
  const text = Object.entries(settings.accounts)
    .map(([name, account]) =>
      [`[accounts.${name}]`, `email = ${toml(account.address)}`, ...backend(account), ""].join(
        "\n",
      ),
    )
    .join("\n");
  const hash = createHash("sha256").update(text).digest("hex").slice(0, 12);
  const file = join(state, `himalaya-${hash}.toml`);
  await mkdir(state, { mode: 0o700, recursive: true });
  const draft = `${file}.${process.pid}`;
  await writeFile(draft, text, { mode: 0o600 });
  await rename(draft, file);
  return file;
}
