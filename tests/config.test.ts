import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";
import { writeHimalayaConfig } from "../src/himalaya/config.ts";
import { Credentials } from "../src/himalaya/credential.ts";
import { ok } from "../src/result.ts";
import { sample } from "./sample.ts";

test("Himalaya's settings hold no secret and no way to send", async () => {
  const { paths } = await sample();
  const credential = ["keys", "print", "work"];
  const file = await writeHimalayaConfig(
    {
      accounts: {
        home: { address: "me@icloud.example", credential, login: "me", provider: "icloud" },
        work: { address: "me@work.example", credential, provider: "fastmail" },
      },
    },
    paths.state,
  );
  const text = await readFile(file, "utf8");
  expect(text).toContain(
    `jmap.auth.bearer.token.command = ["/usr/bin/printenv","EMAIL_CREDENTIAL"]`,
  );
  expect(text).toContain(`imap.sasl.plain.username = "me"`);
  expect(text).not.toMatch(/smtp/i);
  expect((await stat(file)).mode & 0o777).toBe(0o600);
});

test("a credential command runs once until its secret is forgotten", async () => {
  const { paths } = await sample();
  const log = join(paths.config, "asked");
  const ask = (print: string) => ["sh", "-c", `echo asked >> "${log}"; ${print}`];
  const address = "me@work.example";
  const credentials = new Credentials({
    accounts: {
      broken: { address, credential: ask("echo hunter2; exit 1"), provider: "fastmail" },
      work: { address, credential: ask("echo token"), provider: "fastmail" },
    },
  });
  const both = await Promise.all([credentials.get("work"), credentials.get("work")]);
  expect(both).toEqual([ok("token"), ok("token")]);
  expect(await readFile(log, "utf8")).toBe("asked\n");
  credentials.forget("work");
  await credentials.get("work");
  expect(await readFile(log, "utf8")).toBe("asked\nasked\n");
  const broken = await credentials.get("broken");
  expect(broken).toMatchObject({ error: { code: "not-set-up" } });
  expect(broken.ok || broken.error.message).not.toContain("hunter2");
});

test("a secret can come over a private descriptor instead of stdout", async () => {
  const address = "me@work.example";
  const ask = (print: string) => ({
    address,
    credential: ["sh", "-c", print],
    provider: "fastmail" as const,
  });
  const credentials = new Credentials({
    accounts: {
      absent: { address, credential: ["/no/such/program"], provider: "fastmail" },
      private: ask("echo masked; echo token >&3"),
      silent: ask("true"),
    },
  });
  expect(await credentials.get("private")).toEqual(ok("token"));
  expect(await credentials.get("silent")).toMatchObject({ error: { code: "not-set-up" } });
  expect(await credentials.get("absent")).toMatchObject({ error: { code: "not-set-up" } });
});
