import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: "tests/himalaya.setup.ts",
    include: ["tests/*.test.ts"],
    testTimeout: 20000,
  },
});
