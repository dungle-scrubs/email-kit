import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import type { Result } from "./result.ts";
import { fail, ok } from "./result.ts";

const shared = { address: z.email(), name: z.string().min(1).optional() };
/** A command that prints the secret. The secret itself never enters the settings. */
const credential = z.array(z.string().min(1)).min(1);
/** The IMAP and SMTP login for apps that hold their own connections, when it is not the address. */
const mailLogin = z.string().min(1).optional();
const account = z.discriminatedUnion("provider", [
  z.strictObject({
    ...shared,
    credential,
    provider: z.literal("fastmail"),
    /** A second key that may submit mail. Without it nothing can be sent. */
    sendCredential: credential.optional(),
    /** An app password for IMAP and SMTP, for apps that hold their own connections. */
    mailCredential: credential.optional(),
    mailLogin,
  }),
  z.strictObject({
    ...shared,
    credential,
    login: z.string().min(1),
    mailLogin,
    provider: z.literal("icloud"),
  }),
  z.strictObject({ ...shared, provider: z.literal("maildir"), root: z.string().min(1) }),
]);
const settings = z.strictObject({
  accounts: z
    .record(z.string().regex(/^[a-z0-9][a-z0-9-]*$/), account)
    .refine((accounts) => Object.keys(accounts).length > 0, "Add at least one account"),
});

export type Account = z.infer<typeof account>;
export type Settings = z.infer<typeof settings>;

export interface Paths {
  readonly config: string;
  readonly data: string;
  readonly state: string;
}

function xdg(variable: string, fallback: string): string {
  const value = process.env[variable];
  return join(value && isAbsolute(value) ? value : join(homedir(), fallback), "email");
}

export function defaultPaths(): Paths {
  return {
    config: xdg("XDG_CONFIG_HOME", ".config"),
    data: xdg("XDG_DATA_HOME", ".local/share"),
    state: xdg("XDG_STATE_HOME", ".local/state"),
  };
}

export async function readSettings(directory: string): Promise<Result<Settings>> {
  const file = join(directory, "config.json");
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return fail("not-set-up", `Cannot read ${file}. Add your accounts there first.`);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return fail("not-set-up", `${file} is not valid JSON.`);
  }
  const parsed = settings.safeParse(value);
  return parsed.success
    ? ok(parsed.data)
    : fail("not-set-up", `${file} is not valid.\n${z.prettifyError(parsed.error)}`);
}
