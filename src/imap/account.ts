/** An IMAP account and how to sign in to it. */
export interface ImapAccount {
  readonly host: string;
  /** Names the account in events, so it must not hold an address. */
  readonly name: string;
  /** Asked for the password once per connection, when it signs in. */
  readonly pass: { reveal(): string };
  readonly port: number;
  readonly secure: boolean;
  readonly user: string;
}

export type ImapEvent =
  | "examine"
  | "fetch-page"
  | "fetch-views"
  | "idle-arrival"
  | "idle-deadline"
  | "idle-start"
  | "imap-client-close"
  | "imap-client-error"
  | "session-close"
  | "session-open";

/** Told what a connection does. It never receives an address, a password or mail. It must not throw. */
export type OnImapEvent = (
  event: ImapEvent,
  account: string,
  fields?: Readonly<Record<string, boolean | number>>,
) => void;
