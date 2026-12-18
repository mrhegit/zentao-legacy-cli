import { readFileSync } from "node:fs";
import { defineConfig } from "tsdown";

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as {
  version: string;
};

export default defineConfig({
  entry: {
    ztcli: "src/index.ts",
    "keep-alive-worker": "src/keep-alive-worker.ts",
  },
  platform: "node",
  target: "node22.12",
  format: "esm",
  fixedExtension: true,
  clean: true,
  dts: false,
  define: {
    __ZTCLI_VERSION__: JSON.stringify(pkg.version),
  },
  deps: {
    neverBundle: ["@napi-rs/keyring", "undici", "turndown"],
    alwaysBundle: [/^@ztcli\//, "zod", "commander", "cheerio"],
    onlyBundle: false,
  },
  unbundle: false,
  outputOptions: {
    codeSplitting: true,
    chunkFileNames: "[name]-[hash].mjs",
  },
});
