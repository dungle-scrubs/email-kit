/**
 * not-set-up: the settings, the pinned Himalaya or a credential is missing.
 * not-found: no such account, mailbox or message.
 * invalid: the request itself is wrong; nothing was done.
 * failed: the provider refused or did not answer; nothing was changed.
 * unclear: a write may have happened, in whole or in part. Check before trying again.
 */
export type EmailErrorCode = "failed" | "invalid" | "not-found" | "not-set-up" | "unclear";

export class EmailError extends Error {
  readonly code: EmailErrorCode;

  constructor(code: EmailErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = "EmailError";
  }
}

export type Result<TValue> =
  | { readonly ok: true; readonly value: TValue }
  | { readonly error: EmailError; readonly ok: false };

export function ok<TValue>(value: TValue): Result<TValue> {
  return { ok: true, value };
}

export function fail(code: EmailErrorCode, message: string): Result<never> {
  return { error: new EmailError(code, message), ok: false };
}
