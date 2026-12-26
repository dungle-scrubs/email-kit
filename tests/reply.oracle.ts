/**
 * This oracle checks who a reply draft is addressed to, its subject and the
 * References header, as src/rules/reply.ts builds them.
 *
 * A message from someone else goes back to Reply-To, or From without one.
 * A message we sent goes to its original recipients, so a follow-up never
 * goes to ourselves. "Re: Hello" keeps its subject and "Hello" gains "Re: ".
 * References are the parent's References followed by its Message-ID; a parent
 * without References lends its single In-Reply-To (RFC 5322, 3.6.4).
 *
 * The model works from labels chosen by the generator (who sent it, whether
 * the subject was marked as a reply) and never inspects the built text.
 */
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { replyRecipients, replyReferences, replySubject } from "../src/rules/reply.ts";

const id = fc.constantFrom("a", "b", "c");
const arbitrary = fc.record({
  inReplyTo: fc.array(id, { maxLength: 2 }),
  messageId: fc.option(fc.constantFrom("c", "m")),
  ours: fc.constantFrom("no", "yes", "other case", "second author"),
  references: fc.uniqueArray(id, { maxLength: 3 }),
  replyTo: fc.boolean(),
  subject: fc.constantFrom("", "Hello", "Regarding: terms", "Terms re: pay", "Rex: a dog"),
  tag: fc.constantFrom("", "Re: ", "RE:", "  re : "),
});
type History = typeof arbitrary extends fc.Arbitrary<infer TInput> ? TInput : never;
const plain: History = {
  inReplyTo: [],
  messageId: "m",
  ours: "no",
  references: [],
  replyTo: false,
  subject: "Hello",
  tag: "",
};
const edges: Record<string, History> = {
  answered: { ...plain, tag: "Re: " },
  chained: { ...plain, inReplyTo: ["b"], references: ["a", "b"] },
  nameless: { ...plain, messageId: null, references: ["a"] },
  ours: { ...plain, ours: "other case", replyTo: true },
  parent: { ...plain, inReplyTo: ["a"] },
  parents: { ...plain, inReplyTo: ["a", "b"] },
  plain,
  redirected: { ...plain, replyTo: true },
};
const law = "reply headers";
const own = { email: "Kevin@example.test", name: null };
const from = { email: "sarah@example.test", name: "Sarah" };
const desk = { email: "desk@example.test", name: null };
const to = { email: "client@example.test", name: null };
interface Outcome {
  readonly recipients: string;
  readonly references: readonly string[];
  readonly subject: string;
}

oracleProperty<History, Outcome>({
  id: "email-reply",
  owns: [
    "src/rules/reply.ts#replyRecipients",
    "src/rules/reply.ts#replyReferences",
    "src/rules/reply.ts#replySubject",
  ],
  law: {
    statement:
      "A reply goes to Reply-To, else From, or to the original recipients of our own message, marks its subject once and refers to its parent's chain and the parent last.",
    authority: "README.md#drafts and RFC 5322 section 3.6.4",
    limits: "Excludes header encoding, Cc and callers that name their own recipients or subject.",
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
  model: ({ inReplyTo, messageId, ours, references, replyTo, subject, tag }) => {
    const parent = references.length ? references : inReplyTo.length === 1 ? inReplyTo : [];
    return {
      recipients: ours !== "no" ? to.email : replyTo ? desk.email : from.email,
      references:
        messageId === null ? [] : [...parent.filter((entry) => entry !== messageId), messageId],
      subject: tag ? tag + subject : `Re: ${subject}`,
    };
  },
  driver: ({ inReplyTo, messageId, ours, references, replyTo, subject, tag }, observe) => {
    const authors = {
      no: [from],
      "other case": [{ ...own, email: "KEVIN@example.test" }],
      "second author": [from, own],
      yes: [own],
    }[ours];
    try {
      const recipients = replyRecipients(
        { from: authors, replyTo: replyTo ? [desk] : [], to: [to] },
        own.email,
      );
      observe("reply", {
        recipients: recipients.map((recipient) => recipient.email).join(),
        references: replyReferences({ inReplyTo, messageId, references }),
        subject: replySubject(tag + subject),
      });
    } catch (error) {
      observe("reply", String(error));
    }
  },
  check: (_, trace, expected) =>
    differs("reply", law, trace, [{ checkpoint: "reply", value: expected }]) ?? pass,
  calibrations: [
    {
      name: "answer ourselves",
      history: { constructed: "ours" },
      law,
      corrupt: () => [
        {
          checkpoint: "reply",
          value: { recipients: desk.email, references: ["m"], subject: "Re: Hello" },
        },
      ],
    },
  ],
});
