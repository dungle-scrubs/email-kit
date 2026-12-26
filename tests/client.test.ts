import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";
import { openEmail } from "../src/client/index.ts";
import { installHimalaya } from "../src/himalaya/install.ts";
import { open, own, sample, sarah, value } from "./sample.ts";

test("reading a message leaves it unread until it is marked", async () => {
  const mail = await sample();
  const id = await mail.deliver("INBOX", { id: "q1@example.test" });
  const email = await open(mail.paths);
  const message = value(await email.read({ account: "work", id }));
  expect(message).toMatchObject({ messageId: "q1@example.test", unread: true });
  expect(message.text).toContain("How long does the commission last?");
  const unread = async () =>
    value(await email.search({ account: "work", unread: true })).messages.length;
  expect(await unread()).toBe(1);
  value(await email.markRead({ account: "work", ids: [id] }));
  expect(await unread()).toBe(0);
});

test("marking says when only some of the messages were marked", async () => {
  const mail = await sample();
  const id = await mail.deliver("INBOX", { id: "q1@example.test" });
  const email = await open(mail.paths);
  expect(await email.markRead({ account: "work", ids: ["gone"] })).toMatchObject({
    error: { code: "not-found" },
  });
  const mark = await email.markRead({ account: "work", ids: [id, "gone"] });
  expect(mark).toMatchObject({ error: { code: "unclear" } });
  expect(mark.ok || mark.error.message).toContain("Not marked: gone.");
  expect(value(await email.read({ account: "work", id })).unread).toBe(false);
});

test("search covers every mailbox but trash, newest first", async () => {
  const mail = await sample();
  await mail.deliver("INBOX", { date: "2026-12-01T10:00:00Z", id: "old@example.test" });
  await mail.deliver("Sent", {
    date: "2026-12-03T10:00:00Z",
    from: own,
    id: "sent@work.example",
    to: sarah,
  });
  await mail.deliver("Archive", { date: "2026-12-02T10:00:00Z", id: "kept@example.test" });
  await mail.deliver("Trash", { date: "2026-12-04T10:00:00Z", id: "gone@example.test" });
  await mail.deliver("INBOX", { from: "james@other.test", id: "other@other.test" });
  const email = await open(mail.paths);
  const find = async (extra: object) =>
    value(await email.search({ account: "work", with: sarah, ...extra }));
  const all = await find({});
  expect(all.complete).toBe(true);
  expect(all.messages.map((m) => [m.messageId, m.mailbox.role])).toEqual([
    ["sent@work.example", "sent"],
    ["kept@example.test", null],
    ["old@example.test", "inbox"],
  ]);
  const newest = await find({ limit: 1 });
  expect(newest.complete).toBe(false);
  expect(newest.messages.map((m) => m.messageId)).toEqual(["sent@work.example"]);
  const dated = await find({ since: "2026-12-02", until: "2026-12-02" });
  expect(dated.messages.map((m) => m.messageId)).toEqual(["kept@example.test"]);
  expect((await find({ mailbox: "trash" })).messages).toHaveLength(1);
});

test("search text is never read as search syntax", async () => {
  const mail = await sample();
  await mail.deliver("INBOX", { id: "q1@example.test" });
  const email = await open(mail.paths);
  const found = value(await email.search({ account: "work", text: "nothing or commission" }));
  expect(found.messages).toEqual([]);
  expect(await email.search({ account: "work", text: 'x" or "commission' })).toMatchObject({
    error: { code: "invalid" },
  });
});

test("conversations group by reply and name what is missing", async () => {
  const mail = await sample();
  await mail.deliver("INBOX", { date: "2026-12-01T10:00:00Z", id: "a1@example.test" });
  await mail.deliver("Sent", {
    date: "2026-12-02T10:00:00Z",
    from: own,
    headers: ["In-Reply-To: <a1@example.test>", "References: <a1@example.test>"],
    id: "a2@work.example",
    to: sarah,
  });
  await mail.deliver("INBOX", {
    date: "2026-12-05T10:00:00Z",
    headers: ["References: <lost@example.test>", "Auto-Submitted: auto-replied"],
    id: "b1@example.test",
  });
  const email = await open(mail.paths);
  const { complete, threads } = value(
    await email.conversations({ account: "work", address: sarah }),
  );
  expect(complete).toBe(true);
  expect(threads.map((t) => [t.messages.map((m) => m.messageId), t.missing])).toEqual([
    [["b1@example.test"], ["lost@example.test"]],
    [["a1@example.test", "a2@work.example"], []],
  ]);
  expect(threads.map((t) => t.messages.map((m) => m.automatic))).toEqual([[true], [false, false]]);
});

test("a reply draft joins the thread and keeps its Bcc and HTML", async () => {
  const mail = await sample();
  const id = await mail.deliver("INBOX", {
    headers: ["Reply-To: Desk <desk@example.test>", "References: <a0@example.test>"],
    id: "a1@example.test",
  });
  const email = await open(mail.paths);
  const saved = value(
    await email.draft({
      account: "work",
      bcc: ["log@work.example"],
      html: "<p>As long as they pay. Voilà.</p>",
      inReplyTo: { id },
      text: "As long as they pay. Voilà.",
    }),
  );
  expect(saved).toMatchObject({ subject: "Re: Terms question", to: ["desk@example.test"] });
  const found = value(await email.search({ account: "work", mailbox: "drafts" }));
  expect(found.messages).toMatchObject([
    { draft: true, messageId: saved.messageId, unread: false },
  ]);
  const draft = value(await email.read({ account: "work", id: saved.id ?? "", mailbox: "drafts" }));
  expect(draft).toMatchObject({
    bcc: [{ email: "log@work.example" }],
    from: [{ email: own, name: "Kevin" }],
    html: "<p>As long as they pay. Voilà.</p>",
    inReplyTo: ["a1@example.test"],
    references: ["a0@example.test", "a1@example.test"],
  });
  expect(draft.text?.trim()).toBe("As long as they pay. Voilà.");
  expect(await mail.files("Sent")).toEqual([]);
});

test("quoted mail and inline images are told apart from the message", async () => {
  const mail = await sample();
  const part = (type: string, body: string) => `--b\r\nContent-Type: ${type}\r\n\r\n${body}`;
  const id = await mail.deliver("INBOX", {
    body: [
      part(
        "text/plain",
        "As long as they pay.\r\n\r\nOn Mon, 21 Dec 2026, Kevin wrote:\r\n> How long?",
      ),
      part("image/png\r\nContent-Disposition: inline\r\nContent-ID: <logo>", "x"),
      part('application/pdf\r\nContent-Disposition: attachment; filename="terms.pdf"', "x"),
      "--b--",
    ].join("\r\n"),
    headers: ["MIME-Version: 1.0", "Content-Type: multipart/mixed; boundary=b"],
    id: "q1@example.test",
  });
  const email = await open(mail.paths);
  const message = value(await email.read({ account: "work", id }));
  expect(message.text).toContain("> How long?");
  expect(message.textWithoutQuote).toBe("As long as they pay.");
  expect(message.attachments).toMatchObject([
    { inline: true, type: "image/png" },
    { inline: false, name: "terms.pdf" },
  ]);
});

test("files travel with a draft byte for byte, and one can be read back", async () => {
  const mail = await sample();
  const email = await open(mail.paths);
  const pdf = Buffer.from(Array.from({ length: 70_000 }, (_, i) => (i * 31) % 256));
  const saved = value(
    await email.draft({
      account: "work",
      attachments: [
        { content: pdf, name: 'Verträge "2026".pdf', type: "application/pdf" },
        { content: Buffer.from("a,b\r\n1,2\n"), name: "rates.csv", type: "text/csv" },
        { content: new Uint8Array(), name: "empty.bin", type: "application/octet-stream" },
      ],
      html: "<p>Attached.</p>",
      subject: "Terms",
      text: "Attached.",
      to: [sarah],
    }),
  );
  const at = { account: "work", id: saved.id ?? "", mailbox: "drafts" };
  const draft = value(await email.read(at));
  expect(draft.text?.trim()).toBe("Attached.");
  expect(draft.attachments).toMatchObject([
    { inline: false, name: 'Verträge "2026".pdf', size: pdf.length, type: "application/pdf" },
    { inline: false, name: "rates.csv", type: "text/csv" },
    { inline: false, name: "empty.bin", size: 0 },
  ]);
  const read = async (attachmentId: string) => await email.attachment({ ...at, attachmentId });
  const [first, second, third] = draft.attachments.map(({ id }) => id);
  const file = value(await read(first ?? ""));
  expect(file).toMatchObject({ name: 'Verträge "2026".pdf', type: "application/pdf" });
  expect(file.content.equals(pdf)).toBe(true);
  expect(value(await read(second ?? "")).content.toString()).toBe("a,b\r\n1,2\n");
  expect(value(await read(third ?? "")).content).toHaveLength(0);
  for (const other of ["99", "--help", "../x"])
    expect(await read(other)).toMatchObject({ error: { code: "not-found" } });
  const parts = await mail.files("Drafts");
  expect(parts).toHaveLength(1);
});

test("a file that could mislead or is too large is refused before anything is saved", async () => {
  const mail = await sample();
  const email = await open(mail.paths);
  const good = { content: Buffer.from("x"), name: "a.pdf", type: "application/pdf" };
  const refused = [
    [{ ...good, name: "../../a.pdf" }],
    [{ ...good, name: "a.pdf\r\nBcc: someone@else.test" }],
    [{ ...good, name: " " }],
    [{ ...good, type: "application/pdf\r\nX: y" }],
    [{ ...good, type: "pdf" }],
    [{ ...good, content: Buffer.alloc(25_000_001) }],
    [
      { ...good, content: Buffer.alloc(13_000_000) },
      { ...good, content: Buffer.alloc(13_000_000) },
    ],
    Array.from({ length: 21 }, () => good),
  ];
  for (const attachments of refused)
    expect(
      await email.draft({ account: "work", attachments, subject: "Hi", text: "Hi", to: [sarah] }),
    ).toMatchObject({ error: { code: "invalid" }, ok: false });
  expect(await mail.files("Drafts")).toEqual([]);
});

test("the text of a message is not served as one of its files", async () => {
  const mail = await sample();
  const id = await mail.deliver("INBOX", { id: "q1@example.test" });
  const email = await open(mail.paths);
  for (const attachmentId of ["0", "1", "2"])
    expect(await email.attachment({ account: "work", attachmentId, id })).toMatchObject({
      error: { code: "not-found" },
    });
});

test("only an unsent draft can be thrown away, and it goes to Trash", async () => {
  const mail = await sample();
  const email = await open(mail.paths);
  const drafts = async (mailbox: string) =>
    value(await email.search({ account: "work", mailbox })).messages.length;
  const saved = value(
    await email.draft({ account: "work", subject: "Terms", text: "Hello.", to: [sarah] }),
  );
  value(await email.discard({ account: "work", id: saved.id ?? "" }));
  expect([await drafts("drafts"), await drafts("trash")]).toEqual([0, 1]);
  // A message that was filed under Drafts without being a draft stays there.
  const kept = await mail.deliver("Drafts", { id: "kept@example.test" });
  expect(await email.discard({ account: "work", id: kept })).toMatchObject({
    error: { code: "invalid" },
  });
  expect(await email.discard({ account: "work", id: "gone" })).toMatchObject({
    error: { code: "not-found" },
  });
  expect([await drafts("drafts"), await drafts("trash")]).toEqual([1, 1]);
});

test("a bad draft is refused before anything is saved", async () => {
  const mail = await sample();
  const email = await open(mail.paths);
  const base = { account: "work", subject: "Hello", text: "Hi", to: [sarah] };
  for (const bad of [
    { ...base, to: ["not an address"] },
    { ...base, to: [] },
    { ...base, subject: "Hello\r\nBcc: someone@else.test" },
    { ...base, to: [`${sarah}\r\nBcc: someone@else.test`] },
  ])
    expect(await email.draft(bad)).toMatchObject({ error: { code: "invalid" }, ok: false });
  expect(
    await email.draft({ account: "work", inReplyTo: { id: "nope" }, text: "Hi" }),
  ).toMatchObject({ error: { code: "not-found" } });
  expect(await mail.files("Drafts")).toEqual([]);
});

/** Stand in for a server whose answer is lost, by wrapping the real program. */
async function interrupted(save: boolean) {
  const mail = await sample();
  const data = join(mail.root, "../data");
  const program = join(data, "himalaya-3.0.0/himalaya");
  await mkdir(join(data, "himalaya-3.0.0"), { recursive: true });
  const real = join(mail.paths.data, "himalaya-3.0.0/himalaya");
  await writeFile(
    program,
    `#!/bin/sh\ncase "$*" in\n*"message add"*) ${save ? `"${real}" "$@" >/dev/null` : "cat >/dev/null"}; exit 1;;\nesac\nexec "${real}" "$@"\n`,
  );
  await chmod(program, 0o755);
  return { email: await open({ ...mail.paths, data }), mail };
}

test("a save whose answer was lost is looked up, not repeated", async () => {
  const { email, mail } = await interrupted(true);
  const saved = await email.draft({ account: "work", subject: "Hi", text: "Hi", to: [sarah] });
  expect(saved.ok).toBe(true);
  expect(await mail.files("Drafts")).toHaveLength(1);
});

test("a save that cannot be found is reported as unclear", async () => {
  const { email, mail } = await interrupted(false);
  const saved = await email.draft({ account: "work", subject: "Hi", text: "Hi", to: [sarah] });
  expect(saved).toMatchObject({ error: { code: "unclear" } });
  expect(await mail.files("Drafts")).toEqual([]);
});

test("a server that never answers is stopped", async () => {
  const { mail } = await interrupted(false);
  const data = join(mail.root, "../data");
  await writeFile(join(data, "himalaya-3.0.0/himalaya"), "#!/bin/sh\nexec sleep 30\n");
  const email = value(await openEmail({ paths: { ...mail.paths, data }, timeoutMs: 200 }));
  expect(await email.search({ account: "work" })).toMatchObject({ error: { code: "failed" } });
});

test("missing settings and a missing Himalaya are named", async () => {
  const mail = await sample();
  expect(
    await openEmail({ paths: { ...mail.paths, config: join(mail.root, "none") } }),
  ).toMatchObject({ error: { code: "not-set-up" } });
  expect(
    await openEmail({ paths: { ...mail.paths, data: join(mail.root, "none") } }),
  ).toMatchObject({ error: { code: "not-set-up" } });
  const email = await open(mail.paths);
  expect(await email.search({ account: "toString" })).toMatchObject({
    error: { code: "not-found" },
  });
});

test("a Himalaya download with the wrong checksum is not kept", async () => {
  const mail = await sample();
  const data = join(mail.root, "../fresh");
  const swapped = async () => new Response("something else");
  expect(await installHimalaya(data, swapped)).toMatchObject({ error: { code: "failed" } });
  expect(await openEmail({ paths: { ...mail.paths, data } })).toMatchObject({
    error: { code: "not-set-up" },
  });
});
