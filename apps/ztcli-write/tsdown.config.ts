import { defineConfig } from "tsdown";

export default defineConfig({
  entry: { "ztcli-write": "src/index.ts" },
  platform: "node",
  target: "node22.12",
  format: "esm",
  fixedExtension: true,
  dts: false,
  // 原生凭据库与 undici 保持外置加载，其余工作区包与纯 JS 依赖打入单一产物。
  deps: {
    neverBundle: ["@napi-rs/keyring", "undici"],
    alwaysBundle: [/^@ztcli\//, "zod", "commander", "cheerio"],
    onlyBundle: false,
  },
  treeshake: {
    // 写包不调用富文本转 Markdown，显式标记 richtext 与 turndown 无模块副作用以便彻底摇树剔除。
    moduleSideEffects: (id) =>
      !/[/\\](?:richtext\.ts|turndown(?:[/\\]|$)|@mixmark-io[/\\]domino(?:[/\\]|$))/.test(id),
  },
  unbundle: false,
  outputOptions: { codeSplitting: false },
});
