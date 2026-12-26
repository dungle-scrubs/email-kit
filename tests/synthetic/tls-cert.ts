/**
 * Test-only: a throwaway self-signed certificate for an address, made
 * with openssl in a temporary folder for each test run. It holds no
 * real secret and is never written into the repository.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface TestCertificate {
  readonly cert: string;
  readonly key: string;
}

/** For `address` (default 127.0.0.1), so a test can name another host. */
export function selfSignedCertificate(address = "127.0.0.1"): TestCertificate {
  const folder = mkdtempSync(join(tmpdir(), "email-smtp-tls-"));
  try {
    const key = join(folder, "key.pem");
    const cert = join(folder, "cert.pem");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-keyout",
        key,
        "-out",
        cert,
        "-days",
        "1",
        "-subj",
        "/CN=synthetic-smtp",
        "-addext",
        `subjectAltName=IP:${address}`,
      ],
      { stdio: "ignore" },
    );
    return { cert: readFileSync(cert, "utf8"), key: readFileSync(key, "utf8") };
  } finally {
    rmSync(folder, { force: true, recursive: true });
  }
}
