/**
 * This oracle checks what src/rules/quote.ts#withoutQuotedTail leaves of a
 * message that was built from known parts.
 *
 * "Yes." + "On Monday Sarah wrote:" + "> Is it?"   // "Yes."
 * "> Is it?" + "Yes."                              // unchanged
 * "> Is it?"                                       // unchanged, nothing else is there
 *
 * Can cutting the quote lose an answer? Only the quote after the last answer
 * goes, so answers between quotes keep the quotes above them. A paragraph is
 * an introduction only when it starts with "On", ends with "wrote:" and holds
 * a year or an address between them.
 *
 * The model picks from the parts before they are joined, so it never searches
 * the text. Histories have up to 4 parts above the quote.
 */
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { withoutQuotedTail } from "../src/rules/quote.ts";

const above = {
  agreed: "On review, I agree with what you wrote:",
  colon: "Two things:",
  mailed: "On Monday, write to sarah@example.test.",
  own: "On Monday then.",
  quote: "> Earlier question",
  words: "Yes.",
};
const introductions = {
  address: "On Monday sarah@example.test wrote:",
  byline: "Sarah wrote:",
  joined: "On balance, yes.\nOn Mon, 21 Dec 2026, Sarah wrote:",
  none: "",
  one: "On Mon, 21 Dec 2026, Sarah wrote:",
  wrapped: "  On Mon, 21 Dec 2026 at 10:00,\nSarah\n<sarah@example.test> wrote: ",
};
const quotes = { deep: "> > First\n>\n> Second", none: "", plain: "> Is it?" };
const pick = <TKey extends string>(parts: Record<TKey, string>) =>
  fc.constantFrom(...(Object.keys(parts) as TKey[]));
const arbitrary = fc.record({
  above: fc.array(pick(above), { maxLength: 4 }),
  end: fc.constantFrom("", "\n", "\n\n  \n"),
  introduction: pick(introductions),
  newline: fc.constantFrom("\n", "\r\n"),
  quote: pick(quotes),
});
type History = typeof arbitrary extends fc.Arbitrary<infer TInput> ? TInput : never;
const plain: History = {
  above: ["words"],
  end: "\n",
  introduction: "one",
  newline: "\n",
  quote: "plain",
};
const edges: Record<string, History> = {
  addressed: { ...plain, introduction: "address" },
  agreed: { ...plain, above: ["words", "agreed"], introduction: "none" },
  answered: { ...plain, above: ["quote", "words"], introduction: "none", quote: "none" },
  bare: { ...plain, above: [], introduction: "none" },
  between: { ...plain, above: ["quote", "words"] },
  colon: { ...plain, above: ["own", "colon"], introduction: "none" },
  bylined: { ...plain, introduction: "byline" },
  joined: { ...plain, introduction: "joined" },
  mailed: { ...plain, above: ["words", "mailed"], introduction: "none" },
  forwarded: { ...plain, above: [] },
  own: { ...plain, above: ["own"], introduction: "none" },
  plain,
  unquoted: { ...plain, quote: "none" },
  windows: { ...plain, newline: "\r\n", quote: "deep" },
  wrapped: { ...plain, introduction: "wrapped" },
};
const law = "quoted tail";

oracleProperty<History, string>({
  id: "email-quoted-tail",
  owns: ["src/rules/quote.ts#withoutQuotedTail"],
  law: {
    statement:
      "The closing quote and the line introducing it are removed, unless nothing would be left; everything else stays in order.",
    authority: "README.md#quoted-mail",
    limits: "English introductions and > quotes only. Excludes HTML and boxed Outlook quotes.",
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
    const parts = history.above.map((name) => ({ quote: name === "quote", text: above[name] }));
    const introduction = introductions[history.introduction];
    if (introduction) parts.push({ quote: false, text: introduction });
    if (history.quote !== "none") parts.push({ quote: true, text: quotes[history.quote] });
    const all = parts
      .map((part) => part.text)
      .join("\n\n")
      .trimEnd();
    if (!parts.at(-1)?.quote) return all;
    const kept = [...parts];
    while (kept.at(-1)?.quote) kept.pop();
    if (history.introduction === "joined") {
      kept.pop();
      kept.push({ quote: false, text: "On balance, yes." });
    } else if (introduction && history.introduction !== "byline") kept.pop();
    return (
      kept
        .map((part) => part.text)
        .join("\n\n")
        .trimEnd() || all
    );
  },
  driver: ({ above: names, end, introduction, newline, quote }, observe) => {
    const parts = [...names.map((name) => above[name]), introductions[introduction], quotes[quote]];
    const text = parts.filter((part) => part !== "").join("\n\n") + end;
    try {
      observe("text", withoutQuotedTail(text.replaceAll("\n", newline)));
    } catch (error) {
      observe("text", String(error));
    }
  },
  check: (_, trace, expected) =>
    differs("text", law, trace, [{ checkpoint: "text", value: expected }]) ?? pass,
  calibrations: [
    {
      name: "keep the introduction",
      history: { constructed: "plain" },
      law,
      corrupt: () => [{ checkpoint: "text", value: "Yes.\n\nOn Mon, 21 Dec 2026, Sarah wrote:" }],
    },
  ],
});
