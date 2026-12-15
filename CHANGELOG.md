# 变更日志（Changelog）

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 与语义化版本规范。

## [1.0.0] - 2026-12-15

### Added

- **独立只读 CLI（`@mrhegit/ztcli-read` / `ztcli-read`）**：基于 8 包 pnpm 工作区架构构建，提供 10 个只读查询与本地草稿子命令（`auth`、`doctor`、`my`、`task`、`story`、`bug`、`file`、`draft`、`probe`、`skill`），支持 `my tasks|stories|bugs`（`my stories` 支持 `--product` 过滤）、`task view --full` 与 `bug view --full` 联查关联需求、任务子任务（`children`）与历史变更差异（`change.diff`）渲染，并通过静态规则与产物扫描严格保证只读隔离。
- **独立受限写 CLI（`@mrhegit/ztcli-write` / `ztcli-write`）与写协议包（`@ztcli/protocol-write`）**：仅外置 `@napi-rs/keyring` 与 `undici` 两项运行依赖（不含 `turndown`），提供 5 个低风险受限写命令（`comment`、`task start`、`effort add`、`task finish`、`bug resolve`，其中 `effort add --bug` 可省略 `--left`、`bug resolve` 非 `fixed` 时可省略 `--resolved-build`），默认运行在写入前预览模式（退出码 `9`），须携带预览返回的 `--apply --if-match <plan_digest>` 提交并执行写后回读核验；支持 `--text`/`--work`、`--file`（UTF-8，自动剥离 BOM）与 `--stdin` 互斥输入管道。
- **写入安全控制、出站 DLP 与只追加哈希链审计日志**：
  - `write_scope` 默认关闭，支持产品/项目白名单（同时配置且实体具双归属时执行 AND 校验）、黑名单、动作白名单与 `only_assigned_to_me` 指派约束；策略前置拒绝审计不记录未脱敏原文；
  - `plan_digest` 绑定实体状态锚点与载荷并保存一次性计划存根（`~/.config/ztcli/plans/<hex>.json`，默认 300 秒过期），在跨进程锁内与写频控协同校验并消费以防并发覆盖与重放；
  - 出站敏感信息防泄露（DLP）强制启用，拦截常见云厂商/平台密钥、Webhook、JWT、私钥、数据库连接串、URL 凭据与查询令牌、`.env` / 行内敏感键值、高熵字符串与超长文本/代码块，支持在超时沙箱中执行自定义拦截正则；
  - 实时表单探测拦截企业版未知自定义必填字段（`UNKNOWN_REQUIRED_CUSTOM_FIELD`）；
  - 独立写频控（`~/.config/ztcli/run/write-rate.json`）、DNS 解析后 IP 安全校验与单次非幂等 POST 超时不重试机制（异常转 `WRITE_RESULT_UNKNOWN`，退出码 `8`）；
  - 只追加 SHA-256 哈希链审计日志（`~/.config/ztcli/audit.jsonl`，满 10 MiB 归档为只读 `audit-YYYYMM.jsonl` 或同月递增序号 `audit-YYYYMM-001.jsonl`），支持通过 `ztcli-read doctor --verify-audit` 校验全链完整性；
  - 运行态易变文件（`session.lock`、`runtime-state.json`、`acl-cache.json`、`write-rate.json`）隔离存放于 `~/.config/ztcli/run/` 以稳定命中 Windows 只读查询 ACL 缓存；Windows 下 `ztcli-write` 全部命令强制执行完整 NTFS ACL 校验。
- **会话与凭据库自动刷新机制**：基于 `@napi-rs/keyring` 分条目隔离存储短期会话（`ztcli.session.v1`）与可选登录密码（`ztcli.credential.v1`），支持 `auth login [--no-save-password]`、`auth status`、`auth check [--no-refresh]` 与 `auth logout` 双清零；只读与写前只读预检阶段在跨进程锁与冷却期保护下最多自动刷新一次，认证失败立即清除已存密码防锁号，网络/5xx 瞬时故障保留密码；Linux `tmpfs` 降级模式不存密码且严格执行 8 小时过期清理。
- **禅道企业版 4.1.3 / 开源版 12.5.x 只读协议适配（`@ztcli/protocol-read`）**：支持 `PATH_INFO` 白名单路由、双层 JSON 解包与 MD5 完整性校验、Zod v4 PHP 弱类型转换与非空数组字典兼容、解析失败输出脱敏字段路径诊断、多态响应状态归一化、只读表单字段探测（`probe`，支持 `--entity task|bug`）以及 `story_version_drift` 版本偏差检测。
- **上下文控长与富文本多模态处理**：支持冗余字典裁剪与名称解析、`--history-limit`（支持 `0`）、Markdown/表格视图按实体整块包裹 `<untrusted_zentao_data>` 标签、超 `16 KiB` 自动写入临时文件（按输出格式保存为 `spill.md` 或 `spill.json`，复用 `--image-dir` 并在 Markdown 溢出时于 `stderr` 提示路径）、简单表转 GFM 与合并单元格保留安全 HTML `<table>`、Base64 内联图片自动剥离、站内 `{id.ext}` 占位符解析、外链图片拦截降级以及安全附件下载（`file download`）。
- **Git 集成与本地草稿生成**：支持只读与受限写命令的 Git 分支单号推断、仓库级 `.ztcli.json` 安全配置校验、基于 `git log --no-merges --stat` 的分节报工与解决说明草稿，以及复杂新建、变更与评审的禅道网页链接生成。
- **Agent Skill 套件（`skills/zentao-legacy-cli/`）**：提供兼容 Codex、Claude Code 与 Cursor 的精炼主说明 `SKILL.md` 及 4 份按需参考文档，覆盖只读查询与受限写入闭环，支持显式非覆盖导出（`skill export`，附文件 SHA-256 校验值）与 `doctor` 语义化版本双向兼容性检查。
- **测试与本地联调支持**：覆盖安全与协议契约单元测试、只读与受限写双端本地回环端到端测试、只读隔离校验脚本（`scripts/verify-read-isolation.mjs`）以及本机禅道 12.5.3 Docker 联调配置（`tests/docker/docker-compose.zentao125.yml`，绑定 `127.0.0.1:18080:80`）。
