/**
 * The read-only JMAP session. It sends only `/get`, `/query` and
 * `/changes` methods, blob downloads and push requests; the interface has
 * no member that changes mail, and `findJmapReadOnlyViolation` checks the
 * record of what it sent (tests/jmap-read-session.test.ts).
 *
 * Unlike IMAP, reading a body over JMAP never marks a message read, so
 * this session needs no counterpart of BODY.PEEK.
 */

import {
  type AuthResult,
  buildSnippet,
  htmlToText,
  isCalendarInvite,
  type MimeStructure,
  parseListId,
  parseSignals,
} from "../mime/parts.ts";
import type { JmapAccount, JmapCallSink } from "./account.ts";
import { JmapError, type MethodResponse, openTransport, type Transport } from "./transport.ts";

export interface JmapMailbox {
  readonly id: string;
  readonly name: string;
  readonly parentId: string | null;
  /** The RFC 8621 role, lower case (inbox, archive, junk, sent, trash, drafts...), or null. */
  readonly role: string | null;
  readonly totalEmails: number;
  readonly unreadEmails: number;
}

/** What a list or a sorter needs to know about one message. */
export interface JmapEmailView {
  readonly auth: AuthResult;
  readonly bulk: boolean;
  readonly calendarInvite: boolean;
  readonly from: string | null;
  readonly id: string;
  readonly keywords: readonly string[];
  readonly listId: string | null;
  readonly mailboxIds: readonly string[];
  /** The Message-ID without angle brackets, or null when the header is missing or unparseable. */
  readonly messageId: string | null;
  /** The server's arrival time (ISO string). */
  readonly receivedAt: string;
  readonly senders: string | null;
  readonly size: number;
  readonly snippet: string;
  readonly subject: string | null;
  readonly to: string | null;
}

export type JmapChanges =
  | {
      readonly kind: "changes";
      readonly created: readonly string[];
      readonly destroyed: readonly string[];
      readonly newState: string;
      readonly updated: readonly string[];
    }
  /** The server cannot say what changed since that state: list everything again. */
  | { readonly kind: "reset"; readonly newState: string };

export interface JmapReadOnlySession {
  readonly accountId: string;
  /** Every mailbox, with its role and counts. */
  mailboxes(): Promise<readonly JmapMailbox[]>;
  /** The current state of the account's emails, for a later `emailChanges`. */
  emailState(): Promise<string>;
  /** The ids in one mailbox, newest first, one page at a time. */
  queryMailbox(
    mailboxId: string,
    page: { readonly position: number; readonly limit: number },
  ): Promise<{ readonly ids: readonly string[]; readonly total: number }>;
  /** Views of these ids; ids no longer present yield nothing. `snippetMax: 0` reads no body. */
  views(
    ids: readonly string[],
    options?: { readonly snippetMax?: number },
  ): Promise<readonly JmapEmailView[]>;
  /** The decoded text parts: plain capped at 64 KB, HTML at 256 KB; null for a missing part. */
  fullText(id: string): Promise<{ readonly html: string | null; readonly plain: string | null }>;
  /** The whole message as the server holds it; null when it is gone. */
  raw(id: string): Promise<Buffer | null>;
  /** The first calendar part's text, at most 256 KB; null when there is none. */
  calendarText(id: string): Promise<string | null>;
  /** What changed since `sinceState`, following every page; so many pages that listing again costs less is a reset. */
  emailChanges(sinceState: string): Promise<JmapChanges>;
  /**
   * Waits for the server to push a change, at most `deadlineMs`. A server that
   * says where things stand as the wait starts ends it as "changed" when that
   * differs from what this session last heard, so its first wait can end at once.
   * One wait at a time: a second one rejects.
   */
  waitForChange(bounds: { readonly deadlineMs: number }): Promise<"changed" | "deadline">;
  close(): Promise<void>;
}

const PLAIN_MAX = 64 * 1024;
const HTML_MAX = 256 * 1024;
const CALENDAR_MAX = 256 * 1024;
const CHANGES_PAGE = 500;
/** Past this many pages of changes a full re-list costs less. */
const CHANGES_PAGES_MAX = 100;
const GET_PAGE = 500;

interface BodyPart {
  readonly blobId?: string;
  readonly disposition?: string | null;
  readonly partId?: string | null;
  readonly size?: number;
  readonly subParts?: readonly BodyPart[] | null;
  readonly type: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function response(responses: readonly MethodResponse[], name: string): Record<string, unknown> {
  const found = responses.find(([n]) => n === name);
  if (found === undefined) throw new JmapError(`no ${name} response`);
  return found[1];
}

function list(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function trueKeys(value: unknown): string[] {
  return isRecord(value)
    ? Object.entries(value)
        .filter(([, v]) => v === true)
        .map(([k]) => k)
    : [];
}

function ids(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function addresses(value: unknown): string[] {
  return list(value).map((entry) => {
    const email = text(entry.email) ?? "";
    const name = text(entry.name);
    return name ? `${name} <${email}>` : email;
  });
}

function headerBlock(value: unknown): string {
  return list(value)
    .map((h) => `${text(h.name) ?? ""}:${text(h.value) ?? ""}`)
    .join("\r\n");
}

function toStructure(part: BodyPart): MimeStructure {
  const node: MimeStructure = { type: part.type };
  if (part.disposition) node.disposition = part.disposition;
  if (part.partId) node.part = part.partId;
  if (part.size !== undefined) node.size = part.size;
  if (part.subParts && part.subParts.length > 0) node.childNodes = part.subParts.map(toStructure);
  return node;
}

function asBodyPart(value: unknown): BodyPart | null {
  if (!isRecord(value) || typeof value.type !== "string") return null;
  const sub = Array.isArray(value.subParts)
    ? value.subParts.map(asBodyPart).filter((p): p is BodyPart => p !== null)
    : null;
  return {
    type: value.type,
    ...(typeof value.blobId === "string" ? { blobId: value.blobId } : {}),
    ...(typeof value.disposition === "string" ? { disposition: value.disposition } : {}),
    ...(typeof value.partId === "string" ? { partId: value.partId } : {}),
    ...(typeof value.size === "number" ? { size: value.size } : {}),
    subParts: sub,
  };
}

function findCalendar(part: BodyPart | null): BodyPart | null {
  if (part === null) return null;
  const type = part.type.toLowerCase();
  if ((type === "text/calendar" || type === "application/ics") && part.blobId) return part;
  for (const sub of part.subParts ?? []) {
    const found = findCalendar(sub);
    if (found) return found;
  }
  return null;
}

function bodyText(email: Record<string, unknown>, key: "htmlBody" | "textBody"): string | null {
  const values = isRecord(email.bodyValues) ? email.bodyValues : {};
  const parts = list(email[key])
    .map((p) => text(p.partId))
    .filter((id): id is string => id !== null);
  const found = parts
    .map((id) => (isRecord(values[id]) ? text(values[id].value) : null))
    .filter((v): v is string => v !== null);
  return found.length > 0 ? found.join("\n") : null;
}

function cap(value: string | null, max: number): string | null {
  return value === null ? null : value.slice(0, max);
}

const VIEW_PROPERTIES = [
  "id",
  "mailboxIds",
  "keywords",
  "receivedAt",
  "size",
  "messageId",
  "subject",
  "from",
  "to",
  "headers",
  "bodyStructure",
];

export async function openJmapReadOnly(
  account: JmapAccount,
  options: { readonly sink: JmapCallSink; readonly timeoutMs?: number },
): Promise<JmapReadOnlySession> {
  const transport: Transport = await openTransport(
    account,
    options.sink,
    options.timeoutMs ?? 30_000,
  );
  const accountId = transport.accountId;
  const getPage = Math.min(GET_PAGE, transport.maxObjectsInGet ?? GET_PAGE);

  const getEmails = async (
    ids: readonly string[],
    properties: readonly string[],
    extra: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>[]> => {
    const found: Record<string, unknown>[] = [];
    for (let i = 0; i < ids.length; i += getPage) {
      const responses = await transport.call([
        ["Email/get", { accountId, ids: ids.slice(i, i + getPage), properties, ...extra }, "g"],
      ]);
      found.push(...list(response(responses, "Email/get").list));
    }
    return found;
  };

  const emailState = async (): Promise<string> => {
    const responses = await transport.call([["Email/get", { accountId, ids: [] }, "s"]]);
    const state = text(response(responses, "Email/get").state);
    if (state === null) throw new JmapError("Email/get gave no state");
    return state;
  };

  return {
    accountId,
    async calendarText(id) {
      const [email] = await getEmails([id], ["id", "bodyStructure"]);
      const part = findCalendar(asBodyPart(email?.bodyStructure));
      if (part?.blobId === undefined) return null;
      const bytes = await transport.download(part.blobId, part.type);
      return bytes === null ? null : bytes.subarray(0, CALENDAR_MAX).toString("utf8");
    },
    async close() {
      transport.close();
    },
    async emailChanges(sinceState) {
      const created = new Set<string>();
      const updated = new Set<string>();
      const destroyed = new Set<string>();
      let state = sinceState;
      for (let pages = 1; ; pages += 1) {
        let responses: readonly MethodResponse[];
        try {
          responses = await transport.call([
            ["Email/changes", { accountId, maxChanges: CHANGES_PAGE, sinceState: state }, "c"],
          ]);
        } catch (error) {
          if (error instanceof JmapError && /cannotCalculateChanges/.test(error.message)) {
            return { kind: "reset", newState: await emailState() };
          }
          throw error;
        }
        const page = response(responses, "Email/changes");
        for (const id of ids(page.created)) created.add(id);
        for (const id of ids(page.updated)) if (!created.has(id)) updated.add(id);
        for (const id of ids(page.destroyed)) {
          created.delete(id);
          updated.delete(id);
          destroyed.add(id);
        }
        const before = state;
        state = text(page.newState) ?? state;
        if (page.hasMoreChanges !== true) break;
        if (state === before) throw new JmapError("Email/changes has more but does not move on");
        if (pages === CHANGES_PAGES_MAX) return { kind: "reset", newState: await emailState() };
      }
      return {
        created: [...created],
        destroyed: [...destroyed],
        kind: "changes",
        newState: state,
        updated: [...updated],
      };
    },
    emailState,
    async fullText(id) {
      const [email] = await getEmails([id], ["id", "textBody", "htmlBody", "bodyValues"], {
        fetchHTMLBodyValues: true,
        fetchTextBodyValues: true,
        maxBodyValueBytes: HTML_MAX,
      });
      if (email === undefined) return { html: null, plain: null };
      return {
        html: cap(bodyText(email, "htmlBody"), HTML_MAX),
        plain: cap(bodyText(email, "textBody"), PLAIN_MAX),
      };
    },
    async mailboxes() {
      const responses = await transport.call([["Mailbox/get", { accountId, ids: null }, "m"]]);
      return list(response(responses, "Mailbox/get").list).map((m) => ({
        id: text(m.id) ?? "",
        name: text(m.name) ?? "",
        parentId: text(m.parentId),
        role: text(m.role)?.toLowerCase() ?? null,
        totalEmails: typeof m.totalEmails === "number" ? m.totalEmails : 0,
        unreadEmails: typeof m.unreadEmails === "number" ? m.unreadEmails : 0,
      }));
    },
    async queryMailbox(mailboxId, page) {
      const responses = await transport.call([
        [
          "Email/query",
          {
            accountId,
            calculateTotal: true,
            filter: { inMailbox: mailboxId },
            limit: page.limit,
            position: page.position,
            sort: [{ isAscending: false, property: "receivedAt" }],
          },
          "q",
        ],
      ]);
      const result = response(responses, "Email/query");
      return {
        ids: ids(result.ids),
        total: typeof result.total === "number" ? result.total : 0,
      };
    },
    async raw(id) {
      const [email] = await getEmails([id], ["id", "blobId"]);
      const blobId = text(email?.blobId);
      return blobId === null ? null : transport.download(blobId, "message/rfc822");
    },
    async views(ids, viewOptions) {
      const snippetMax = viewOptions?.snippetMax ?? 600;
      const properties =
        snippetMax > 0
          ? [...VIEW_PROPERTIES, "textBody", "htmlBody", "bodyValues"]
          : VIEW_PROPERTIES;
      const extra =
        snippetMax > 0
          ? {
              fetchHTMLBodyValues: true,
              fetchTextBodyValues: true,
              maxBodyValueBytes: snippetMax * 4,
            }
          : {};
      const emails = await getEmails(ids, properties, extra);
      return emails.map((email): JmapEmailView => {
        const headers = headerBlock(email.headers);
        const signals = parseSignals(headers);
        const from = addresses(email.from);
        const subject = text(email.subject);
        const body = asBodyPart(email.bodyStructure);
        const plain = snippetMax > 0 ? bodyText(email, "textBody") : null;
        const html = snippetMax > 0 && plain === null ? bodyText(email, "htmlBody") : null;
        const snippetSource = plain ?? (html === null ? "" : htmlToText(html));
        const messageIds = Array.isArray(email.messageId) ? email.messageId : [];
        return {
          auth: signals.auth,
          bulk: signals.bulk,
          calendarInvite: isCalendarInvite(body === null ? null : toStructure(body), subject),
          from: from[0] ?? null,
          id: text(email.id) ?? "",
          keywords: trueKeys(email.keywords),
          listId: parseListId(headers),
          mailboxIds: trueKeys(email.mailboxIds),
          messageId: typeof messageIds[0] === "string" ? messageIds[0] : null,
          receivedAt: text(email.receivedAt) ?? "",
          senders: from.length > 0 ? from.join(", ") : null,
          size: typeof email.size === "number" ? email.size : 0,
          snippet: snippetMax > 0 ? buildSnippet(snippetSource, snippetMax) : "",
          subject,
          to: addresses(email.to).join(", ") || null,
        };
      });
    },
    async waitForChange(bounds) {
      const changed = await transport.events(
        ["Email", "Mailbox", "EmailDelivery"],
        bounds.deadlineMs,
      );
      return changed ? "changed" : "deadline";
    },
  };
}
