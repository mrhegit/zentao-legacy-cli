import { defineConfig } from "tsdown";

export default defineConfig({
  entry: { ztcli: "src/index.ts" },
  platform: "node",
  target: "node22.12",
  format: "esm",
  fixedExtension: true,
  dts: false,
  deps: {
    neverBundle: ["@napi-rs/keyring", "undici", "turndown"],
    alwaysBundle: [/^@ztcli\//, "zod", "commander", "cheerio"],
    onlyBundle: false,
  },
  unbundle: false,
  outputOptions: { codeSplitting: false },
});
