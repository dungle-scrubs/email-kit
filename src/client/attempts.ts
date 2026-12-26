import { createHash } from "node:crypto";
import { mkdir, open, rm } from "node:fs/promises";
import { join } from "node:path";

/**
 * One file per draft that was ever submitted, written before the attempt. It
 * outlives a crash, so a draft is submitted at most once whatever happens.
 */
export class Attempts {
  readonly #directory: string;

  constructor(state: string) {
    this.#directory = join(state, "sends");
  }

  /** By address: two names in the settings can stand for one mailbox. */
  #file(address: string, id: string): string {
    const name = createHash("sha256")
      .update(JSON.stringify([address.toLowerCase(), id]))
      .digest("hex");
    return join(this.#directory, name);
  }

  /** Claims the draft. False when an earlier attempt already has it. */
  async begin(address: string, id: string, startedAt: Date): Promise<boolean> {
    await mkdir(this.#directory, { mode: 0o700, recursive: true });
    let file: Awaited<ReturnType<typeof open>>;
    try {
      file = await open(this.#file(address, id), "wx", 0o600);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EEXIST") return false;
      throw error;
    }
    try {
      await file.writeFile(startedAt.toISOString());
      await file.sync();
    } finally {
      await file.close();
    }
    // The file's name must survive a power cut too, not only its content.
    const directory = await open(this.#directory, "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
    return true;
  }

  /** When the earlier attempt began, or null when there was none. */
  async started(address: string, id: string): Promise<Date | null> {
    let file: Awaited<ReturnType<typeof open>>;
    try {
      file = await open(this.#file(address, id), "r");
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
      throw error;
    }
    try {
      const at = new Date(await file.readFile("utf8"));
      // A crash can leave the file empty. The attempt still counts.
      return Number.isNaN(at.getTime()) ? (await file.stat()).mtime : at;
    } finally {
      await file.close();
    }
  }

  /** Only after the provider said it refused the draft. */
  async release(address: string, id: string): Promise<void> {
    await rm(this.#file(address, id), { force: true });
  }
}
