/**
 * The per-message digest record. These six fields are the complete record:
 * no content field exists, and `makeDigest` is the only constructor. It
 * copies named scalar fields individually (never a spread), filters flags
 * through the system-flag allowlist, and rejects invalid numbers, so a
 * foreign field or a message-content value cannot survive construction.
 */

export type SystemFlag = "\\Answered" | "\\Deleted" | "\\Draft" | "\\Flagged" | "\\Seen";

const systemFlags: readonly SystemFlag[] = [
  "\\Answered",
  "\\Deleted",
  "\\Draft",
  "\\Flagged",
  "\\Seen",
];

export interface Digest {
  readonly account: string;
  readonly flags: readonly SystemFlag[];
  readonly internalDate: string;
  readonly size: number;
  readonly uid: number;
  readonly uidvalidity: number;
}

export class DigestError extends Error {
  readonly code = "DIGEST_INVALID";

  constructor(reason: string) {
    super(`invalid digest: ${reason}`);
    this.name = "DigestError";
  }
}

const accountPattern = /^[a-z][a-z0-9-]*$/;
const uint32Max = 0xffff_ffff;

export interface DigestFields {
  account: string;
  flags: Iterable<string>;
  internalDate: Date;
  size: number;
  uid: number;
  uidvalidity: number;
}

function requirePositiveInteger(value: number, field: string, max: number): void {
  if (!Number.isSafeInteger(value) || value <= 0 || value > max) {
    throw new DigestError(`${field} must be an integer in 1..${max}`);
  }
}

export function makeDigest(fields: DigestFields): Digest {
  if (!accountPattern.test(fields.account)) {
    throw new DigestError("account must match the named-key shape");
  }
  requirePositiveInteger(fields.uid, "uid", uint32Max);
  requirePositiveInteger(fields.uidvalidity, "uidvalidity", uint32Max);
  if (!Number.isSafeInteger(fields.size) || fields.size < 0) {
    throw new DigestError("size must be a non-negative integer");
  }
  const time = fields.internalDate.getTime();
  if (!Number.isFinite(time)) {
    throw new DigestError("internalDate must be a finite Date");
  }
  const present = new Set<string>(fields.flags);
  const flags = systemFlags.filter((flag) => present.has(flag));
  return Object.freeze({
    account: fields.account,
    flags: Object.freeze(flags),
    internalDate: new Date(time).toISOString(),
    size: fields.size,
    uid: fields.uid,
    uidvalidity: fields.uidvalidity,
  });
}
