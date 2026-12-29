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
 * updates and what a submission does to its message, each patch key with
 * its value when that value is `true` or `null`. What a call creates keeps
 * its property names alone. Nothing else: no header, address, subject or
 * body text.
 */
export type JmapCall =
  | {
      readonly kind: "method";
      readonly name: string;
      readonly args: readonly string[];
      /**
       * Ids in `ids`, `destroy` and `onSuccessDestroyEmail`, the keys of
       * `update`, `onSuccessUpdateEmail` and `create`, and the `emailId` of
       * each created submission.
       */
      readonly ids: readonly string[];
      /**
       * `[id, patch key, value]` for each `update` and `onSuccessUpdateEmail`
       * entry; `"other"` for any value but true or null.
       */
      readonly patch: readonly (readonly [string, string, true | null | "other"])[];
      /** `[creation id, its property names, sorted]` for each `create` entry. */
      readonly made: readonly (readonly [string, readonly string[]])[];
      /** The request the call went out in, counted from 1. Calls of one request share it. */
      readonly request: number;
    }
  | { readonly kind: "download" | "eventsource" | "upload" };

/** Hears every call a session makes, before it is sent. It must not throw. */
export type JmapCallSink = (call: JmapCall) => void;
