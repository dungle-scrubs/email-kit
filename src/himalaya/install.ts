import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Result } from "../result.ts";
import { fail, ok } from "../result.ts";

const version = "3.0.0";
// SHA-256 of each release archive, as GitHub lists them for tag v3.0.0.
const archives: Readonly<Record<string, readonly [name: string, sha256: string]>> = {
  "darwin-arm64": [
    "himalaya.aarch64-darwin.tgz",
    "9668e824c7d518ce0db4f01a10aa2f6a8d6c631b03a4ad20c4aba58f19d85ccb",
  ],
  "linux-x64": [
    "himalaya.x86_64-linux.tgz",
    "508514408465f03578b36d2c57e7ad5bbcfd023193931d7524a3a36664a2128b",
  ],
};
const run = promisify(execFile);

export function himalayaPath(data: string): string {
  return join(data, `himalaya-${version}`, "himalaya");
}

/** Download the pinned release, and keep it only when its checksum matches. */
export async function installHimalaya(
  data: string,
  download: (url: string) => Promise<Response> = fetch,
): Promise<Result<string>> {
  const target = himalayaPath(data);
  try {
    await access(target);
    return ok(target);
  } catch {}
  const archive = archives[`${process.platform}-${process.arch}`];
  if (!archive)
    return fail("not-set-up", `No pinned Himalaya for ${process.platform}-${process.arch}.`);
  const [name, sha256] = archive;
  const url = `https://github.com/pimalaya/himalaya/releases/download/v${version}/${name}`;
  let bytes: Buffer;
  try {
    const response = await download(url);
    if (!response.ok) return fail("failed", `Himalaya download answered ${response.status}.`);
    bytes = Buffer.from(await response.arrayBuffer());
  } catch {
    return fail("failed", "Could not download Himalaya.");
  }
  if (createHash("sha256").update(bytes).digest("hex") !== sha256)
    return fail("failed", "The Himalaya download does not match its pinned checksum.");
  try {
    await mkdir(data, { mode: 0o700, recursive: true });
    const work = await mkdtemp(join(data, "install-"));
    try {
      await writeFile(join(work, name), bytes);
      await run("tar", ["-xzf", join(work, name), "-C", work, "himalaya"]);
      await mkdir(join(data, `himalaya-${version}`), { recursive: true });
      await rename(join(work, "himalaya"), target);
    } finally {
      await rm(work, { force: true, recursive: true });
    }
  } catch (error) {
    return fail("failed", `Could not unpack Himalaya into ${data}. ${String(error)}`);
  }
  return ok(target);
}
