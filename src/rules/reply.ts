import type { Linked } from "./thread.ts";

export interface Address {
  readonly email: string;
  readonly name: string | null;
}

interface Addressed {
  readonly from: readonly Address[];
  readonly replyTo: readonly Address[];
  readonly to: readonly Address[];
}

/** Answer the sender, or the same recipients when the message was ours. */
export function replyRecipients(message: Addressed, own: string): readonly Address[] {
  if (message.from.some((sender) => sender.email.toLowerCase() === own.toLowerCase()))
    return message.to;
  return message.replyTo.length > 0 ? message.replyTo : message.from;
}

export function replySubject(subject: string): string {
  return /^\s*re\s*:/i.test(subject) ? subject : `Re: ${subject}`;
}

/** The References header of a reply, as RFC 5322 section 3.6.4 builds it. */
export function replyReferences(message: Linked): readonly string[] {
  if (message.messageId === null) return [];
  const parent =
    message.references.length > 0 || message.inReplyTo.length !== 1
      ? message.references
      : message.inReplyTo;
  return [...parent.filter((id) => id !== message.messageId), message.messageId];
}
