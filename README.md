# zentao-legacy-cli

面向 **禅道企业版 4.1.3**（及同代开源版 12.5.x / 旧版 ZenTaoPHP `PATH_INFO` 协议栈）的 **物理双边界 TypeScript CLI + AI Agent Skill** 工程套件，专为 Codex、Claude Code、Cursor 等 AI 编程工具与研发终端设计。

> 当前状态：**设计冻结与交接就绪（M1 开发待启动）**。详细技术架构与契约请查阅 [`docs/DESIGN.md`](./docs/DESIGN.md)，分阶段实施与验收指引请查阅 [`docs/CODEX_HANDOFF.md`](./docs/CODEX_HANDOFF.md)。

## 核心设计理念

1. **物理双边界隔离（对抗 AI 读写同权与间接提示注入）**：
   - `ztcli-read`：物理只读 CLI，编译期与依赖图层面不包含任何业务写代码，可按需配置为 AI 宿主 Allowlist 自动放行；
   - `ztcli-write`：物理受限写 CLI，仅开放 4 类高频低风险写入（追加备注、开始任务、登记工时、任务完工/解决 Bug），永不加入免审批白名单，强制叠加「宿主原生人工审批弹窗 + 只读 `policy.json` 作用域锁 + `plan_digest`/`--if-match` 防 TOCTOU + 出站 DLP 密钥扫描 + `O_APPEND` 哈希链审计日志」。
2. **复杂建单交回 Web UI**：新建/变更/评审需求、新建复杂任务/Bug、删除与批量编辑不进入 CLI 写接口，由 `ztcli-read draft` 输出结构化 Markdown 草稿与禅道 4.1.3 对应页面 Web 深链接。
3. **专为旧版 ZenTaoPHP 4.1.3 与多模态 AI 打造**：
   - 两层 JSON 解包 + `md5` 完整性校验 + Zod v4 PHP 弱类型容错解码；
   - 多态响应归一化（处理 HTTP 200 登录脚本、JS `alert()`/`locate()` 与 302 跳转）；
   - 字典消肿、Budgeted `--full` 与超长自动 Spill-to-File（>16KB），避免宿主终端截断；
   - 复杂合并单元格表格保留精简安全 HTML `<table>`，Base64 内联图自动剥离落盘，配套 `skills/zentao-413/` 强制多模态读图与不可信数据隔离。
4. **安全凭据治理**：仅在 OS 系统凭据库（`@napi-rs/keyring`）中保存 `< 1 KB` 短生命周期 `zentaosid`，不持久化主密码、不自动持密重登、不静默降级明文。

## 技术栈

- **运行时**：Node.js `>=22.12.0` LTS（ESM）
- **工程化**：pnpm Workspace Monorepo、`tsdown`、`vitest@5`、`@biomejs/biome`
- **核心依赖**：`commander@15`、`zod@4`、`cheerio`、`turndown`、`@napi-rs/keyring`

## 目录规划

- `packages/domain` — 纯领域模型（与 4.1.3 协议完全解耦）
- `packages/security` — 跨平台凭据库、`policy.json` 门禁、出站 DLP、脱敏管线与审计日志
- `packages/protocol-read` — 禅道 4.1.3 只读协议、多态归一化、`form_probe` 与富文本引擎
- `packages/protocol-write` — 4 类受限写协议（仅 `apps/ztcli-write` 可依赖）
- `packages/cli-shared` — 统一 JSON 信封、退出码 `0~9`、错误自愈与 Git 分支推断
- `apps/ztcli-read` — 物理只读 CLI 入口
- `apps/ztcli-write` — 物理受限写 CLI 入口
- `skills/zentao-413` — 与 CLI 同仓同版本的 Agent Skill 套件
- `docs/` — 完整架构设计文档与分阶段交接指南

## 开源协议

[MIT](./LICENSE)
