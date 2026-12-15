# 安全政策（Security Policy）

## 1. 支持版本

| 版本    | 安全维护状态 |
| ------- | ------------ |
| `1.0.x` | 支持         |

## 2. 双包职责隔离与只读静态校验

为降低 AI 编程客户端在读取外部单据时遭遇间接提示注入（Indirect Prompt Injection）所带来的风险，`zentao-legacy-cli` 将只读查询与受限写入拆分为两个独立 npm 包：

- **独立只读包（`@mrhegit/ztcli-read` / `ztcli-read`）**：仅提供只读查询、附件下载、表单探测与本地草稿生成能力，依赖图中不包含 `@ztcli/protocol-write` 或任何业务写入逻辑。
- **独立受限写包（`@mrhegit/ztcli-write` / `ztcli-write`）**：按需单独安装，仅支持 5 个低风险受限写动作（`comment`、`task.start`、`effort.add`、`task.finish`、`bug.resolve`），并且受独立策略开关、预演摘要、出站防泄露、频控与哈希链审计约束。
- **只读包唯一 POST 路径**：`@mrhegit/ztcli-read` 全包仅允许 `GET`/`HEAD` 及唯一一处硬编码人工登录接口 `POST /user-login.json`（注销使用 `GET /user-logout.json`），不导出通用表单提交方法。
- **自动化只读隔离校验**：
  - `biome.json` 结合 `scripts/read-transport.grit` 在静态检查阶段拦截只读包内对 `@ztcli/protocol-write` 的导入、任意非登录 `fetch` 写入调用及 `process.getBuiltinModule` 等旁路调用；
  - `scripts/verify-read-isolation.mjs` 在每次构建后校验依赖声明、`node:child_process` 与 `node:vm` 文件级白名单、禁止动态代码执行与 `getBuiltinModule`/`binding`/`_linkedBinding` 绕过，扫描打包产物 `apps/ztcli-read/dist/ztcli-read.mjs` 确认不含业务写路由与写入标识，并验证 `--help` 仅注册 10 个只读子命令白名单。

## 3. 凭据、会话与访问策略治理

- **会话与可选凭据隔离存储**：`ztcli-read auth login` 仅限在独立交互终端（TTY）运行，不接受 `--password` 参数或管道输入。系统凭据库（`@napi-rs/keyring`，Linux 强制 `secret-service`）将短期会话（`ztcli.session.v1`）与可选登录密码（`ztcli.credential.v1`）分条目按 `origin|account` 绑定存储，单条编码严格 `<= 1024 B` UTF-8。会话标识仅通过 `Cookie` 请求头传递，禁止放入 URL 查询参数。
- **受控自动刷新登录**：当 `policy.json` 中 `session_refresh.enabled` 为 `true`（默认）且系统凭据库保存了密码时，仅在只读请求或写前只读预检阶段服务端返回会话失效（`SESSION_EXPIRED`）时，在跨进程 `session.lock` 保护下复查并最多触发一次自动登录（默认最小刷新间隔 60 秒）；并发进程会复用已刷新的最新会话而不重复登录。写 `POST` 发送后严禁触发自动刷新重试。若自动刷新被禅道认证拒绝，立即删除已保存密码与会话以防账号锁定；若是网络或 5xx 瞬时异常，则保留已保存密码。不希望保存密码时可使用 `ztcli-read auth login --no-save-password` 或将 `session_refresh.enabled` 设为 `false`。
- **无桌面 Linux / WSL2 显式降级**：当 Secret Service 不可用时，仅在交互终端经用户明确输入 `yes` 后使用 `$XDG_RUNTIME_DIR` 或 `/dev/shm` 受限目录保存会话（目录 `0700`、文件 `0600`，读写前通过 `lstat` 校验非符号链接与属主，超过 8 小时自动删除）；`tmpfs` 模式绝不保存登录密码。
- **默认拒绝（Fail-Closed）的本地访问策略（`~/.config/ztcli/policy.json`）**：
  - 默认 `allow_private_host: false`，锁定精确的外部 HTTPS 根域名 `allowed_host`，拒绝裸 IPv4/IPv6、单标签主机名、`.localhost`/`.local`/`.internal`/`.lan`/`.arpa` 后缀及跨站重定向，并在直连前通过 `assertSafeResolvedIp` 校验 DNS 解析返回的全部 IP（拒绝私网 RFC1918、CGNAT、ULA、回环与云元数据地址）；显式开启 `allow_private_host: true` 允许公司内网 HTTPS 站点时，在域名与 DNS 解析后仍永久拒绝本机回环（`127.0.0.0/8`、`::1`、`::ffff:127.0.0.0/104`、`0.0.0.0/8`、`localhost`）与链路本地/云元数据地址（`169.254.0.0/16`、`fe80::/10`、`fd00:ec2::254`、`100.100.100.200`）以及含 `user:pass@` 的 URL；
  - Unix/macOS 强制要求当前用户独占 `0400` 权限；Windows 强制要求只读属性，并校验配置目录与策略文件的 NTFS ACL，仅放行 `{ 当前用户, S-1-5-18 (SYSTEM), S-1-5-32-544 (Administrators) }` 受控特权主体，拒绝非特权主体及异常拒绝规则；
  - **Windows 写端强制完整 ACL 校验与运行态隔离**：运行态易变文件（`session.lock`、`runtime-state.json`、`acl-cache.json`、`write-rate.json`）隔离存放于 `~/.config/ztcli/run/`（`0700` 且校验非符号链接），避免修改父目录元数据，使日常只读查询可稳定复用带目录/文件 `inode`、`ctimeNs`、`mtimeNs` 与 `policy.json` SHA-256 指纹的 30 分钟校验缓存（`run/acl-cache.json`），任意指纹失配或过期立即回退完整校验；`ztcli-read` 的 `doctor`、`auth login`、`auth logout` 以及 **`ztcli-write` 的全部命令**（强制传入 `forceAclCheck: true`）均跳过缓存，每次执行完整 PowerShell ACL 校验；
  - 禁止仓库配置 `.ztcli.json` 或命令行参数覆盖站点地址或注入认证字段。
- **读限流与熔断保护**：内置本机令牌桶限流（5 req/s，突发 10）；连续 3 次请求异常暂停 30 秒，连续 2 次明确认证失败触发 10 分钟冷却暂停（网络或 5xx 异常不计入认证失败次数），降低触发禅道账号锁定的风险。

## 4. 受限写入安全控制（`@mrhegit/ztcli-write` / `@ztcli/protocol-write`）

- **`write_scope` 最小权限作用域校验**：
  - 策略默认 `write_scope.enabled: false`，未由人工显式启用时拒绝全部写入操作；
  - 严格校对 `allowed_write_actions` 白名单（仅可从 `comment`、`task.start`、`effort.add`、`task.finish`、`bug.resolve` 5 项动作中选择）；
  - 实体归属校验同时遵循 `read_scope.blocked_products` / `blocked_projects` 黑名单与 `write_scope.allowed_products` / `allowed_projects` 显式白名单；当同时配置两项白名单且实体同时具备产品与项目归属时，采用 AND 校验（两项均须命中）；
  - 默认启用 `only_assigned_to_me: true`，仅允许修改当前指派给登录账号本人的任务或缺陷；
  - 任意策略拒绝均写入 `phase: "denied"` 审计记录并返回 `POLICY_DENIED`（退出码 `4`），其中策略前置拒绝（DLP 扫描前）在审计中固定记录 `[策略拒绝，原文未记录]`，避免未脱敏内容进入日志。
- **`plan_digest` 与 `--if-match` 防并发覆盖及一次性防重放**：
  - `ztcli-write` 默认处于写入前预览模式（退出码 `9`），将目标站点、账号、动作、实体编号、实时状态锚点（`status`、`version`、`last_edited_date`、`assigned_to`、`consumed`、`left`）与规范化载荷计算为 `plan_digest`（`sha256:<64位小写十六进制>`），并原子写入一次性存根 `~/.config/ztcli/plans/<hex>.json`（`0600` 权限，有效期由 `plan_ttl_seconds` 控制，默认 300 秒，范围 `30..600`）；
  - 仅当传入 `--apply --if-match <plan_digest>` 时才允许提交，提交前重新拉取目标实体与表单探测并重算实时 `plan_digest`，核验存根存在、未过期（否则报 `PLAN_EXPIRED`）、未消费且状态与参数完全一致（否则报 `IF_MATCH_MISMATCH`）；
  - 在发起 HTTP `POST` 前，于跨进程互斥锁 `withSessionLock` 内二次核验并将存根原子标记为 `consumed: true`，防止并发重复提交与计划重放。
- **出站敏感信息防泄露（DLP）与高熵值拦截**：
  - 策略 Schema 强制要求 `dlp.enabled: true`，无法通过配置关闭；扫描前先剥离零宽字符与变体选择符以防绕过；
  - 内置规则拦截云厂商密钥（AWS、阿里云、腾讯云）、GitHub/AI 平台密钥、飞书/钉钉/企业微信 Webhook 令牌、`Bearer` 令牌、JWT、`zentaosid`、PEM 私钥块、数据库与中间件连接串、HTTP/HTTPS URL 内嵌凭据（`http_url_credentials`）、URL 查询串令牌（`url_query_secret`）及 `.env` / 行内 JSON/KV 敏感凭据；
  - 内置高熵字符串检测（长度 `>= 24`、同时包含大小写字母与数字且香农熵达到 `entropy_threshold`，默认 `4.5`），仅豁免常规 URL、路径与 40 位十六进制 Git 提交哈希；
  - 限制出站总文本大小（`max_text_bytes`，默认 `4096` 字节）与 Markdown 围栏代码块总大小（`max_code_block_bytes`，默认 `1536` 字节，未闭合围栏计至文末）；
  - 自定义拦截正则（`custom_blocked_patterns`）先经静态安全检查拒绝超长模式、反向引用与嵌套量词，再在独立 `node:vm` 上下文以 `100 ms` 超时执行，异常或超时按默认拒绝阻断；
  - 命中拦截时返回 `DLP_BLOCKED`（退出码 `4`），审计日志仅记录规则名与占位提示 `[已由 DLP 阻断，原文未记录]`，绝不记录原始敏感片段。
- **企业版未知必填字段保护**：写前实时探测目标表单，若发现不在内置字段白名单内的必填自定义字段，直接抛出 `UNKNOWN_REQUIRED_CUSTOM_FIELD`（退出码 `2`）阻断自动提交，引导改用 `ztcli-read draft` 人工在网页补全。
- **写频控与单次非幂等 POST 超时不重试**：
  - 独立维护 `~/.config/ztcli/run/write-rate.json`（`0600` 权限，受 `withSessionLock` 保护），强制检查最小写入间隔（`min_interval_ms`）、10 分钟上限（`max_writes_per_10min`）与 24 小时上限（`max_writes_per_day`）；状态文件损坏时返回 `POLICY_INVALID` 且拒绝自动重置计数；
  - 写请求强制要求 TLS 1.2+ 与证书校验，复用支持代理与 DNS 解析后 IP 校验的受控传输层，使用 `redirect: "manual"`、单次超时 `15000 ms`、响应体上限 `2 MiB`，识别 `/user-deny` 为 `FORBIDDEN`（退出码 `4`），并拦截写响应中的跨站 HTTP 重定向与跨站脚本跳转（`SECURITY_CROSS_ORIGIN_REDIRECT`）；
  - 非幂等 `POST` 严禁自动重试：网络超时、连接中断或写后回读核验失败时立即记录 `phase: "unknown"` 审计并返回 `WRITE_RESULT_UNKNOWN`（退出码 `8`，`retryable: false`、`requires_human: true`），交由人工只读核对。
- **只追加 SHA-256 哈希链审计日志**：
  - 每次受限写入的 `pre_commit`、`post_commit`、`denied` 与 `unknown` 事件均在 `withSessionLock` 内以 `O_APPEND | O_CREAT | O_WRONLY`（POSIX 下叠加 `O_NOFOLLOW`）模式写入 `~/.config/ztcli/audit.jsonl`（`0600` 权限）并调用 `datasync()`；
  - 每条记录通过 `entry_hash = sha256(prev_hash + canonicalJson(bodyWithoutHash))` 与前序记录链接（首条 `prev_hash` 为 64 个 `0`），记录操作账号、系统用户、PID/PPID、目标对象、计划摘要、写前状态哈希、脱敏摘要与执行结果；
  - 当 `audit.jsonl` 达到 `10 MiB` 时自动归档为当月只读文件 `audit-YYYYMM.jsonl`（`0400` 权限，同月多次归档自动递增序号为 `audit-YYYYMM-001.jsonl`，绝不覆盖已有归档以保持跨文件链连续性）；随时可运行 `ztcli-read doctor --verify-audit -o json` 校验全链完整性。

## 5. 输出脱敏、不可信数据标识与附件校验

- **全局输出脱敏**：覆盖双 CLI 的 `stdout`、`stderr`、错误详情、审计摘要与 `-o raw-json`，自动遮蔽 `zentaosid`、`sessionID`、`PHPSESSID`、`keepLogin`、`password`、`verifyRand`、`Authorization`、`Set-Cookie` 与代理凭据；剥离 ANSI 终端转义序列、Unicode 双向控制字符（`U+202A–202E`、`U+2066–2069`）、Unicode 标签字符（`U+E0000–U+E007F`）与变体选择符。
- **不可信数据边界标识**：所有来自禅道的正文、表格、评论、差异记录、附件名、写响应标题、服务端错误摘录及本地 Git 提交摘要均清洗后包裹在 `<untrusted_zentao_data ...>...</untrusted_zentao_data>` 中，并对内容中的伪造闭合标签执行转义。
- **图片、附件与 Git 仓库安全校验**：
  - 正文站内图片严格校验同源与文件魔数（仅允许 PNG、JPEG、WebP、GIF，单张 `<= 10 MiB`，单次最多 20 张且累计 `<= 30 MiB`）；外链或非白名单图片拦截下载并记录警告，不中断正文读取；
  - `file download` 仅允许安全图片与常见办公文档、文本日志与压缩包（`<= 10 MiB`、`0600` 权限），按扩展名与文件魔数拒绝 `.exe`/`.bat`/`.cmd`/`.ps1`/`.sh`/`.js`/`.html`/`.svg` 及 PE/ELF/Mach-O/脚本头载荷；
  - 凡位于 Git 工作树内的任意缓存、附件或草稿输出路径，写入前强制执行 `git check-ignore -q` 校验，未忽略时直接拒绝写入（`GITIGNORE_MISSING`）；调用 `git` 时禁用 `core.fsmonitor` 与 `core.hooksPath`。

## 6. AI 编程客户端权限建议

- 禁止 AI 客户端执行 `ztcli-read auth` 子命令或读写 `~/.config/ztcli/` 目录。
- **`ztcli-write` 的所有命令必须配置为人工审批（`ask` / `prompt`），严禁加入自动允许列表。**
- 将 `ztcli-read file` 与 `ztcli-read skill` 配置为需人工确认后执行。
- 面向 AI 客户端仅使用通过 `npm install -g` 安装的全局 `ztcli-read` 与 `ztcli-write` 可执行命令。

## 7. 报告安全问题

如发现潜在安全漏洞、权限绕过或敏感信息泄漏风险，请不要在公开 Issue、PR 或讨论区张贴真实公司域名、Cookie、会话日志、凭据片段或内部业务截图。请通过仓库的 **GitHub Private Vulnerability Reporting（Security Advisories）** 私密提交复现步骤与影响范围，维护者将在核实后尽快处理并发布修复版本。
