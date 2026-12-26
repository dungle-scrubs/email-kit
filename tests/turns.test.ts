import { setTimeout as wait } from "node:timers/promises";
import { expect, test } from "vitest";
import { Turns } from "../src/himalaya/turns.ts";

test("work beyond the limit waits, in order, and a failure frees its turn", async () => {
  const turns = new Turns(2);
  const started: number[] = [];
  let running = 0;
  let most = 0;
  const results = await Promise.allSettled(
    Array.from({ length: 7 }, (_, index) =>
      turns.take(async () => {
        started.push(index);
        running += 1;
        most = Math.max(most, running);
        await wait(5);
        running -= 1;
        if (index < 2) throw new Error("refused");
      }),
    ),
  );
  expect(most).toBe(2);
  expect(started).toEqual([0, 1, 2, 3, 4, 5, 6]);
  expect(results.map(({ status }) => status === "fulfilled")).toEqual([
    ...[false, false, true, true, true, true, true],
  ]);
});
