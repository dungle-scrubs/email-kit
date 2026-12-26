import { spawn } from "node:child_process";
import type { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import type { Result } from "../result.ts";
import { fail, ok } from "../result.ts";
import type { Settings } from "../settings.ts";

/** The variable that carries the secret into one Himalaya process. */
export const variable = "EMAIL_CREDENTIAL";

/**
 * What the command wrote to descriptor 3, or else to stdout. A password
 * manager that refuses to print a value can hand it over on descriptor 3.
 */
export async function askCredential([program = "", ...args]: readonly string[]): Promise<
  string | undefined
> {
  const child = spawn(program, args, {
    stdio: ["ignore", "pipe", "ignore", "pipe"],
    timeout: 60_000,
  });
  const exit = new Promise<number | null>((resolve) => {
    child.on("error", () => resolve(null));
    child.on("close", resolve);
  });
  try {
    const [handed, printed, code] = await Promise.all([
      text(child.stdio[3] as Readable),
      text(child.stdout as Readable),
      exit,
    ]);
    return code === 0 ? handed.trim() || printed.trim() || undefined : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Runs each account's credential command once and keeps the secret in memory.
 * A password manager can take a second to answer, and each call to the mail
 * server is a process of its own.
 */
export class Credentials {
  readonly #held = new Map<string, Promise<Result<string>>>();
  readonly #settings: Settings;

  constructor(settings: Settings) {
    this.#settings = settings;
  }

  /** Ask again next time, in case the secret was replaced. */
  forget(account: string): void {
    this.#held.delete(account);
  }

  async get(account: string): Promise<Result<string>> {
    const held = this.#held.get(account);
    if (held) return await held;
    const asked = this.#ask(account);
    this.#held.set(account, asked);
    const result = await asked;
    if (!result.ok) this.forget(account);
    return result;
  }

  async #ask(account: string): Promise<Result<string>> {
    const settings = this.#settings.accounts[account];
    if (settings === undefined || settings.provider === "maildir") return ok("");
    const secret = await askCredential(settings.credential);
    // What the command printed may hold the secret, so none of it is repeated.
    return secret === undefined
      ? fail("not-set-up", `The credential command of ${account} did not give a secret.`)
      : ok(secret);
  }
}
