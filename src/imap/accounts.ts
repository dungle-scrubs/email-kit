import { askCredential } from "../himalaya/credential.ts";
import type { Result } from "../result.ts";
import { fail, ok } from "../result.ts";
import { defaultPaths, type Paths, readSettings } from "../settings.ts";
import type { SmtpSecurity } from "../smtp/index.ts";
import type { ImapAccount } from "./account.ts";

/** Where an app that holds its own connections reaches one account. */
export interface MailAccount {
  readonly address: string;
  readonly imap: ImapAccount;
  readonly name: string;
  readonly smtp: {
    readonly host: string;
    readonly pass: { reveal(): string };
    readonly port: number;
    readonly security: SmtpSecurity;
    readonly user: string;
  };
}

export interface MailAccounts {
  readonly accounts: readonly MailAccount[];
  /** Accounts in the settings that name no IMAP login: a Fastmail one without `mailCredential`, or a maildir. */
  readonly skipped: readonly string[];
}

const SERVERS = {
  fastmail: {
    imap: "imap.fastmail.com",
    smtp: "smtp.fastmail.com",
    smtpPort: 465,
    security: "tls",
  },
  icloud: {
    imap: "imap.mail.me.com",
    smtp: "smtp.mail.me.com",
    smtpPort: 587,
    security: "starttls",
  },
} as const;

/**
 * The accounts in `config.json` that an app can reach over IMAP and SMTP.
 * Each credential command runs once, now, and its secret stays in memory.
 * A command that gives no secret fails the whole call, so an app never
 * starts with an account it cannot sign in to.
 */
export async function openMailAccounts(options?: {
  readonly paths?: Paths;
}): Promise<Result<MailAccounts>> {
  const settings = await readSettings((options?.paths ?? defaultPaths()).config);
  if (!settings.ok) return settings;
  const accounts: MailAccount[] = [];
  const skipped: string[] = [];
  for (const [name, account] of Object.entries(settings.value.accounts)) {
    if (
      account.provider === "maildir" ||
      (account.provider === "fastmail" && !account.mailCredential)
    ) {
      skipped.push(name);
      continue;
    }
    const mail =
      account.provider === "fastmail"
        ? { command: account.mailCredential ?? [] }
        : { command: account.credential };
    const secret = await askCredential(mail.command);
    // What the command printed may hold the secret, so none of it is repeated.
    if (secret === undefined) {
      return fail("not-set-up", `The mail credential command of ${name} did not give a secret.`);
    }
    const pass = { reveal: () => secret };
    const user = account.mailLogin ?? account.address;
    const server = SERVERS[account.provider];
    accounts.push({
      address: account.address,
      imap: { host: server.imap, name, pass, port: 993, secure: true, user },
      name,
      smtp: { host: server.smtp, pass, port: server.smtpPort, security: server.security, user },
    });
  }
  return ok({ accounts, skipped });
}
