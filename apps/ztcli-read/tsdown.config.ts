import { defineConfig } from "tsdown";
export default defineConfig({
  entry: { "ztcli-read": "src/index.ts" },
  platform: "node",
  target: "node22.12",
  format: "esm",
  fixedExtension: true,
  dts: false,
  // 原生凭据库、undici 与 turndown（内含 DOM 表单枚举）保持外置加载，工作区源码打入同一待扫描产物。
  deps: {
    neverBundle: ["@napi-rs/keyring", "undici", "turndown"],
    alwaysBundle: [/^@ztcli\//, "zod", "commander", "cheerio"],
    onlyBundle: false,
  },
  unbundle: false,
  outputOptions: { codeSplitting: false },
});
