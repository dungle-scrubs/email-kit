import { defineConfig } from "tsdown";

export default defineConfig({
  dts: true,
  entry: {
    cli: "src/cli/main.ts",
    imap: "src/imap/index.ts",
    index: "src/client/index.ts",
    jmap: "src/jmap/index.ts",
    mime: "src/mime/index.ts",
    smtp: "src/smtp/index.ts",
  },
  fixedExtension: false,
  format: "esm",
  platform: "node",
});
