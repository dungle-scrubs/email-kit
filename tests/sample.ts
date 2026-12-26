import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EmailClient, Paths } from "../src/client/index.ts";
import { openEmail } from "../src/client/index.ts";
import type { Result } from "../src/result.ts";
import { data } from "./himalaya.setup.ts";

export interface Letter {
  readonly body?: string;
  readonly date?: string;
  readonly from?: string;
  readonly headers?: readonly string[];
  readonly id: string;
  readonly subject?: string;
  readonly to?: string;
}

export const own = "kevin@work.example";
export const sarah = "sarah@example.test";

/** A made-up mailbox in a temporary folder. No real account is involved. */
export async function sample(): Promise<{
  readonly deliver: (mailbox: string, letter: Letter) => Promise<string>;
  readonly files: (mailbox: string) => Promise<readonly string[]>;
  readonly paths: Paths;
  readonly root: string;
}> {
  const folder = await mkdtemp(join(tmpdir(), "email-test-"));
  const root = join(folder, "mail");
  for (const mailbox of ["INBOX", "Archive", "Drafts", "Sent", "Trash"])
    for (const part of ["cur", "new", "tmp"])
      await mkdir(join(root, mailbox, part), { recursive: true });
  const paths = { config: join(folder, "config"), data, state: join(folder, "state") };
  await mkdir(paths.config);
  const accounts = { work: { address: own, name: "Kevin", provider: "maildir", root } };
  await writeFile(join(paths.config, "config.json"), JSON.stringify({ accounts }));
  return {
    deliver: async (mailbox, letter) => {
      const lines = [
        `From: ${letter.from ?? `Sarah <${sarah}>`}`,
        `To: ${letter.to ?? own}`,
        `Subject: ${letter.subject ?? "Terms question"}`,
        `Date: ${new Date(letter.date ?? "2026-12-21T10:00:00Z").toUTCString()}`,
        `Message-ID: <${letter.id}>`,
        ...(letter.headers ?? []),
        "",
        letter.body ?? "How long does the commission last?",
        "",
      ];
      const name = `${letter.id.split("@")[0]}.sample.host`;
      await writeFile(join(root, mailbox, "new", name), lines.join("\r\n"));
      return name;
    },
    files: async (mailbox) => {
      const read = [];
      for (const part of ["cur", "new"])
        for (const name of await readdir(join(root, mailbox, part)))
          read.push(await readFile(join(root, mailbox, part, name), "utf8"));
      return read;
    },
    paths,
    root,
  };
}

export async function open(paths: Paths): Promise<EmailClient> {
  return value(await openEmail({ paths }));
}

export function value<TValue>(result: Result<TValue>): TValue {
  if (!result.ok) throw result.error;
  return result.value;
}
