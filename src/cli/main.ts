#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { text as readAll } from "node:stream/consumers";
import type { ParseArgsConfig } from "node:util";
import { parseArgs } from "node:util";
import type { DraftRequest, EmailClient, SearchRequest } from "../client/index.ts";
import { defaultPaths, installHimalaya, openEmail } from "../client/index.ts";
import type { EmailErrorCode, Result } from "../result.ts";
import { fail, ok } from "../result.ts";

const help = `email - read mail and prepare drafts. It cannot send.

Usage: email <command> [options]

  setup                    Download the pinned Himalaya and check it
  accounts                 List the accounts in the settings file
  check                    Sign in to an account
  search                   Find messages, newest first
    --with, --from, --to ADDRESS   --subject, --text TEXT
    --since, --until YYYY-MM-DD    --unread   --limit N
    --mailbox NAME                 Every mailbox but trash and junk by default
  conversations ADDRESS    Show every thread with one address  [--limit N]
  read ID                  Show one message and leave it unread  [--mailbox NAME]
  mark-read ID...          Mark messages as read  [--mailbox NAME]
  draft                    Save a draft. The text comes from --text-file or stdin
    --to, --cc, --bcc ADDRESS      Repeat for several
    --subject TEXT   --text-file PATH   --html-file PATH
    --in-reply-to ID               With --mailbox NAME when it is not in the inbox

Every command:
  --account NAME           Needed when there is more than one account
  --json                   Print the result or the error as JSON
  --help

Settings: ${defaultPaths().config}/config.json

Exit codes: 0 done, 2 wrong usage, 3 not set up, 4 not found,
5 the provider failed, 6 a write may have happened, in whole or in part, 1 anything else`;

const exits: Readonly<Record<EmailErrorCode, number>> = {
  failed: 5,
  invalid: 2,
  "not-found": 4,
  "not-set-up": 3,
  unclear: 6,
};
const text = { type: "string" } as const;
const list = { multiple: true, type: "string" } as const;
const flag = { type: "boolean" } as const;
const shared = { account: text, help: flag, json: flag };

type Options = NonNullable<ParseArgsConfig["options"]>;

function options<TOptions extends Options>(args: readonly string[], own: TOptions) {
  return parseArgs({ allowPositionals: true, args: [...args], options: { ...shared, ...own } });
}

/** Only what was given: an absent option must not reach the client as undefined. */
function given<TValues extends object>(values: TValues): TValues {
  return Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== undefined),
  ) as TValues;
}

function limitOf(value: string | undefined): number | undefined {
  return value === undefined ? undefined : Number(value);
}

function pick(client: EmailClient, wanted: string | undefined): Result<string> {
  if (wanted !== undefined) return ok(wanted);
  const [only, ...others] = client.accounts;
  return only && others.length === 0
    ? ok(only.name)
    : fail("invalid", `Pass --account: ${client.accounts.map(({ name }) => name).join(", ")}.`);
}

function none(positionals: readonly string[]): Result<undefined> {
  return positionals.length === 0
    ? ok(undefined)
    : fail("invalid", `Unexpected argument: ${positionals[0]}`);
}

type Run = (client: EmailClient, account: string) => Promise<Result<unknown>>;

async function plan(command: string, args: readonly string[]): Promise<Result<[Run, string?]>> {
  switch (command) {
    case "check": {
      const { positionals, values } = options(args, {});
      const extra = none(positionals);
      if (!extra.ok) return extra;
      return ok([
        async (client, account) => {
          const result = await client.check(account);
          return result.ok ? ok({ account, connected: true }) : result;
        },
        values.account,
      ]);
    }
    case "search": {
      const { positionals, values } = options(args, {
        from: text,
        limit: text,
        mailbox: text,
        since: text,
        subject: text,
        text,
        to: text,
        unread: flag,
        until: text,
        with: text,
      });
      const extra = none(positionals);
      if (!extra.ok) return extra;
      const { account, help: _, json: __, limit, ...terms } = values;
      const request = given({ ...terms, limit: limitOf(limit) });
      return ok([
        (client, name) => client.search({ ...request, account: name } as SearchRequest),
        account,
      ]);
    }
    case "conversations": {
      const { positionals, values } = options(args, { limit: text });
      const [address, ...others] = positionals;
      if (address === undefined || others.length > 0) return fail("invalid", "Pass one address.");
      const request = given({ address, limit: limitOf(values.limit) });
      return ok([
        (client, account) => client.conversations({ ...request, account }),
        values.account,
      ]);
    }
    case "read": {
      const { positionals, values } = options(args, { mailbox: text });
      const [id, ...others] = positionals;
      if (id === undefined || others.length > 0) return fail("invalid", "Pass one message ID.");
      const request = given({ id, mailbox: values.mailbox });
      return ok([(client, account) => client.read({ ...request, account }), values.account]);
    }
    case "mark-read": {
      const { positionals, values } = options(args, { mailbox: text });
      const request = given({ ids: positionals, mailbox: values.mailbox });
      return ok([
        async (client, account) => {
          const result = await client.markRead({ ...request, account });
          return result.ok ? ok({ marked: positionals }) : result;
        },
        values.account,
      ]);
    }
    case "draft": {
      const { positionals, values } = options(args, {
        bcc: list,
        cc: list,
        "html-file": text,
        "in-reply-to": text,
        mailbox: text,
        subject: text,
        "text-file": text,
        to: list,
      });
      const extra = none(positionals);
      if (!extra.ok) return extra;
      const id = values["in-reply-to"];
      if (id === undefined && values.mailbox !== undefined)
        return fail("invalid", "--mailbox needs --in-reply-to.");
      const files: Record<string, string> = {};
      for (const kind of ["text", "html"] as const) {
        const path = values[`${kind}-file`];
        if (path === undefined) continue;
        try {
          files[kind] = await readFile(path, "utf8");
        } catch {
          return fail("invalid", `Cannot read ${path}.`);
        }
      }
      files.text ??= process.stdin.isTTY ? "" : await readAll(process.stdin);
      const { bcc, cc, subject, to } = values;
      const request = given({
        ...files,
        bcc,
        cc,
        inReplyTo: id === undefined ? undefined : given({ id, mailbox: values.mailbox }),
        subject,
        to,
      });
      return ok([
        (client, account) => client.draft({ ...request, account } as DraftRequest),
        values.account,
      ]);
    }
    default:
      return fail("invalid", `Unknown command: ${command}. Run \`email --help\`.`);
  }
}

async function run(command: string, args: readonly string[]): Promise<Result<unknown>> {
  if (command === "setup" || command === "accounts") {
    const extra = none(options(args, {}).positionals);
    if (!extra.ok) return extra;
    if (command === "setup") {
      const installed = await installHimalaya(defaultPaths().data);
      return installed.ok ? ok({ himalaya: installed.value }) : installed;
    }
    const client = await openEmail();
    return client.ok ? ok({ accounts: client.value.accounts }) : client;
  }
  const planned = await plan(command, args);
  if (!planned.ok) return planned;
  const [work, wanted] = planned.value;
  const client = await openEmail();
  if (!client.ok) return client;
  const account = pick(client.value, wanted);
  return account.ok ? await work(client.value, account.value) : account;
}

/** Mail is written by strangers: keep its control and direction codes out of the terminal. */
function plain(value: string): string {
  return value.replace(/(?![\t\n])[\p{Cc}\p{Bidi_Control}]/gu, "");
}

/** Readable text, as indented "name: value" lines in the order the result has them. */
function human(value: unknown, indent = ""): string {
  if (Array.isArray(value)) {
    if (value.length === 0) return " none";
    return value
      .map((item) => `\n${indent}-${human(item, `${indent}  `).replace(/^\n\s*/, " ")}`)
      .join("");
  }
  if (typeof value === "object" && value !== null)
    return Object.entries(value)
      .map(([name, item]) => `\n${indent}${name}:${human(item, `${indent}  `)}`)
      .join("");
  if (value === null || value === "") return " none";
  const written = plain(String(value));
  return written.includes("\n") ? `\n${written.replace(/^/gm, `${indent}  `)}` : ` ${written}`;
}

async function main(args: readonly string[]): Promise<void> {
  const [command, ...rest] = args;
  const options = args.includes("--") ? args.slice(0, args.indexOf("--")) : args;
  if (command === undefined || options.includes("--help")) {
    process.stdout.write(`${help}\n`);
    if (command === undefined) process.exitCode = 2;
    return;
  }
  const json = options.includes("--json");
  let result: Result<unknown>;
  try {
    result = command.startsWith("-")
      ? fail("invalid", "Put the command first. Run `email --help`.")
      : await run(command, rest);
  } catch (error) {
    const usage =
      error instanceof TypeError &&
      "code" in error &&
      String(error.code).startsWith("ERR_PARSE_ARGS_");
    if (!usage) throw error;
    result = fail("invalid", error.message);
  }
  if (result.ok) {
    const output = json ? JSON.stringify(result.value) : human(result.value).trimStart();
    process.stdout.write(`${output}\n`);
    return;
  }
  const { code, message } = result.error;
  process.exitCode = exits[code];
  if (json) process.stdout.write(`${JSON.stringify({ error: { code, message } })}\n`);
  else process.stderr.write(`${plain(message)}\n`);
}

await main(process.argv.slice(2));
