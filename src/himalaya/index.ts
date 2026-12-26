import { spawn } from "node:child_process";
import { z } from "zod";
import type { Result } from "../result.ts";
import { fail, ok } from "../result.ts";
import type { Credentials } from "./credential.ts";
import { variable } from "./credential.ts";
import { Turns } from "./turns.ts";

const address = z.object({ email: z.string(), name: z.string().nullable() });
const envelope = z.object({
  date: z.string().nullable(),
  flags: z.array(z.object({ iana: z.string().nullable() })),
  from: z.array(address),
  id: z.string(),
  inReplyTo: z.array(z.string()),
  messageId: z.string().nullable(),
  subject: z.string().nullable(),
  to: z.array(address),
});
const errors = z.array(
  z.object({ code: z.string().nullable(), error: z.string(), id: z.string() }),
);
const mailboxes = z.object({
  errors: z.array(z.unknown()),
  mailboxes: z.array(z.object({ id: z.string(), name: z.string(), role: z.string().nullable() })),
});
const listing = z.object({
  envelopes: z.array(envelope),
  errors: z.array(z.unknown()),
  nextPage: z.unknown(),
});
const message = envelope.extend({
  headers: z.object({
    autoSubmitted: z.string().nullable(),
    bcc: z.array(address),
    cc: z.array(address),
    references: z.array(z.string()),
    replyTo: z.array(address),
  }),
  html: z.string().nullable(),
  parts: z.array(
    z.object({
      filename: z.string().nullable(),
      id: z.string(),
      mime: z.string(),
      role: z.string(),
      size: z.number(),
    }),
  ),
  text: z.string().nullable(),
});
const part = z.object({
  data: z.base64(),
  filename: z.string().nullable(),
  mime: z.string(),
});
const saved = z.object({ id: z.string().nullable(), saved: z.boolean() });
const flagged = z.object({ count: z.number(), errors });
const checked = z.object({
  accounts: z.array(
    z.object({ backends: z.array(z.object({ error: z.string().nullable(), ok: z.boolean() })) }),
  ),
});
const arrivals = z.object({
  emails: z.array(
    z.object({
      id: z.string(),
      mailboxIds: z.record(z.string(), z.boolean()),
      receivedAt: z.string(),
      threadId: z.string(),
    }),
  ),
  errors: z.array(z.unknown()),
});
const threads = z.object({
  errors: z.array(z.unknown()),
  threads: z.array(z.object({ emailIds: z.array(z.string()), id: z.string() })),
});
const identities = z.object({
  identities: z.array(z.object({ email: z.string(), id: z.string() })),
});
const created = z.object({ submissions: z.array(z.object({ id: z.string() })).length(1) });
const submissions = z.object({
  errors: z.array(z.unknown()),
  nextPage: z.string().nullable(),
  submissions: z.array(
    z.object({ emailId: z.string(), id: z.string(), sendAt: z.string(), undoStatus: z.string() }),
  ),
});
const moved = z.object({ errors: z.array(z.unknown()) });
/** The server's own answer to a request it turned down. */
const refusal = z.object({
  refusal: z.object({
    message: z.string().nullable(),
    reason: z.string().nullable(),
    status: z.number().nullable(),
  }),
});
const failure = z.object({
  code: z.string().nullable(),
  error: z.string(),
  sources: z.array(z.string()),
});

export type Envelope = z.infer<typeof envelope>;
export type HimalayaMessage = z.infer<typeof message>;
export type Submission = z.infer<typeof submissions>["submissions"][number];

const absent = new Set(["account-missing", "mailbox-not-found", "message-not-found"]);
/** Refusals that Himalaya reports before anything was written. */
const refused = new Set([
  ...absent,
  "capability-missing",
  "permission-denied",
  "quota-exceeded",
  "usage-invalid",
]);

export interface HimalayaOptions {
  readonly config: string;
  readonly credentials: Credentials;
  readonly program: string;
  readonly timeoutMs: number;
}

type Outcome = { readonly output: string } | { readonly problem: "missing" | "timeout" };

function execute(
  options: HimalayaOptions,
  args: readonly string[],
  input: string | Buffer,
  secret: string,
): Promise<Outcome> {
  return new Promise((resolve) => {
    const child = spawn(options.program, ["-c", options.config, "--json", ...args], {
      env: { ...process.env, [variable]: secret, TZ: "UTC" },
      stdio: ["pipe", "pipe", "ignore"],
    });
    const chunks: Buffer[] = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, options.timeoutMs);
    child.on("error", () => {
      // Without a process nothing ran. Otherwise only stopping it failed, because
      // it had just finished by itself, and "close" brings its answer.
      if (child.pid !== undefined) return;
      clearTimeout(timer);
      resolve({ problem: "missing" });
    });
    child.on("close", (_code, signal) => {
      clearTimeout(timer);
      resolve(
        timedOut && signal !== null
          ? { problem: "timeout" }
          : { output: Buffer.concat(chunks).toString("utf8") },
      );
    });
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    // Himalaya may refuse and close its input before reading all of it.
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** A server that broke while answering may have done the work first. */
function broke(status: number | null, reason: string | null): boolean {
  return (status !== null && status >= 500) || /^server/.test(reason ?? "");
}

/**
 * The only code that runs Himalaya. Each method is one command this project
 * needs; there is no way to pass another one through.
 */
export class Himalaya {
  readonly #options: HimalayaOptions;
  /** Fastmail answers 429 when one account opens about a dozen connections at once. */
  readonly #turns = new Map<string, Turns>();

  constructor(options: HimalayaOptions) {
    this.#options = options;
  }

  async #run<TOutput>(
    kind: "read" | "write",
    schema: z.ZodType<TOutput>,
    account: string,
    args: readonly string[],
    input: string | Buffer = "",
  ): Promise<Result<TOutput>> {
    const secret = await this.#options.credentials.get(account);
    if (!secret.ok) return secret;
    const turns = this.#turns.get(account) ?? new Turns(4);
    this.#turns.set(account, turns);
    const outcome = await turns.take(() =>
      execute(this.#options, ["-a", account, ...args], input, secret.value),
    );
    const result = this.#read(kind, schema, outcome);
    if (!result.ok) this.#options.credentials.forget(account);
    return result;
  }

  #read<TOutput>(
    kind: "read" | "write",
    schema: z.ZodType<TOutput>,
    outcome: Outcome,
  ): Result<TOutput> {
    if ("problem" in outcome) {
      if (outcome.problem === "missing")
        return fail("not-set-up", "Himalaya is not installed. Run `email setup`.");
      return fail(
        kind === "read" ? "failed" : "unclear",
        "The mail server did not answer in time.",
      );
    }
    const value = parse(outcome.output);
    const turnedDown = refusal.safeParse(value);
    if (turnedDown.success) {
      const { message: said, reason, status } = turnedDown.data.refusal;
      return fail(
        kind === "write" && broke(status, reason) ? "unclear" : "failed",
        `The mail server refused: ${said ?? reason ?? status ?? "no reason given"}`,
      );
    }
    const problem = failure.safeParse(value);
    if (problem.success) {
      const { code, error, sources } = problem.data;
      const text = [error, ...sources].join(": ");
      if (code !== null && absent.has(code)) return fail("not-found", text);
      return fail(
        kind === "read" || (code !== null && refused.has(code)) ? "failed" : "unclear",
        text,
      );
    }
    const parsed = schema.safeParse(value);
    return parsed.success
      ? ok(parsed.data)
      : fail(
          kind === "read" ? "failed" : "unclear",
          "Himalaya gave an answer this version cannot read.",
        );
  }

  /** Fastmail only: when its server took each message in, its thread and its mailboxes. */
  async arrivals(
    account: string,
    ids: readonly string[],
  ): Promise<Result<z.infer<typeof arrivals>["emails"]>> {
    const result = await this.#run("read", arrivals, account, [
      ...["jmap", "email", "get", "--", ...ids],
    ]);
    if (!result.ok) return result;
    return result.value.emails.length === ids.length
      ? ok(result.value.emails)
      : fail("not-found", "Fastmail no longer has every message asked for.");
  }

  /** Fastmail only: every message of each thread, wherever it is kept. */
  async threads(
    account: string,
    ids: readonly string[],
  ): Promise<Result<z.infer<typeof threads>["threads"]>> {
    const result = await this.#run("read", threads, account, [
      ...["jmap", "thread", "get", "--", ...ids],
    ]);
    if (!result.ok) return result;
    return result.value.threads.length === ids.length
      ? ok(result.value.threads)
      : fail("failed", "Fastmail did not return every thread.");
  }

  /** Save raw RFC 5322 bytes as an unsent draft. */
  async addDraft(account: string, raw: Buffer): Promise<Result<{ readonly id: string | null }>> {
    const args = ["message", "add", "-m", "drafts", "-f", "draft", "-f", "seen"];
    const result = await this.#run("write", saved, account, args, raw);
    if (!result.ok) return result;
    return result.value.saved
      ? ok({ id: result.value.id })
      : fail("unclear", "Himalaya did not confirm that the draft was saved.");
  }

  /** Fastmail only: the identities this account may send as. */
  async identities(account: string): Promise<Result<z.infer<typeof identities>["identities"]>> {
    const result = await this.#run("read", identities, account, ["jmap", "identity", "get"]);
    return result.ok ? ok(result.value.identities) : result;
  }

  /** Fastmail only: send a saved draft, to the recipients in its headers. */
  async submit(account: string, identity: string, id: string): Promise<Result<undefined>> {
    const args = ["jmap", "submission", "create", "--identity-id", identity, "--", id];
    const result = await this.#run("write", created, account, args);
    return result.ok ? ok(undefined) : result;
  }

  /** Fastmail only: what was submitted since a time. Fails when the list is cut short. */
  async submissions(account: string, since: Date): Promise<Result<readonly Submission[]>> {
    const result = await this.#run("read", submissions, account, [
      ...["jmap", "submission", "query", "-s", "200", "--after", since.toISOString()],
    ]);
    if (!result.ok) return result;
    return result.value.nextPage === null && result.value.errors.length === 0
      ? ok(result.value.submissions)
      : fail("failed", "Fastmail listed only some of the mail it sent.");
  }

  /** Move a draft that went out to Sent. */
  async fileSent(account: string, id: string): Promise<Result<undefined>> {
    const unmarked = await this.#run("write", flagged, account, [
      ...["flag", "remove", "-m", "drafts", "-f", "draft", "--", id],
    ]);
    if (!unmarked.ok) return unmarked;
    const result = await this.#run("write", moved, account, [
      ...["message", "move", "-f", "drafts", "-t", "sent", "--", id],
    ]);
    if (!result.ok) return result;
    return result.value.errors.length + unmarked.value.errors.length === 0
      ? ok(undefined)
      : fail("unclear", "The message went out, but it may still show in Drafts.");
  }

  async discardDraft(account: string, id: string): Promise<Result<undefined>> {
    const result = await this.#run("write", moved, account, [
      ...["message", "move", "-f", "drafts", "-t", "trash", "--", id],
    ]);
    if (!result.ok) return result;
    return result.value.errors.length === 0
      ? ok(undefined)
      : fail("unclear", "The draft may still be in Drafts.");
  }

  async check(account: string): Promise<Result<undefined>> {
    const result = await this.#run("read", checked, account, ["account", "check"]);
    if (!result.ok) return result;
    const backends = result.value.accounts.flatMap((entry) => entry.backends);
    const broken = backends.find((entry) => !entry.ok);
    if (broken) {
      this.#options.credentials.forget(account);
      return fail("failed", broken.error ?? "The mail server refused the connection.");
    }
    return backends.length > 0 ? ok(undefined) : fail("failed", "No mail server was checked.");
  }

  async mailboxes(account: string): Promise<Result<z.infer<typeof mailboxes>>> {
    return await this.#run("read", mailboxes, account, ["mailbox", "list"]);
  }

  async markRead(
    account: string,
    mailbox: string,
    ids: readonly string[],
  ): Promise<Result<undefined>> {
    const args = ["flag", "add", "-m", mailbox, "-f", "seen", "--", ...ids];
    const result = await this.#run("write", flagged, account, args);
    if (!result.ok) return result;
    const failed = new Map(result.value.errors.map((entry) => [entry.id, entry]));
    const [problem] = failed.values();
    if (!problem) return ok(undefined);
    // Himalaya marks the others, so only a request that failed whole changed nothing.
    if (ids.some((id) => !failed.has(id)))
      return fail(
        "unclear",
        `Some messages were marked. Not marked: ${[...failed.keys()].join(", ")}. ${problem.error}`,
      );
    return fail(problem.code === "message-not-found" ? "not-found" : "failed", problem.error);
  }

  async read(account: string, mailbox: string, id: string): Promise<Result<HimalayaMessage>> {
    return await this.#run("read", message, account, ["message", "read", "-m", mailbox, "--", id]);
  }

  /** The bytes of one part of a message, in base64. */
  async part(
    account: string,
    mailbox: string,
    id: string,
    partId: string,
  ): Promise<Result<z.infer<typeof part>>> {
    return await this.#run("read", part, account, [
      ...["attachment", "download", "-m", mailbox, "--stdout", "--", id, partId],
    ]);
  }

  async search(
    account: string,
    mailbox: string,
    query: readonly string[],
    limit: number,
  ): Promise<Result<z.infer<typeof listing>>> {
    const page = ["-s", String(limit), "--sort", "newest-first"];
    return await this.#run("read", listing, account, [
      ...["envelope", "search", "-m", mailbox, ...page, "--", ...query],
    ]);
  }
}
