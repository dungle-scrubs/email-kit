import { expect, test } from "vitest";
import { withoutQuotedTail } from "../src/rules/quote.ts";

test("a crafted introduction cannot stall the reader", () => {
  const wrapped = `On ${"@".repeat(900)}\n${`${"@".repeat(900)}\n`.repeat(1000)}`;
  for (const above of [`On ${"@".repeat(1_000_000)}`, wrapped.trimEnd()]) {
    const started = performance.now();
    expect(withoutQuotedTail(`${above}\n> q`)).toBe(above);
    expect(performance.now() - started).toBeLessThan(1000);
  }
});
