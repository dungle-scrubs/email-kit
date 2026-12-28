import { randomUUID } from "node:crypto";
import { access } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import { writeHimalayaConfig } from "../himalaya/config.ts";
import { Credentials } from "../himalaya/credential.ts";
import type { Envelope, HimalayaMessage } from "../himalaya/index.ts";
import { Himalaya } from "../himalaya/index.ts";
import { himalayaPath } from "../himalaya/install.ts";
import type { Result } from "../result.ts";
import { fail, ok } from "../result.ts";
import { withoutQuotedTail } from "../rules/quote.ts";
import type { Address } from "../rules/reply.ts";
import { replyRecipients, replyReferences, replySubject } from "../rules/reply.ts";
import type { Thread } from "../rules/thread.ts";
import { groupThreads } from "../rules/thread.ts";
import type { Account, Paths, Settings } from "../settings.ts";
import { defaultPaths, readSettings } from "../settings.ts";
import { Attempts } from "./attempts.ts";
import { compose } from "./compose.ts";

export { installHimalaya } from "../himalaya/install.ts";
export type { EmailErrorCode, Result } from "../result.ts";
export { EmailError } from "../result.ts";
export type { Address } from "../rules/reply.ts";
export type { Thread } from "../rules/thread.ts";
export type { Paths } from "../settings.ts";
export { defaultPaths } from "../settings.ts";

export interface Mailbox {
  readonly id: string;
  readonly name: string;
  /** What the mailbox is for, such as inbox, sent, drafts or trash. */
  readonly role: string | null;
}

export interface Summary {
  readonly answered: boolean;
  readonly date: string | null;
  readonly draft: boolean;
  readonly from: readonly Address[];
  readonly id: string;
  readonly inReplyTo: readonly string[];
  readonly mailbox: Mailbox;
  readonly messageId: string | null;
  readonly subject: string;
  readonly to: readonly Address[];
  readonly unread: boolean;
}

export interface Message extends Omit<Summary, "mailbox"> {
  readonly attachments: readonly {
    /** Names this file to `attachment`. It belongs to this message only. */
    readonly id: string;
    /** Shown inside the HTML, such as a logo in a signature. */
    readonly inline: boolean;
    readonly name: string | null;
    readonly size: number;
    readonly type: string;
  }[];
  /** Set when a machine wrote the message, such as an out-of-office reply. */
  readonly automatic: boolean;
  readonly bcc: readonly Address[];
  readonly cc: readonly Address[];
  /** Untrusted. Clean it before showing it. */
  readonly html: string | null;
  readonly references: readonly string[];
  readonly replyTo: readonly Address[];
  readonly text: string | null;
  /** The text without the earlier mail quoted below it. */
  readonly textWithoutQuote: string | null;
}

export interface FoundMessage extends Message {
  readonly mailbox: Mailbox;
  /** When the server took the message in, by its own clock. Fastmail only. */
  readonly receivedAt: string | null;
}

export interface Found {
  /** False when more messages match, or some could not be read. */
  readonly complete: boolean;
  readonly messages: readonly Summary[];
}

export interface Conversations {
  readonly complete: boolean;
  readonly threads: readonly Thread<FoundMessage>[];
}

/** A file from a message. The sender chose all of it, the name and type included. */
export interface AttachedFile {
  readonly content: Buffer;
  readonly name: string | null;
  readonly type: string;
}

export interface SavedDraft {
  readonly id: string | null;
  readonly messageId: string;
  readonly subject: string;
  readonly to: readonly string[];
}

export interface Sent {
  /** False when the message went out but could not be moved out of Drafts. */
  readonly filed: boolean;
  readonly id: string;
}

const day = z.iso.date();
const term = z.string().trim().min(1).max(500);
const search = z.strictObject({
  account: z.string(),
  from: term.optional(),
  limit: z.int().min(1).max(200).default(50),
  /** A mailbox name, role or id. Every mailbox but trash and junk when left out. */
  mailbox: term.optional(),
  since: day.optional(),
  subject: term.optional(),
  text: term.optional(),
  to: term.optional(),
  unread: z.boolean().optional(),
  until: day.optional(),
  /** An address in From, To, Cc or Bcc. */
  with: term.optional(),
});
const located = { account: z.string(), mailbox: term.default("inbox") };
const read = z.strictObject({ account: z.string(), id: term, mailbox: term.optional() });
const markRead = z.strictObject({ ...located, ids: z.array(term).min(1).max(200) });
const conversations = z.strictObject({
  account: z.string(),
  address: z.email(),
  limit: z.int().min(1).max(200).default(50),
});
const attachment = z.strictObject({ ...read.shape, attachmentId: term });
const send = z.strictObject({ account: z.string(), id: term });
const discard = send;
const recipients = z.array(z.email()).max(50);
/** Fastmail refuses a message over 50 MB, and encoding makes a file a third larger. */
const attachmentLimit = 25_000_000;
const file = z.strictObject({
  content: z.instanceof(Uint8Array),
  /** A name only, so it cannot point at another folder or add a header. */
  name: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(/^[^/\\\p{Cc}]+$/u, "Use a file name without slashes or control characters"),
  type: z
    .string()
    .max(127)
    .regex(/^[a-z0-9][\w.+-]*\/[a-z0-9][\w.+-]*$/i, "Use a type such as application/pdf"),
});
const content = {
  account: z.string(),
  attachments: z
    .array(file)
    .max(20)
    .refine(
      (files) =>
        files.reduce((sum, { content: bytes }) => sum + bytes.length, 0) <= attachmentLimit,
      "Attachments can hold 25 MB in all",
    )
    .default([]),
  bcc: recipients.default([]),
  cc: recipients.default([]),
  html: z.string().min(1).optional(),
  text: z.string().min(1),
};
const line = z
  .string()
  .max(998)
  .regex(/^[^\r\n]*$/, "Use one line");
const draft = z.union([
  z.strictObject({ ...content, subject: line.min(1), to: recipients.min(1) }),
  z.strictObject({
    ...content,
    inReplyTo: z.strictObject({ id: term, mailbox: term.optional() }),
    subject: line.min(1).optional(),
    to: recipients.min(1).optional(),
  }),
]);

export type SearchRequest = z.input<typeof search>;
export type ReadRequest = z.input<typeof read>;
export type MarkReadRequest = z.input<typeof markRead>;
export type ConversationsRequest = z.input<typeof conversations>;
export type DraftRequest = z.input<typeof draft>;
export type AttachmentRequest = z.input<typeof attachment>;
export type SendRequest = z.input<typeof send>;
export type DiscardRequest = z.input<typeof discard>;

export interface EmailClient {
  readonly accounts: readonly { readonly address: string; readonly name: string }[];
  /** The bytes of one attachment. Nothing is written to disk. */
  readonly attachment: (request: AttachmentRequest) => Promise<Result<AttachedFile>>;
  /** Sign in to the account and report whether the server accepted it. */
  readonly check: (account: string) => Promise<Result<undefined>>;
  /** Every thread that involves an address, with each message in full. */
  readonly conversations: (request: ConversationsRequest) => Promise<Result<Conversations>>;
  /** Save a draft in the account's Drafts mailbox. Nothing is sent. */
  readonly draft: (request: DraftRequest) => Promise<Result<SavedDraft>>;
  /** Move an unsent draft to Trash. Any other message is refused. */
  readonly discard: (request: DiscardRequest) => Promise<Result<undefined>>;
  readonly markRead: (request: MarkReadRequest) => Promise<Result<undefined>>;
  /** Reading leaves the message unread. Without a mailbox, Fastmail finds it by ID. */
  readonly read: (request: ReadRequest) => Promise<Result<Message>>;
  readonly search: (request: SearchRequest) => Promise<Result<Found>>;
  /**
   * Send a saved draft, exactly as it is. A draft is submitted at most once,
   * ever: asking again reports what became of the first attempt. Fastmail only,
   * and only with a `sendCredential`.
   * failed: nothing was sent. After a refusal the draft may be sent later. After
   * a cancellation at Fastmail it takes a new draft. The message says which.
   * unclear: it may have been sent. Look in Sent; this draft is never tried again.
   */
  readonly send: (request: SendRequest) => Promise<Result<Sent>>;
}

function parse<TOutput>(schema: z.ZodType<TOutput>, value: unknown): Result<TOutput> {
  const parsed = schema.safeParse(value);
  return parsed.success ? ok(parsed.data) : fail("invalid", z.prettifyError(parsed.error));
}

/** Quoted, so nothing a caller types is read as search syntax. */
function query(request: z.output<typeof search>): Result<readonly string[]> {
  const terms = Object.entries({
    from: request.from,
    subject: request.subject,
    to: request.to,
    with: request.with,
  }).flatMap(([field, value]) => (value === undefined ? [] : [{ field: `${field}:`, value }]));
  if (request.text !== undefined) terms.push({ field: "", value: request.text });
  if (terms.some(({ value }) => /["\\\p{Cc}]/u.test(value)))
    return fail("invalid", "Search text cannot hold quotes, backslashes or control characters.");
  const parts = terms.map(({ field, value }) => `${field}"${value}"`);
  if (request.unread !== undefined) parts.push(request.unread ? "is:unread" : "is:read");
  if (request.since !== undefined || request.until !== undefined)
    parts.push(`date:${request.since ?? ""}..${request.until ?? ""}`);
  return ok(parts);
}

function flags(envelope: Envelope): Pick<Summary, "answered" | "draft" | "unread"> {
  const set = new Set(envelope.flags.map((flag) => flag.iana));
  return { answered: set.has("answered"), draft: set.has("draft"), unread: !set.has("seen") };
}

function summary(envelope: Envelope, mailbox: Mailbox): Summary {
  const { date, from, id, inReplyTo, messageId, to } = envelope;
  const subject = envelope.subject ?? "";
  return { ...flags(envelope), date, from, id, inReplyTo, mailbox, messageId, subject, to };
}

function full(message: HimalayaMessage): Message {
  const { date, from, headers, html, id, inReplyTo, messageId, parts, text, to } = message;
  return {
    ...flags(message),
    attachments: parts
      .filter((part) => part.role !== "body")
      .map((part) => ({
        id: part.id,
        inline: part.role === "inline",
        name: part.filename,
        size: part.size,
        type: part.mime,
      })),
    automatic: headers.autoSubmitted !== null && !/^\s*no\b/i.test(headers.autoSubmitted),
    bcc: headers.bcc,
    cc: headers.cc,
    date,
    from,
    html,
    id,
    inReplyTo,
    messageId,
    references: headers.references,
    replyTo: headers.replyTo,
    subject: message.subject ?? "",
    text,
    textWithoutQuote: text === null ? null : withoutQuotedTail(text),
    to,
  };
}

function time(message: { readonly date: string | null }): number {
  return message.date === null ? 0 : Date.parse(message.date);
}

function arrival(message: Pick<FoundMessage, "date" | "receivedAt">): number {
  return time(message.receivedAt === null ? message : { date: message.receivedAt });
}

/** Works through the items a few at a time, and stops soon after one fails. */
async function eachOf<TItem, TOutput>(
  items: readonly TItem[],
  work: (item: TItem) => Promise<Result<TOutput>>,
): Promise<Result<readonly TOutput[]>> {
  const outputs: TOutput[] = [];
  for (let start = 0; start < items.length; start += 4) {
    const results = await Promise.all(items.slice(start, start + 4).map(work));
    for (const result of results) {
      if (!result.ok) return result;
      outputs.push(result.value);
    }
  }
  return ok(outputs);
}

interface Parts {
  readonly attempts: Attempts;
  readonly himalaya: Himalaya;
  /** Holds only the keys that may submit mail. */
  readonly sender: Himalaya;
  readonly settings: Settings;
  readonly settleMs: number;
}

class Client implements EmailClient {
  readonly #attempts: Attempts;
  readonly #himalaya: Himalaya;
  readonly #sender: Himalaya;
  /** Sends still waiting for Fastmail, so a second ask gets the first one's answer. */
  readonly #sending = new Map<string, Promise<Result<Sent>>>();
  readonly #settings: Settings;
  readonly #settleMs: number;

  constructor({ attempts, himalaya, sender, settings, settleMs }: Parts) {
    this.#attempts = attempts;
    this.#himalaya = himalaya;
    this.#sender = sender;
    this.#settings = settings;
    this.#settleMs = settleMs;
  }

  get accounts(): EmailClient["accounts"] {
    return Object.entries(this.#settings.accounts).map(([name, { address }]) => ({
      address,
      name,
    }));
  }

  #account(name: string): Result<Account> {
    const account = Object.hasOwn(this.#settings.accounts, name)
      ? this.#settings.accounts[name]
      : undefined;
    return account ? ok(account) : fail("not-found", `No account is named ${name}.`);
  }

  async check(name: string): Promise<Result<undefined>> {
    const account = this.#account(name);
    return account.ok ? await this.#himalaya.check(name) : account;
  }

  async search(input: SearchRequest): Promise<Result<Found>> {
    const request = parse(search, input);
    if (!request.ok) return request;
    const { account: name, limit, mailbox: wanted } = request.value;
    const account = this.#account(name);
    if (!account.ok) return account;
    const terms = query(request.value);
    if (!terms.ok) return terms;
    const listed = await this.#himalaya.mailboxes(name);
    if (!listed.ok) return listed;
    const mailboxes = listed.value.mailboxes.filter((mailbox) =>
      wanted === undefined
        ? mailbox.role !== "trash" && mailbox.role !== "junk"
        : [mailbox.id, mailbox.name, mailbox.role].some(
            (value) => value?.toLowerCase() === wanted.toLowerCase(),
          ),
    );
    if (wanted !== undefined && mailboxes.length === 0)
      return fail("not-found", `No mailbox is named ${wanted}.`);
    const pages = await eachOf(mailboxes, async (mailbox) => {
      const page = await this.#himalaya.search(name, mailbox.id, terms.value, limit);
      return page.ok ? ok({ ...page.value, mailbox }) : page;
    });
    if (!pages.ok) return pages;
    const messages = pages.value
      .flatMap(({ envelopes, mailbox }) => envelopes.map((entry) => summary(entry, mailbox)))
      .sort((a, b) => time(b) - time(a));
    // At Fastmail one message can sit in several mailboxes under the same ID.
    const seen = new Set<string>();
    const unique =
      account.value.provider === "fastmail"
        ? messages.filter(({ id }) => !seen.has(id) && seen.add(id))
        : messages;
    return ok({
      complete:
        listed.value.errors.length === 0 &&
        unique.length <= limit &&
        pages.value.every((page) => page.nextPage === null && page.errors.length === 0),
      messages: unique.slice(0, limit),
    });
  }

  async read(input: ReadRequest): Promise<Result<Message>> {
    const request = parse(read, input);
    if (!request.ok) return request;
    const place = await this.#place(request.value);
    if (!place.ok) return place;
    const { account, id } = request.value;
    const message = await this.#himalaya.read(account, place.value, id);
    return message.ok ? ok(full(message.value)) : message;
  }

  /** The mailbox to read from. Without one given, Fastmail finds it by ID. */
  async #place({ account: name, id, mailbox }: z.output<typeof read>): Promise<Result<string>> {
    const account = this.#account(name);
    if (!account.ok) return account;
    if (mailbox !== undefined || account.value.provider !== "fastmail")
      return ok(mailbox ?? "inbox");
    const arrivals = await this.#himalaya.arrivals(name, [id]);
    if (!arrivals.ok) return arrivals;
    return ok(Object.keys(arrivals.value[0]?.mailboxIds ?? {})[0] ?? "inbox");
  }

  async attachment(input: AttachmentRequest): Promise<Result<AttachedFile>> {
    const request = parse(attachment, input);
    if (!request.ok) return request;
    const { account, attachmentId, id, mailbox } = request.value;
    const place = await this.#place({ account, id, mailbox });
    if (!place.ok) return place;
    // Himalaya reads any part it is given. Only the files are offered here.
    const message = await this.#himalaya.read(account, place.value, id);
    if (!message.ok) return message;
    if (!message.value.parts.some((part) => part.id === attachmentId && part.role !== "body"))
      return fail("not-found", "That message has no such attachment.");
    const part = await this.#himalaya.part(account, place.value, id, attachmentId);
    if (!part.ok) return part;
    const { data, filename, mime } = part.value;
    return ok({ content: Buffer.from(data, "base64"), name: filename, type: mime });
  }

  async conversations(input: ConversationsRequest): Promise<Result<Conversations>> {
    const request = parse(conversations, input);
    if (!request.ok) return request;
    const { account, address, limit } = request.value;
    const found = await this.search({ account, limit, with: address });
    if (!found.ok) return found;
    const settings = this.#account(account);
    if (!settings.ok) return settings;
    const fastmail = settings.value.provider === "fastmail";
    const [messages, arrived] = await Promise.all([
      eachOf(found.value.messages, async ({ id, mailbox }) => {
        const message = await this.read({ account, id, mailbox: mailbox.id });
        return message.ok ? ok({ ...message.value, mailbox }) : message;
      }),
      fastmail && found.value.messages.length > 0
        ? this.#arrived(account, found.value.messages)
        : ok(null),
    ]);
    if (!messages.ok) return messages;
    if (!arrived.ok) return arrived;
    const oldestFirst = messages.value
      .map((message) => ({
        ...message,
        receivedAt: arrived.value?.receivedAt.get(message.id) ?? null,
      }))
      .toSorted((a, b) => arrival(a) - arrival(b));
    const threads =
      arrived.value === null
        ? groupThreads(oldestFirst)
        : arrived.value.threads.map(({ emailIds }) => ({
            messages: oldestFirst.filter(({ id }) => emailIds.includes(id)),
            missing: emailIds.filter((id) => !arrived.value?.receivedAt.has(id)),
          }));
    const latest = (thread: Thread<FoundMessage>): number =>
      Math.max(...thread.messages.map(arrival));
    return ok({
      complete: found.value.complete,
      threads: threads.toSorted((a, b) => latest(b) - latest(a)),
    });
  }

  async #arrived(account: string, messages: readonly Summary[]) {
    const arrivals = await this.#himalaya.arrivals(
      account,
      messages.map(({ id }) => id),
    );
    if (!arrivals.ok) return arrivals;
    const threads = await this.#himalaya.threads(account, [
      ...new Set(arrivals.value.map(({ threadId }) => threadId)),
    ]);
    if (!threads.ok) return threads;
    const receivedAt = new Map(arrivals.value.map((entry) => [entry.id, entry.receivedAt]));
    return ok({ receivedAt, threads: threads.value });
  }

  async draft(input: DraftRequest): Promise<Result<SavedDraft>> {
    const request = parse(draft, input);
    if (!request.ok) return request;
    const { account: name, attachments, bcc, cc, html, text } = request.value;
    const account = this.#account(name);
    if (!account.ok) return account;
    const { address } = account.value;
    let { subject, to } = request.value;
    let references: readonly string[] = [];
    if ("inReplyTo" in request.value) {
      const source = await this.read({ account: name, ...request.value.inReplyTo });
      if (!source.ok) return source;
      references = replyReferences(source.value);
      if (references.length === 0)
        return fail(
          "invalid",
          "That message has no Message-ID, so a reply cannot join its thread.",
        );
      subject ??= replySubject(source.value.subject);
      to ??= replyRecipients(source.value, address).map((recipient) => recipient.email);
    }
    const envelope = parse(z.object({ subject: line.min(1), to: recipients.min(1) }), {
      subject,
      to,
    });
    if (!envelope.ok) return envelope;
    const messageId = `${randomUUID()}@${address.split("@")[1]}`;
    const raw = await compose({
      attachments,
      bcc,
      cc,
      from: { email: address, name: account.value.name ?? null },
      html: html ?? null,
      messageId,
      references,
      subject: envelope.value.subject,
      text,
      to: envelope.value.to,
    });
    const saved = await this.#himalaya.addDraft(name, raw);
    if (saved.ok) return ok({ id: saved.value.id, messageId, ...envelope.value });
    if (saved.error.code !== "unclear") return saved;
    // The save may have worked and only its answer got lost. Look before reporting.
    const kept = await this.#himalaya.search(name, "drafts", [`mid:"${messageId}"`], 1);
    const id = kept.ok ? kept.value.envelopes[0]?.id : undefined;
    return id === undefined
      ? fail(
          "unclear",
          `The draft may or may not be saved. Look in Drafts for "${envelope.value.subject}" before trying again. ${saved.error.message}`,
        )
      : ok({ id, messageId, ...envelope.value });
  }

  async discard(input: DiscardRequest): Promise<Result<undefined>> {
    const request = parse(discard, input);
    if (!request.ok) return request;
    const { account, id } = request.value;
    const message = await this.read({ account, id, mailbox: "drafts" });
    if (!message.ok) return message;
    return message.value.draft
      ? await this.#himalaya.discardDraft(account, id)
      : fail("invalid", "That message is not a draft. It was left where it is.");
  }

  async send(input: SendRequest): Promise<Result<Sent>> {
    const request = parse(send, input);
    if (!request.ok) return request;
    const { account: name, id } = request.value;
    const account = this.#account(name);
    if (!account.ok) return account;
    if (account.value.provider !== "fastmail" || account.value.sendCredential === undefined)
      return fail("not-set-up", `${name} has no key that may send. Nothing was sent.`);
    const { address } = account.value;
    // By address, as the attempts are: two names can stand for one mailbox.
    const key = JSON.stringify([address.toLowerCase(), id]);
    const underway = this.#sending.get(key);
    if (underway) return await underway;
    const sending = this.#sendOnce(name, address, id);
    this.#sending.set(key, sending);
    try {
      return await sending;
    } finally {
      this.#sending.delete(key);
    }
  }

  async #sendOnce(name: string, address: string, id: string): Promise<Result<Sent>> {
    const earlier = await this.#attempts.started(address, id);
    if (earlier !== null) return await this.#settle(name, address, id, earlier);

    const message = await this.read({ account: name, id });
    if (!message.ok) return message;
    const { bcc, cc, draft: unsent, from, to } = message.value;
    if (!unsent) return fail("invalid", "That message is not a draft. Nothing was sent.");
    if (from.length !== 1 || from[0]?.email.toLowerCase() !== address.toLowerCase())
      return fail("invalid", `That draft is not from ${address}. Nothing was sent.`);
    if (to.length + cc.length + bcc.length === 0)
      return fail("invalid", "That draft has no recipient. Nothing was sent.");
    const identities = await this.#sender.identities(name);
    if (!identities.ok) return identities;
    const identity = identities.value.find(
      ({ email }) => email.toLowerCase() === address.toLowerCase(),
    );
    if (!identity) return fail("invalid", `Fastmail has no identity for ${address}.`);

    const startedAt = new Date();
    if (!(await this.#attempts.begin(address, id, startedAt)))
      return await this.#settle(name, address, id, startedAt);
    const submitted = await this.#sender.submit(name, identity.id, id);
    if (submitted.ok) return await this.#filed(name, id);
    if (submitted.error.code !== "unclear") {
      await this.#attempts.release(address, id);
      return fail("failed", `Nothing was sent. ${submitted.error.message}`);
    }
    return await this.#settle(name, address, id, startedAt);
  }

  /** Fastmail's own list of what it sent decides an attempt whose answer was lost. */
  async #settle(name: string, address: string, id: string, startedAt: Date): Promise<Result<Sent>> {
    // The two clocks may differ by a few minutes.
    const since = new Date(Math.max(0, startedAt.getTime() - 600_000));
    for (let look = 0; look < 4; look++) {
      if (look > 0) await setTimeout(this.#settleMs * look);
      const listed = await this.#sender.submissions(name, since);
      const found = listed.ok ? listed.value.filter(({ emailId }) => emailId === id) : [];
      if (found.some(({ undoStatus }) => undoStatus !== "canceled"))
        return await this.#filed(name, id);
      if (found.length > 0)
        return fail(
          "failed",
          "The send was canceled at Fastmail. Nothing was sent. Save a new draft to send it.",
        );
    }
    // Only a refusal gives up the claim, so another caller's attempt was refused.
    if ((await this.#attempts.started(address, id)) === null)
      return fail("failed", "Fastmail refused the draft. Nothing was sent.");
    return fail(
      "unclear",
      "The message may or may not have been sent, and it will not be sent again. Look in Sent.",
    );
  }

  async #filed(name: string, id: string): Promise<Result<Sent>> {
    const now = await this.read({ account: name, id });
    if (now.ok && !now.value.draft) return ok({ filed: true, id });
    const filed = await this.#himalaya.fileSent(name, id);
    return ok({ filed: filed.ok, id });
  }

  async markRead(input: MarkReadRequest): Promise<Result<undefined>> {
    const request = parse(markRead, input);
    if (!request.ok) return request;
    const { account: name, ids, mailbox } = request.value;
    const account = this.#account(name);
    return account.ok ? await this.#himalaya.markRead(name, mailbox, ids) : account;
  }
}

/** The same accounts with the key that may send in place of the everyday one. */
function senders(settings: Settings): Settings {
  const accounts = Object.entries(settings.accounts).flatMap(([name, account]) =>
    account.provider === "fastmail" && account.sendCredential !== undefined
      ? [[name, { ...account, credential: account.sendCredential }] as const]
      : [],
  );
  return { accounts: Object.fromEntries(accounts) };
}

/** Open the accounts in the settings file. Nothing connects until a call needs it. */
export async function openEmail(
  options: {
    readonly paths?: Paths;
    /** The first pause before looking again whether a message was sent. */
    readonly settleMs?: number;
    readonly timeoutMs?: number;
  } = {},
): Promise<Result<EmailClient>> {
  const paths = options.paths ?? defaultPaths();
  const settings = await readSettings(paths.config);
  if (!settings.ok) return settings;
  const program = himalayaPath(paths.data);
  try {
    await access(program);
  } catch {
    return fail("not-set-up", "Himalaya is not installed. Run `email setup`.");
  }
  const config = await writeHimalayaConfig(settings.value, paths.state);
  const shared = { config, program, timeoutMs: options.timeoutMs ?? 60_000 };
  return ok(
    new Client({
      attempts: new Attempts(paths.state),
      himalaya: new Himalaya({ ...shared, credentials: new Credentials(settings.value) }),
      sender: new Himalaya({ ...shared, credentials: new Credentials(senders(settings.value)) }),
      settings: settings.value,
      settleMs: options.settleMs ?? 2000,
    }),
  );
}
