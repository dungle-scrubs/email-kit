/**
 * Pure MIME helpers: choosing a text part from a parsed body structure,
 * decoding its transfer encoding, and reducing it to a
 * whitespace-collapsed snippet. No IMAP or imapflow dependency.
 */

import { decodeHtmlEntities } from "./html-entities.ts";

/** The subset of a parsed body structure these helpers need. */
export interface MimeStructure {
  childNodes?: MimeStructure[];
  disposition?: string;
  encoding?: string;
  part?: string;
  size?: number;
  type: string;
}

export function isCalendarInvite(structure: MimeStructure | null, subject: string | null): boolean {
  if (
    /^(invitation:|updated invitation:|invitation updated:|new event:)/i.test(subject?.trim() ?? "")
  ) {
    return true;
  }
  if (structure === null) return false;
  const type = structure.type.toLowerCase();
  return (
    type === "text/calendar" ||
    type === "application/ics" ||
    (structure.childNodes?.some((child) => isCalendarInvite(child, null)) ?? false)
  );
}

export interface TextPart {
  readonly encoding: string | undefined;
  readonly id: string;
  readonly kind: "plain" | "html";
}

function walkTextParts(node: MimeStructure, path: readonly number[], found: TextPart[]): void {
  const children = node.childNodes;
  if (children && children.length > 0) {
    children.forEach((child, index) => {
      walkTextParts(child, [...path, index + 1], found);
    });
    return;
  }
  const type = node.type.toLowerCase();
  if (node.size === 0 || (type !== "text/plain" && type !== "text/html")) {
    return;
  }
  if (node.disposition && node.disposition.toLowerCase() === "attachment") {
    return;
  }
  const id = node.part || (path.length > 0 ? path.join(".") : "1");
  found.push({ encoding: node.encoding, id, kind: type === "text/plain" ? "plain" : "html" });
}

/** First non-empty, non-attachment plain part, falling back to HTML. */
export function pickTextPart(structure: MimeStructure): TextPart | null {
  const found: TextPart[] = [];
  walkTextParts(structure, [], found);
  if (found.length === 0) {
    return null;
  }
  return found.find((part) => part.kind === "plain") ?? found[0] ?? null;
}

/** The first plain and the first HTML text part, for the full-text fetch. */
export interface TextParts {
  readonly html: TextPart | null;
  readonly plain: TextPart | null;
}

/**
 * The first non-empty, non-attachment `text/plain` part and the first
 * `text/html` part, either possibly absent. The HTML part keeps the links
 * `htmlToText` would strip.
 */
export function pickTextParts(structure: MimeStructure | null): TextParts {
  if (structure === null) return { html: null, plain: null };
  const found: TextPart[] = [];
  walkTextParts(structure, [], found);
  return {
    html: found.find((part) => part.kind === "html") ?? null,
    plain: found.find((part) => part.kind === "plain") ?? null,
  };
}

/** The first calendar part (its id and transfer encoding). */
export interface CalendarPart {
  readonly encoding: string | undefined;
  readonly id: string;
}

function walkCalendarParts(
  node: MimeStructure,
  path: readonly number[],
  found: CalendarPart[],
): void {
  const type = node.type.toLowerCase();
  // Attachments included: invites ride
  // in as attached text/calendar or application/ics parts.
  if (type === "text/calendar" || type === "application/ics") {
    found.push({
      encoding: node.encoding,
      id: node.part || (path.length > 0 ? path.join(".") : "1"),
    });
    return;
  }
  for (const [index, child] of (node.childNodes ?? []).entries()) {
    walkCalendarParts(child, [...path, index + 1], found);
  }
}

/**
 * The first `text/calendar` or `application/ics` part in document
 * order, attachments included, or null when the message has none.
 */
export function pickCalendarPart(structure: MimeStructure | null): CalendarPart | null {
  if (structure === null) return null;
  const found: CalendarPart[] = [];
  walkCalendarParts(structure, [], found);
  return found[0] ?? null;
}

function decodeQuotedPrintable(input: Buffer): string {
  const out: number[] = [];
  const hex = (byte: number | undefined): number => {
    if (byte === undefined) {
      return -1;
    }
    if (byte >= 0x30 && byte <= 0x39) return byte - 0x30;
    if (byte >= 0x41 && byte <= 0x46) return byte - 0x41 + 10;
    if (byte >= 0x61 && byte <= 0x66) return byte - 0x61 + 10;
    return -1;
  };
  for (let i = 0; i < input.length; i += 1) {
    const byte = input[i] ?? 0;
    if (byte === 0x3d) {
      const h1 = hex(input[i + 1]);
      const h2 = hex(input[i + 2]);
      if (h1 >= 0 && h2 >= 0) {
        out.push(h1 * 16 + h2);
        i += 2;
        continue;
      }
      // Soft line break: "=" at end of line contributes nothing.
      let j = i + 1;
      if (input[j] === 0x0d) j += 1;
      if (input[j] === 0x0a) j += 1;
      if (j > i + 1 || i + 1 >= input.length) {
        i = j - 1;
        continue;
      }
    }
    out.push(byte);
  }
  return Buffer.from(out).toString("utf8");
}

/** Decodes one fetched part's content-transfer-encoding to text. */
export function decodePart(input: Buffer, encoding: string | undefined): string {
  const enc = (encoding ?? "").toLowerCase();
  if (enc === "base64") {
    const compact = input.toString("ascii").replace(/\s+/g, "");
    return Buffer.from(compact, "base64").toString("utf8");
  }
  if (enc === "quoted-printable") {
    return decodeQuotedPrintable(input);
  }
  return input.toString("utf8");
}

const htmlScriptStyleBlocks = /<(script|style)\b[^>]*(?:>|$)[\s\S]*?(?:<\/\1\s*>|$)/gi;
/**
 * A `<head>` block ends at `</head>` or at the first `<body`, never
 * at end of input: a truncated head must not swallow the body that
 * follows it. With neither terminator present the
 * block simply does not match and its content stays.
 */
const htmlHeadBlocks = /<head\b[^>]*>[\s\S]*?(?:<\/head\s*>|(?=<body\b))/gi;
const htmlComments = /<!--[\s\S]*?(?:-->|$)/g;

/**
 * Comments and the blocks that never carry readable text (script,
 * style, head), removed before text reading by `htmlToText`. A
 * truncated script or style still strips to end of input (anything
 * after an unclosed one is inside it); a truncated head does not.
 */
export function stripHtmlInert(html: string): string {
  return html
    .replace(htmlComments, " ")
    .replace(htmlScriptStyleBlocks, " ")
    .replace(htmlHeadBlocks, " ");
}

export function htmlToText(html: string): string {
  // The shared decoder never throws: an out-of-range or otherwise
  // invalid character reference stays as written (a message carrying
  // `&#1114112;` still renders, so one bad reference never sinks the
  // account's other candidates).
  return decodeHtmlEntities(
    stripHtmlInert(html)
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|tr|li|h[1-6])\s*>/gi, "\n")
      .replace(/<[^>]*>/g, " "),
  );
}

export const SNIPPET_MAX = 600;

/** Collapses whitespace and caps length. */
export function buildSnippet(text: string, max: number = SNIPPET_MAX): string {
  return text.replace(/\s+/g, " ").trim().slice(0, max);
}

/** "Name <a@b>" / "a@b" -> display form, or null when absent. */
export function formatAddress(
  address: { address?: string; name?: string } | undefined,
): string | null {
  if (!address?.address) {
    return null;
  }
  return address.name ? `${address.name} <${address.address}>` : address.address;
}

/** Every address of a header in display form, comma-joined; null when none has one. */
export function formatAddresses(
  addresses: readonly { address?: string; name?: string }[] | undefined,
): string | null {
  const formatted = (addresses ?? [])
    .map((address) => formatAddress(address))
    .filter((address): address is string => address !== null);
  return formatted.length === 0 ? null : formatted.join(", ");
}

/** Extracts the List-Id value from a fetched HEADER.FIELDS block. */
export function parseListId(headerBlock: string): string | null {
  const match = /^list-id:[ \t]*(.+)$/im.exec(headerBlock);
  return match?.[1] ? match[1].trim() : null;
}

export type AuthResult = "pass" | "fail" | "unknown";

/** The registrable part (last two labels) of an authserv-id. */
function authservDomain(result: string): string {
  const id = result.split(";")[0]?.trim().split(/\s+/)[0] ?? "";
  return id.toLowerCase().split(".").slice(-2).join(".");
}

/** Removes parenthesised comments, innermost first, until none remain. */
function stripComments(value: string): string {
  let previous = value;
  for (;;) {
    const next = previous.replace(/\([^()]*\)/g, "");
    if (next === previous) return next;
    previous = next;
  }
}

/**
 * Provider DMARC result and bulk signals from the fetched header block.
 *
 * The provider writes one contiguous block of Authentication-Results
 * headers above everything the sender controls: Received lines, then the
 * provider's block, then optionally more Received lines from upstream. The
 * provider run is therefore the FIRST contiguous sequence of
 * Authentication-Results headers; it ends at the first header that is
 * anything else, or at a result whose authserv domain differs from the
 * first one's. A same-domain header below a Received line is a forgery
 * relayed from upstream and is ignored.
 *
 * Inside the run, parenthesised comments are removed (a sender can put
 * `(helo=dmarc=pass)` in one), and only a `dmarc=` that starts a method
 * clause counts (not `smtp.mailfrom=dmarc=pass@evil.test`). Any fail wins;
 * pass needs at least one result and every result pass; otherwise unknown.
 */
export function parseSignals(headerBlock: string): { auth: AuthResult; bulk: boolean } {
  const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, " ");
  const run: string[] = [];
  let provider: string | null = null;
  for (const line of unfolded.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    const match = /^authentication-results:[ \t]*(.*)$/i.exec(line);
    if (match === null) {
      if (provider !== null) break;
      continue;
    }
    const result = match[1] ?? "";
    const domain = authservDomain(result);
    if (provider === null) provider = domain;
    else if (domain !== provider) break;
    run.push(result);
  }
  const dmarc = run.flatMap((result) =>
    [...stripComments(result).matchAll(/(?:^|;)\s*dmarc=([a-z]+)/gi)].map((m) =>
      (m[1] ?? "").toLowerCase(),
    ),
  );
  const auth: AuthResult = dmarc.includes("fail")
    ? "fail"
    : dmarc.length > 0 && dmarc.every((result) => result === "pass")
      ? "pass"
      : "unknown";
  const bulk =
    /^(list-unsubscribe|list-id):/im.test(unfolded) ||
    /^precedence:[ \t]*(bulk|list|junk)[ \t]*\r?$/im.test(unfolded);
  return { auth, bulk };
}
