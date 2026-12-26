/**
 * This oracle checks which messages src/rules/thread.ts#groupThreads puts in
 * one thread, and which linked messages it reports as missing.
 *
 * a1, then a2 replying to a1            // one thread, nothing missing
 * b1 referring to a lost message        // one thread, the lost ID is missing
 * c1 and c2 both referring to lost c0   // one thread, c0 is missing
 *
 * Can a late message join two threads that were apart until then? It does,
 * since threads are the connected groups of the "shares an ID" relation.
 * Messages keep the order they were given in. The order of the threads is
 * not part of the law.
 *
 * The model labels every message with its own position and lowers the labels
 * of linked messages until nothing changes. Histories hold up to 8 messages
 * over 6 IDs, so joins, repeated copies and messages without an ID are common.
 */
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import type { Linked } from "../src/rules/thread.ts";
import { groupThreads } from "../src/rules/thread.ts";

const id = fc.constantFrom("a", "b", "c", "d", "e", "f");
const arbitrary = fc.array(
  fc.record({
    inReplyTo: fc.array(id, { maxLength: 1 }),
    messageId: fc.option(id),
    references: fc.array(id, { maxLength: 2 }),
  }),
  { maxLength: 8 },
);
type History = readonly Linked[];
type Outcome = readonly {
  readonly members: readonly number[];
  readonly missing: readonly string[];
}[];

function message(messageId: string | null, references: string[] = [], inReplyTo: string[] = []) {
  return { inReplyTo, messageId, references };
}
const edges: Record<string, ReturnType<typeof message>[]> = {
  apart: [message("a"), message("b")],
  bridge: [message("a"), message("b"), message("c", ["a"], ["b"])],
  copies: [message("a"), message("a")],
  empty: [],
  nameless: [message(null), message(null)],
  reply: [message("a"), message("b", [], ["a"])],
  siblings: [message("a", ["c"]), message("b", ["c"])],
};
const law = "connected messages";

function sorted(outcome: Outcome): Outcome {
  return outcome
    .map(({ members, missing }) => ({ members, missing: missing.toSorted() }))
    .toSorted((x, y) => (x.members[0] ?? 0) - (y.members[0] ?? 0));
}

oracleProperty<History, Outcome>({
  id: "email-threads",
  owns: ["src/rules/thread.ts#groupThreads"],
  law: {
    statement:
      "Messages are in one thread exactly when a chain of shared message IDs joins them, in the order given, with every linked ID that no message holds reported once.",
    authority: "README.md#conversations",
    limits: "Up to 8 messages over 6 IDs. Excludes the order of threads and header parsing.",
  },
  histories: {
    arbitrary,
    fixedSeeds: [718],
    runs: 300,
    states: Object.keys(edges),
    constructed: Object.entries(edges).map(([name, edge]) => ({
      name,
      build: () => edge,
      enters: [name],
    })),
  },
  reached: (history) =>
    Object.keys(edges).filter((key) => JSON.stringify(edges[key]) === JSON.stringify(history)),
  model: (history) => {
    const labels = history.map((_, index) => index);
    const holds = (entry: Linked, wanted: string) =>
      entry.messageId === wanted ||
      entry.references.includes(wanted) ||
      entry.inReplyTo.includes(wanted);
    for (let round = 0; round < history.length; round++)
      for (const wanted of "abcdef") {
        const touching = history.flatMap((entry, index) => (holds(entry, wanted) ? [index] : []));
        const lowest = Math.min(...touching.map((index) => labels[index] ?? 0));
        for (const index of touching) labels[index] = lowest;
      }
    return sorted(
      [...new Set(labels)].map((label) => {
        const members = labels.flatMap((value, index) => (value === label ? [index] : []));
        const inside = members.flatMap((index) => history[index] ?? []);
        return {
          members,
          missing: [..."abcdef"].filter(
            (wanted) =>
              inside.some((entry) => holds(entry, wanted)) &&
              !inside.some((entry) => entry.messageId === wanted),
          ),
        };
      }),
    );
  },
  driver: (history, observe) => {
    try {
      const threads = groupThreads(history);
      observe(
        "threads",
        sorted(
          threads.map(({ messages, missing }) => ({
            members: messages.map((entry) => history.indexOf(entry)),
            missing,
          })),
        ),
      );
    } catch (error) {
      observe("threads", String(error));
    }
  },
  check: (_, trace, expected) =>
    differs("threads", law, trace, [{ checkpoint: "threads", value: expected }]) ?? pass,
  calibrations: [
    {
      name: "leave bridged threads apart",
      history: { constructed: "bridge" },
      law,
      corrupt: () => [
        {
          checkpoint: "threads",
          value: [
            { members: [0, 2], missing: ["b"] },
            { members: [1], missing: [] },
          ],
        },
      ],
    },
  ],
});
