import { join } from "node:path";
import { installHimalaya } from "../src/himalaya/install.ts";

export const data: string = join(import.meta.dirname, "../.cache");

/** The tests run the real pinned Himalaya, on mailboxes in a temporary folder. */
export default async function setup(): Promise<void> {
  const installed = await installHimalaya(data);
  if (!installed.ok) throw installed.error;
}
