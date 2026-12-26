/** A Fastmail account reached over JMAP, and the token it signs in with. */
export interface JmapAccount {
  /** Names the account in events, so it must not hold an address. */
  readonly name: string;
  /** The JMAP session resource, e.g. https://api.fastmail.com/jmap/session. */
  readonly sessionUrl: string;
  /** Asked for the token on each request; the token is never stored elsewhere. */
  readonly token: { reveal(): string };
}

/**
 * One thing a session sent, as its job check reads it. A method call keeps
 * its name, its argument names, the record ids it names and, for `/set`
 * updates, each patch key with its value when that value is `true` or
 * `null`. Nothing else: no header, address, subject or body text.
 */
export type JmapCall =
  | {
      readonly kind: "method";
      readonly name: string;
      readonly args: readonly string[];
      /** Ids in `ids`, `destroy`, and the keys of `update` and `create`. */
      readonly ids: readonly string[];
      /** `[id, patch key, value]` for each `update` entry; `"other"` for any value but true or null. */
      readonly patch: readonly (readonly [string, string, true | null | "other"])[];
    }
  | { readonly kind: "download" | "eventsource" | "upload" };

/** Hears every call a session makes, before it is sent. It must not throw. */
export type JmapCallSink = (call: JmapCall) => void;
