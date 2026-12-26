import MailComposer from "nodemailer/lib/mail-composer";
import type { Address } from "../rules/reply.ts";

export interface File {
  readonly content: Uint8Array;
  readonly name: string;
  readonly type: string;
}

export interface Composition {
  readonly attachments: readonly File[];
  readonly bcc: readonly string[];
  readonly cc: readonly string[];
  readonly from: Address;
  readonly html: string | null;
  readonly messageId: string;
  readonly references: readonly string[];
  readonly subject: string;
  readonly text: string;
  readonly to: readonly string[];
}

/** Build the raw message. Files and links named in it are never opened. */
export async function compose(message: Composition): Promise<Buffer> {
  const parent = message.references.at(-1);
  const node = new MailComposer({
    attachments: message.attachments.map(({ content, name, type }) => ({
      content: Buffer.from(content),
      contentDisposition: "attachment",
      contentType: type,
      filename: name,
    })),
    bcc: [...message.bcc],
    cc: [...message.cc],
    disableFileAccess: true,
    disableUrlAccess: true,
    from: { address: message.from.email, name: message.from.name ?? "" },
    ...(message.html === null ? {} : { html: message.html }),
    ...(parent === undefined
      ? {}
      : {
          inReplyTo: `<${parent}>`,
          references: message.references.map((id) => `<${id}>`),
        }),
    messageId: `<${message.messageId}>`,
    subject: message.subject,
    text: message.text,
    to: [...message.to],
  }).compile();
  // A draft has to keep its Bcc recipients, or sending it later would drop them.
  node.keepBcc = true;
  return await node.build();
}
