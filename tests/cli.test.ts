import { spawn } from "node:child_process";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { text } from "node:stream/consumers";
import { expect, test } from "vitest";
import { data } from "./himalaya.setup.ts";
import { sample, sarah } from "./sample.ts";

/** Runs the built command, exactly as an install exposes it. */
async function terminal() {
  const mail = await sample();
  const home = dirname(mail.root);
  // The command finds its folders through the XDG variables, as it does for Kevin.
  const link = async (kind: string, target: string) => {
    await mkdir(join(home, kind), { recursive: true });
    await symlink(target, join(home, kind, "email"));
  };
  await link("xdg-config", mail.paths.config);
  await link("xdg-data", data);
  const env = {
    ...process.env,
    XDG_CONFIG_HOME: join(home, "xdg-config"),
    XDG_DATA_HOME: join(home, "xdg-data"),
    XDG_STATE_HOME: join(home, "xdg-state"),
  };
  const run = async (args: readonly string[], input = "", more: NodeJS.ProcessEnv = {}) => {
    const { bin } = JSON.parse(await readFile("package.json", "utf8"));
    const child = spawn(bin.email, args, { env: { ...env, ...more } });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    const [out, err, code] = await Promise.all([
      text(child.stdout),
      text(child.stderr),
      new Promise<number | null>((resolve) => child.on("close", resolve)),
    ]);
    return { code, err, out };
  };
  return { mail, run };
}

test("search, read, draft and mark-read work from the command line", async () => {
  const { mail, run } = await terminal();
  const id = await mail.deliver("INBOX", { id: "q1@example.test" });
  const found = await run(["search", "--with", sarah, "--unread", "--json"]);
  expect(found).toMatchObject({ code: 0, err: "" });
  expect(JSON.parse(found.out).messages).toMatchObject([{ id }]);
  const read = await run(["read", id]);
  expect(read).toMatchObject({ code: 0, err: "" });
  expect(read.out).toContain("How long does the commission last?");
  const draft = await run(["draft", "--in-reply-to", id, "--json"], "As long as they pay.");
  expect(JSON.parse(draft.out)).toMatchObject({ subject: "Re: Terms question", to: [sarah] });
  expect(await mail.files("Drafts")).toHaveLength(1);
  expect((await run(["mark-read", id])).code).toBe(0);
  expect(JSON.parse((await run(["search", "--unread", "--json"])).out).messages).toEqual([]);
});

test("failures have a stable code in both output forms", async () => {
  const { run } = await terminal();
  for (const [args, code, name] of [
    [["read", "nope"], 4, "not-found"],
    [["search", "--bogus"], 2, "invalid"],
    [["search", "--limit", "many"], 2, "invalid"],
    [["search", "--account", "other"], 4, "not-found"],
    [["send", "--to", sarah], 2, "invalid"],
    [["draft", "--to", sarah, "--subject", "Hi"], 2, "invalid"],
  ] as const) {
    const json = await run([...args, "--json"]);
    expect(json).toMatchObject({ code, err: "" });
    expect(JSON.parse(json.out)).toMatchObject({ error: { code: name } });
    const words = await run(args);
    expect(words).toMatchObject({ code, out: "" });
    expect(words.err).not.toBe("");
  }
  expect((await run(["--help"])).code).toBe(0);
  expect((await run([])).code).toBe(2);
});

test("setup problems are reported, not thrown", async () => {
  const { mail, run } = await terminal();
  const blocked = join(mail.root, "file");
  await writeFile(blocked, "");
  const setup = await run(["setup", "--json"], "", { XDG_DATA_HOME: blocked });
  expect(setup).toMatchObject({ code: 5, err: "" });
  expect(JSON.parse(setup.out)).toMatchObject({ error: { code: "failed" } });
  await writeFile(join(mail.paths.config, "config.json"), '{"accounts":{}}');
  const none = await run(["search", "--json"]);
  expect(none.code).toBe(3);
  expect(none.out).toContain("Add at least one account");
});

test("a stranger's control codes do not reach the terminal", async () => {
  const { mail, run } = await terminal();
  const id = await mail.deliver("INBOX", {
    body: "safe\u001b]0;owned\u0007 text",
    headers: ["Content-Type: text/plain; charset=utf-8"],
    id: "q1@example.test",
  });
  const { out } = await run(["read", id]);
  expect(out).toContain("safe]0;owned text");
});
