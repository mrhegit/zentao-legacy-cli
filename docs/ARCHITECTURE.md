# 系统架构与协议说明

本文档面向维护者与贡献者，说明 `zentao-legacy-cli` 的工作区包结构、读写职责隔离、禅道企业版 4.1.3 只读与受限写协议适配、出站防泄露与审计哈希链规范、富文本与附件处理、CLI 输出契约、会话安全模型及自动化测试架构。

---

## 1. Monorepo 包划分与双包隔离架构

项目基于 pnpm Workspace 构建（根工作区 + 5 个内部共享包 + 2 个独立可发布 CLI 应用，共 8 个工作区包），采用「领域模型与协议传输对象分离（Domain ≠ Wire DTO）」及「只读与受限写独立打包」的分层设计：

| 包 / 应用                 | 包名                    | 职责与依赖边界                                                                                                                         |
| ------------------------- | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `.`（工作区根）           | `zentao-legacy-cli`     | 私有根工作区，统一管理构建、测试、只读隔离校验、Biome 与 TypeScript 工具链                                                             |
| `packages/domain`         | `@ztcli/domain`         | 纯 TypeScript 领域模型（`Summary`、`Detail`、`HistoryEntry`、`storyVersionDrift`）、错误码与退出码 `0~9`；零 I/O 与协议依赖            |
| `packages/security`       | `@ztcli/security`       | `policy.json` 严格 Schema 与权限/ACL 校验、系统凭据库与受限 tmpfs 会话存储、跨进程文件锁、读限流熔断、全局脱敏、不可信封装与审计校验   |
| `packages/protocol-read`  | `@ztcli/protocol-read`  | 禅道 4.1.3 `PATH_INFO` 只读路由、双层 JSON 解包与 MD5 校验、Zod v4 PHP 弱类型转换、多态响应归一化、只读表单探测、富文本转换与受控缓存  |
| `packages/protocol-write` | `@ztcli/protocol-write` | 禅道 4.1.3 受限写协议、`write_scope` 作用域与写频控、出站 DLP 扫描、`plan_digest` 一次性计划存根、单次 POST 写提交、回读核验与审计写入 |
| `packages/cli-shared`     | `@ztcli/cli-shared`     | 统一 JSON 输出信封、细粒度错误恢复提示、超长内容写入文件摘要、Git 安全调用与分支单号推断                                               |
| `apps/ztcli-read`         | `@mrhegit/ztcli-read`   | 独立可发布的只读 CLI npm 包；仅依赖 `domain`、`security`、`protocol-read`、`cli-shared` 及 3 项外置运行依赖                            |
| `apps/ztcli-write`        | `@mrhegit/ztcli-write`  | 独立可发布的受限写 CLI npm 包；依赖上述 5 个内部包与 2 项外置运行依赖，默认处于写入前预览模式                                          |

### 独立 npm 包构建与 Skill 双路径加载

- 两个 CLI 应用均使用 `tsdown` 将工作区源码与 `zod`、`commander`、`cheerio` 打包为单文件 ESM 入口：
  - `apps/ztcli-read/bin/ztcli-read.mjs` → `apps/ztcli-read/dist/ztcli-read.mjs`
  - `apps/ztcli-write/bin/ztcli-write.mjs` → `apps/ztcli-write/dist/ztcli-write.mjs`
- 两个包通过 `deps.neverBundle` 仅外置极少量运行时依赖：
  - `@mrhegit/ztcli-read` 外置 3 项：`@napi-rs/keyring`（平台原生 `.node` 模块）、`undici`（HTTP 代理与 DNS 校验连接池）与 `turndown`（HTML 转 Markdown 库，避免其底层 DOM 实现进入只读打包产物）；
  - `@mrhegit/ztcli-write` 仅外置 2 项：`@napi-rs/keyring` 与 `undici`（`richtext.ts` 将 `TurndownService` 改为惰性单例，使写包打包时彻底剔除 `turndown`）。
- 根目录 `skills/zentao-legacy-cli/` 为 Skill 唯一源码真源，根 `README.md` 与 `LICENSE` 为发包元信息唯一真源。构建与 `prepack` 阶段由 `scripts/sync-read-skill.mjs` 同步 Skill 至 `apps/ztcli-read/skills/zentao-legacy-cli/`，由 `scripts/sync-pkg-meta.mjs` 将根 `README.md` 与 `LICENSE` 同步至对应 CLI 包目录（同步副本均已列入 `.gitignore`）。`apps/ztcli-read/src/local.ts` 在运行时优先定位包内 `../skills/zentao-legacy-cli/`，不存在时再回退至工作区根目录 `../../../skills/zentao-legacy-cli/`。

### 编译期与构建产物只读隔离

- `packages/protocol-read` 与 `apps/ztcli-read` 全链仅允许发送 `GET`/`HEAD` 及**唯一 1 处硬编码人工登录请求 `POST /user-login.json`**（登出为 `GET /user-logout.json`），不导出通用表单提交函数。
- 静态与构建校验由 `biome.json`（含 `noRestrictedImports` 禁止只读包导入 `@ztcli/protocol-write`，以及 `scripts/read-transport.grit` 传输约束）与 `scripts/verify-read-isolation.mjs` 共同执行，确保依赖树、源码 AST、打包产物文本及运行时 `--help` 注册命令严格符合 10 项只读子命令白名单。

---

## 2. 禅道企业版 4.1.3 只读协议适配（`@ztcli/protocol-read`）

### 2.1 PATH_INFO 白名单路由

- 所有请求均基于 `policy.allowed_host`（默认严格外部 HTTPS 根域名；显式配置 `allow_private_host: true` 时允许公司内网 HTTPS 主机，仍永久封禁本机回环、链路本地/云元数据地址及含 `user:pass@` 的 URL）与固定模块/方法白名单拼接 `/{module}-{method}[-{args}...].{ext}`；实体编号严格校验 1 至 10 位正整数。列表路由支持 `my tasks`、`my stories`（支持 `--product <id>` 过滤）与 `my bugs`。
- `createSafeDispatcher(policy)` 统一管理网络传输层：存在代理环境变量时复用 `EnvHttpProxyAgent`，直连时通过 `undici` `Agent({ connect: { lookup } })` 对 DNS 解析返回的全部 IP 调用 `@ztcli/security` 的 `assertSafeResolvedIp(ip, policy.allow_private_host)` 校验（永久拒绝回环、未指定与云元数据地址，`allow_private_host: false` 时同时拒绝私网地址与 CGNAT/ULA），并由 `Reader` 实例缓存复用连接池（调用 `close()` 释放）。`fetch` 固定使用 `redirect: "manual"`，禁止跳过 TLS 证书校验（要求 TLS 1.2+），默认 JSON 响应体上限 `16 MiB`。

### 2.2 双层 JSON 解包与 MD5 完整性校验

旧版禅道 JSON 接口返回结构通常为 `{ status: "success", data: "<JSON字符串>", md5: "<32位十六进制>" }`：

1. 若外层存在非空 `md5` 且 `data` 为字符串，计算 `data` 原始 UTF-8 字节的 MD5 并比对；不匹配即拒绝解析并抛出 `PROTOCOL_INTEGRITY_ERROR`（退出码 `1`）。
2. 对 `data` 执行二次 `JSON.parse()`（若为对象则兼容透传），再经 Zod v4 清洗映射为 `@ztcli/domain` 实体。

### 2.3 Zod v4 PHP 弱类型解析与字典裁剪

针对 PHP `json_encode` 的典型特征提供专用组合器（`packages/protocol-read/src/wire.ts`）：

- `phpBool`：兼容 `true`/`false`、`0`/`1`、`"0"`/`"1"`、`"yes"`/`"no"` 及空白字符串（先 `.trim()`）；
- `phpInt` / `phpIntOptional` / `phpFloat`：兼容字符串数字、空串、`false` 与 `null`；
- `phpNullableDate`：将 `"0000-00-00*"` 归零日期归一化为 `null`；
- `phpMapOrEmptyArray`：兼容 PHP 空数组 `[]` 与非空顺序数组（按索引映射为键值对象）；
- `dictionaryValue` 忽略 `null`/`false`/`number` 异常值；`parseDetail` 对 `actions`/`efforts`/`files` 优先保留非空集合，防止顶层空数组覆盖实体内嵌数据；同步解析任务子任务列表（`children`）与缺陷关联需求/任务编号（`story_id`/`task_id`）。
- Zod 校验失败时，`decode()` 在 `PROTOCOL_PARSE_ERROR` 错误的 `details.invalid_fields` 中返回脱敏后的出错字段路径与原因（最多 8 条，不包含原始字段值）。
- **冗余字典裁剪与名称解析**：`entities.ts` 在转换阶段就地将 `assignedTo`、`openedBy`、`module`、`project`、`product` 解析为 `{ account, realname }` 或 `{ id, name }`，随后丢弃顶层全量 `users`/`modules`/`projects`/`products` 字典表，显著减少无效数据体积。

### 2.4 多态响应归一化

ZenTaoPHP 在认证失效或业务错误时经常返回 HTTP 200 HTML/JS 或 302 重定向。`normalizeResponse` 按优先级统一判定：

1. **3xx 重定向**：跨源立即报 `SECURITY_CROSS_ORIGIN_REDIRECT`（退出码 `4`）；指向 `/user-login` 报 `SESSION_EXPIRED`（退出码 `3`）；指向 `/user-deny` 或包含 `m=user&f=deny` 报 `FORBIDDEN`（退出码 `4`）；在 `Reader.logout()` 中将同源跳转至登录页视为 `server_revoked: true`。
2. **HTTP 200 登录与拒绝页检测**：命中登录表单、跳转目标包含 `user-login`/`f=login` 或缺少业务主 `<form>` 时判为 `SESSION_EXPIRED`；命中 `/user-deny` 或 `m=user&f=deny` 判为 `FORBIDDEN`。
3. **JSON 业务错误**：解析 `{ result: "fail", message }`，经 `rejectMessage()` 按提示语义分别映射为 `SESSION_EXPIRED`、`FORBIDDEN`、`STATE_CONFLICT` 或默认 `VALIDATION_ERROR`，并提取字段列表与脱敏 `server_excerpt`。
4. **HTML 内嵌 JS 提示**：匹配 `alert('...')` 与 `js::error('...')`（支持转义引号），同样交由 `rejectMessage()` 按提示文本映射为 `SESSION_EXPIRED`、`FORBIDDEN`、`STATE_CONFLICT`，默认映射为 `VALIDATION_ERROR`，附带脱敏后的 `server_excerpt`。
5. **HTTP 状态码**：`401`→`3`、`403`→`4`、`404`→`5`、`429`/`5xx`→`7`（只读查询对 `429`/`5xx` 最多指数退避重试 2 次）。

### 2.5 只读表单探测（`probe.ts`）

`ztcli-read probe <module> <action> [id] [--entity task|bug]` 与 `ztcli-write` 写前预检共享 `parseForm` / `assertKnownFields`：

- 依次尝试只读 GET `?onlybody=yes` 与完整表单页；
- 提取表单控件名称、类型、默认值、`<select>` 合法选项与必填标记（按单列 `td -> prev("th.required")` 精准判定，避免双列表格误判）；
- 将隐藏令牌与密码控件值脱敏为 `null`（仅暴露存在性）；
- 识别不在内置字段白名单内的企业版自定义必填项并输出于 `unknown_required`；写入路径调用 `assertKnownFields()`，非空即抛出 `UNKNOWN_REQUIRED_CUSTOM_FIELD`（退出码 `2`）。

---

## 3. 受限写入协议与安全控制（`@ztcli/protocol-write` / `@mrhegit/ztcli-write`）

`@ztcli/protocol-write` 由 5 个核心模块构成：`writer.ts`（写流程编排与表单映射）、`guard.ts`（策略作用域与写频控）、`dlp.ts`（出站敏感信息拦截）、`plans.ts`（状态锚点与一次性计划存根）、`audit.ts`（只追加哈希链审计日志）。`apps/ztcli-write/src/index.ts` 负责命令解析、UTF-8 文本输入管道（`--text`/`--work`、`--file`、`--stdin` 互斥并自动剥离 BOM）、强制全量 ACL 策略加载与结构化输出。

### 3.1 禅道 4.1.3 写路径端点与表单字段映射

所有写请求均以 `application/x-www-form-urlencoded; charset=UTF-8` 编码提交，附带 `Cookie: zentaosid=<sid>` 与 `X-Requested-With: XMLHttpRequest`：

| CLI 子命令    | 策略动作名    | 写前表单探测路径                                 | POST 提交端点                                   | 前置状态条件                    | 提交表单字段映射                                                                                                               | 写后回读核验依据                                        |
| ------------- | ------------- | ------------------------------------------------ | ----------------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| `comment`     | `comment`     | `probe(entity, "view", id)`                      | `/action-comment-{task\|bug}-{id}.json`         | 实体存在且命中作用域            | `comment`                                                                                                                      | 最新历史记录 ID 递增、历史条数增加或编辑时间变化        |
| `task start`  | `task.start`  | `probe("task", "start", id)`                     | `/task-start-{id}.json`                         | `detail.status === "wait"`      | `consumed`、`left`、`realStarted`、`comment?`、可选隐藏 `uid`                                                                  | `status === "doing"`、状态变化、`left` 变化或编辑时间变 |
| `effort add`  | `effort.add`  | `probe("effort", "createForObject", id, entity)` | `/effort-createForObject-{task\|bug}-{id}.json` | 实体存在且命中作用域            | `id[]`、`dates[]`、`consumed[]`、`left[]`（任务必填；缺陷可选，无该控件时不提交）、`work[]`、`objectType[]`、`objectID[]`      | `efforts.length` 增加、`consumed`/`left` 或编辑时间变化 |
| `task finish` | `task.finish` | `probe("task", "finish", id)`                    | `/task-finish-{id}.json`                        | 非 `done` / `closed` / `cancel` | `currentConsumed`、`consumed`（原已消耗 + 本次消耗，4 位小数精度）、`assignedTo`、`finishedDate`、`comment?`、可选 `uid`       | `status === "done"`、`consumed` 变化或编辑时间变化      |
| `bug resolve` | `bug.resolve` | `probe("bug", "resolve", id)`                    | `/bug-resolve-{id}.json`                        | `detail.status === "active"`    | `resolution`、`resolvedBuild?`（`fixed` 或表单必填时必传）、`resolvedDate`、`duplicateBug?`、`assignedTo?`、`comment?`、`uid?` | `status === "resolved"`、状态变化或编辑时间变化         |

- **隐藏 `uid` 与默认日期字段处理**：`task.start`、`task.finish` 与 `bug.resolve` 表单中若探测到非敏感隐藏控件 `uid`，优先使用表单默认值，否则使用由 `plan_digest` 派生的确定性 16 位十六进制标识（`planDigest.slice(7, 23)`）；`realStarted`、`finishedDate`、`resolvedDate` 优先使用表单默认值，缺省时回退本地日期/时间。
- **下拉枚举、指派人与 `comment` 探测**：`bug.resolve` 根据实时 `formProbe` 校验 `resolution` 与 `resolvedBuild` 是否位于 `<select>` 可选值内；`task.finish` 与 `bug.resolve` 未显式传 `--assigned-to` 时，依次回退表单默认 `assignedTo`、实体创建人（`detail.opened_by.account`）及当前登录账号（`task.finish`）。`comment` 探测优先匹配 `form[action*="action-comment"]`，在视图页未渲染独立评论表单时允许降级跳过自定义字段依赖。

### 3.2 写入前预览与提交生命周期

1. **预览阶段（`executeWritePreview`，退出码 `9`）**：
   - `prepareWrite()` 依次执行：参数基础校验 → `assertWritePolicyEnabled`（开关与动作白名单；拒绝时审计摘要固定写 `[策略拒绝，原文未记录]`）→ `scanOutboundDlp`（出站 DLP 扫描）→ 只读拉取目标实体 `reader.detail()` 与状态锚点提取 → `assertWriteEntityScope`（产品/项目黑名单、显式白名单及双白名单同时配置时的 AND 校验、指派人约束）→ `probeActionForm` + `assertKnownFields`（表单探测与未知必填检查）→ 构建表单载荷、副作用警告与 `plan_digest`；
   - `savePlanStub()` 在 `withSessionLock` 内校验目录安全性、惰性清理过期超过 24 小时的旧存根并原子写入 `~/.config/ztcli/plans/<hex>.json`（`0600` 权限，有效期 `policy.plan_ttl_seconds`，默认 300 秒，`consumed: false`）；
   - 输出 `WritePreviewResult`（含 `plan_digest`、`expires_at`、`state_anchor`、`endpoint`、`payload`、`form_probe`、`side_effect_warnings`、`apply_command`），进程退出码固定为 `9`。
2. **提交阶段（`executeWriteApply`，退出码 `0`）**：
   - 校验 `--if-match` 格式并重新运行 `prepareWrite()` 获取实时实体状态与实时 `plan_digest`；
   - `verifyPlanStub()` 校验存根存在、未消费、未过期且 `liveDigest === ifMatchDigest`；
   - `assertTlsStrict()` 校验 TLS 1.2+ 与证书校验启用；
   - 在同一 `withSessionLock` 临界区内先检查写频控（`~/.config/ztcli/run/write-rate.json`，不写盘）→ 二次核验并原子消费计划存根（`consumed: true`）→ 写入频控计数，避免频控失败误烧存根或并发双提交；
   - 写入 `phase: "pre_commit"` 审计记录；
   - 实时调用惰性 `getSid()` 获取最新会话标识（确保写前自动刷新后的新 `sid` 生效），通过 `createSafeDispatcher(policy)` 发起单次非幂等 `POST`（`redirect: "manual"`，超时 `15000 ms`，响应体上限 `2 MiB`，严禁自动重试）。响应校验识别同源 302 重定向与旧版禅道 `<script>` 内的同源刷新/跳转脚本，将 `/user-deny` 映射为 `FORBIDDEN`（退出码 `4`），拦截跨站重定向/脚本跳转（`SECURITY_CROSS_ORIGIN_REDIRECT`）及登录跳转（`SESSION_EXPIRED`）；
   - 网络异常、超时或响应读取异常立即记录 `phase: "unknown"` 审计并抛出 `WRITE_RESULT_UNKNOWN`（退出码 `8`，`retryable: false, requires_human: true`）；
   - POST 成功后通过 `reader.detail()` 回读最新实体状态，比对 `verifyReadbackChanged()` 生成 `readback_verified`，写入 `phase: "post_commit"` 审计并返回 `WriteApplyResult`（回读失败同样转 `WRITE_RESULT_UNKNOWN`）。

### 3.3 状态锚点与计划摘要规范（`plans.ts`）

- `StateAnchor` 包含 6 个字段：`{ status, version, last_edited_date, assigned_to, consumed, left }`。
- `pre_state_hash = "sha256:" + sha256(canonicalJson(state_anchor))`。
- `plan_digest = "sha256:" + sha256(canonicalJson({ v: 1, origin, account, action, entity_type, entity_id, state_anchor, payload }))`。
- `canonicalJson()` 对对象键按字典序稳定排序并剥离 `undefined` 属性，确保跨平台与不同参数顺序下摘要完全一致。

### 3.4 出站敏感信息防泄露（`dlp.ts`）

- 策略强制 `dlp.enabled: true`，扫描前先剥离零宽字符（`U+200B–200F`、`U+202A–202E`、`U+2060–2069`、`U+FEFF`、`U+E0000–E007F` 等）与变体选择符。
- 规则集合包含：云厂商与平台密钥（`cloud_aws_key`、`cloud_aliyun_key`、`cloud_tencent_key`、`platform_github_token`、`platform_ai_key`、`im_webhook_token`）、会话与私钥（`auth_bearer_token`、`auth_jwt`、`auth_zentaosid`、`private_key_block`）、数据库与中间件连接串（`db_connection_string`）、HTTP/HTTPS URL 凭据（`http_url_credentials`）、URL 查询串令牌（`url_query_secret`）、`.env` 风格与行内 JSON/KV 敏感凭据、高熵字符串（`high_entropy_secret`，长度 `>= 24` 且含大小写字母与数字、香农熵 `>= entropy_threshold`，豁免 URL、路径与 40 位十六进制 Git commit hash）、出站总字节数上限（`max_text_bytes_exceeded`）与 Markdown 围栏代码块字节数上限（`max_code_block_bytes_exceeded`）。
- 用户自定义规则（`custom_blocked_patterns`）先经静态复杂度检查（限制长度 `<= 256`、禁止反向引用与嵌套/多层括号量词），再在 `node:vm` `runInNewContext` 中以 `100 ms` 超时隔离运行；异常或超时按默认拒绝记为 `custom_pattern_unsafe_<i>` 拦截。

### 3.5 只追加哈希链审计日志规范（`audit.ts` & `verifyAudit`）

- **存储位置与写入方式**：活跃日志位于 `~/.config/ztcli/audit.jsonl`（`0600` 权限），每次写入在 `withSessionLock` 保护下校验目录与属主，按文件尾 8 KiB 分块倒读末行获取前序哈希，再以 `O_APPEND | O_CREAT | O_WRONLY`（POSIX 下追加 `O_NOFOLLOW`）追加一行 JSONL 并调用 `handle.datasync()`。
- **轮转与只读归档**：当 `audit.jsonl` 体积达到 `10 MiB` 时，自动重命名为当月归档文件 `audit-YYYYMM.jsonl` 并设置 `0400` 只读权限；同月多次达到上限时按递增序号归档为 `audit-YYYYMM-001.jsonl`、`audit-YYYYMM-002.jsonl`，绝不覆盖已有归档以确保跨文件哈希链连续。
- **记录结构（`AuditRecord`）**：

  ```json
  {
    "ts": "2026-12-15T08:11:00.000Z",
    "event_id": "550e8400-e29b-41d4-a716-446655440000",
    "phase": "post_commit",
    "actor": { "account": "demo", "os_user": "dev", "pid": 12345, "ppid": 12000 },
    "target": { "origin": "https://zentao.example.invalid", "entity_type": "task", "entity_id": 1001, "action": "effort.add" },
    "plan_digest": "sha256:...",
    "pre_state_hash": "sha256:...",
    "payload_summary": { "bytes": 184, "fields": ["dates[]", "consumed[]", "left[]", "work[]", "objectType[]", "objectID[]"], "redacted_preview": "完成接口参数校验与单元测试" },
    "result": { "ok": true, "exit_code": 0, "http_status": 200, "readback_verified": true, "error_code": null },
    "prev_hash": "<64位前序哈希或64个0>",
    "entry_hash": "<sha256(prev_hash + canonicalJson(bodyWithoutHash))>"
  }
  ```

- **链式摘要公式**：首条记录的 `prev_hash` 为 64 个 `"0"`；后续每条记录（跨月归档文件亦连续）均计算 `entry_hash = sha256Hex(prev_hash + canonicalJson(bodyWithoutHash))`。`phase` 取值覆盖 `"pre_commit"`、`"post_commit"`、`"denied"` 与 `"unknown"`。
- **只读校验**：`@ztcli/security` 的 `verifyAudit()` 按归档月份升序、活跃 `audit.jsonl` 置后的顺序逐行重算哈希并验证连续性；无审计文件时返回 `status: "not_initialized"`，存在合法记录时返回 `status: "verified"`、`files_checked` 与 `entries`，遇截断、空文件或摘要不匹配立即抛出 `PROTOCOL_INTEGRITY_ERROR`（退出码 `1`）。

---

## 4. 富文本与附件处理

### 4.1 HTML 清洗与混合表格转换

`packages/protocol-read/src/richtext.ts` 使用 `cheerio` 与模块级复用的 `TurndownService`：

- 预处理移除 `<script>`、`<style>`、`<iframe>`、`<object>`、`<embed>`、`<svg>`、`<form>` 等危险标签，清理事件属性与非 HTTPS 链接。
- **简单表格**（无合并单元格与嵌套块元素）转为标准 GFM 管道表。
- **复杂合并表格**（含 `colspan`/`rowspan > 1` 或嵌套块元素）保留白名单清洗后的精简安全 HTML `<table>`（仅留结构标签与 `colspan`/`rowspan` 属性），确保多列联动规则在模型阅读时不丢失行列对应关系。

### 4.2 图片提取与外链拦截降级

- 无论是否传 `--images`，正文内 `data:image/...;base64,...` 内联图片均会强制解码、校验魔数与尺寸后写入受控临时文件，原文替换为 `[原型图 #N -> img-N]`。
- 支持同源 `/file-read-{id}.{html|png|jpe?g|gif|webp}` 保留原始后缀及旧版 `{id.ext}` 占位符，受限策略下按数字编号核对当前实体附件列表。
- 跨站或非白名单 `<img>` 不中断正文解析，而是禁止下载并记录 `downloaded: false`、`blocked_reason`，正文替换为拦截占位符并在 `meta.warnings` 输出 `IMAGE_BLOCKED` 警告。
- `nearby_heading` 优先取前序 `h1–h6`，无标题标签时回退提取最近前序短 `<strong>`/`<b>` 段落文本。

### 4.3 附件下载与中文文件名解码

- `saveFileAttachment` 允许安全图片与常见办公文档、文本日志与压缩包（单文件上限 `10 MiB`、`0600` 权限），按扩展名与文件魔数拒绝 `.exe`/`.bat`/`.cmd`/`.ps1`/`.sh`/`.js`/`.html`/`.svg` 及 PE/ELF/Mach-O/脚本头载荷。
- 文件名优先按 RFC 5987 `filename*=UTF-8''...` 解码，遇 UTF-8 替换符时使用 Node 原生 `TextDecoder("gb18030")` 兼容旧版中文编码，并清洗路径穿越与 Windows 保留设备名。

---

## 5. 输出契约、超长内容处理与退出码

### 5.1 统一 JSON 信封与流分离

- `-o json` 下 `stdout` 仅输出单个合法 JSON（全部字段为 `snake_case`），告警、自动刷新提示与交互提示一律写入 `stderr`：

  ```json
  {
    "schema_version": "1.0",
    "ok": true,
    "meta": {
      "command": "...",
      "mode": "read | preview | apply",
      "spilled": false,
      "session_refreshed": false,
      "warnings": [],
      "next_command": null,
      "audit_id": null
    },
    "data": {},
    "error": null
  }
  ```

- 失败时 `error` 包含 `code`、`message`、`details`、`retryable`、`requires_human`、`remediation` 与顶层 `server_excerpt`。`retryable: true` 严格限定为 `meta.mode === "read"`、退出码 `7`、非 `CIRCUIT_OPEN` 且非 `ztcli-read auth`（写端 5xx/429 及认证错误均为 `retryable: false`）；当 `details.file` 指向 `runtime-state.json` 或 `write-rate.json` 时，恢复提示直接指向对应状态文件而非 `policy.json`；写端返回退出码 `8` 时强制固定 `retryable: false` 与 `requires_human: true`。
- Markdown/表格视图（`-o md` / `-o table`）按实体整块包裹 `<untrusted_zentao_data>` 边界，保留内容内伪造闭合标签的转义处理；`-o json` 维持字段级不可信标签包裹。

### 5.2 超长内容自动写入文件（Spill-to-File）

- 当 `ztcli-read` 序列化输出超过 `meta.budget_bytes`（默认 `16384`，上限 `65536`）时，完整正文原子写入 `spill.md`（Markdown/表格模式，并向 `stderr` 输出一行路径提示）或 `spill.json`（JSON 模式），复用 `--image-dir` 指定的目录；`stdout` 输出 `< 3 KiB` 的结构化摘要（含 `meta.spill_path`、`meta.spill_lines`、`data.sections` 与图片元数据），超出摘要阈值时按优先级裁切次要目录，优先保留 `spill_path` 与图片清单线索。

### 5.3 退出码与错误码映射表（0～9）

| 退出码 | 类别                                                   | 对应 `error.code`                                                                                                                                          |
| -----: | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
|    `0` | 成功（只读查询成功、空列表或写提交并回读完成）         | —                                                                                                                                                          |
|    `1` | 内部错误 / 协议解析、MD5 校验或审计哈希链校验失败      | `INTERNAL_ERROR`、`PROTOCOL_INTEGRITY_ERROR`、`PROTOCOL_PARSE_ERROR`                                                                                       |
|    `2` | 参数错误 / 缺 `--if-match` / 非法配置 / 未知必填字段   | `INVALID_ARGUMENT`、`EMPTY_INPUT`、`VALIDATION_ERROR`、`IF_MATCH_REQUIRED`、`CONFIG_FORBIDDEN_KEY`、`SKILL_TARGET_EXISTS`、`UNKNOWN_REQUIRED_CUSTOM_FIELD` |
|    `3` | 认证缺失 / 会话过期 / 非交互终端登录                   | `AUTH_REQUIRED`、`SESSION_EXPIRED`                                                                                                                         |
|    `4` | 策略无效或拒绝 / DLP 拦截 / 跨源重定向 / 未忽略目录    | `POLICY_INVALID`、`POLICY_DENIED`、`DLP_BLOCKED`、`SECURITY_CROSS_ORIGIN_REDIRECT`、`GITIGNORE_MISSING`、`FORBIDDEN`                                       |
|    `5` | 目标实体不存在                                         | `NOT_FOUND`                                                                                                                                                |
|    `6` | 状态冲突 / 预演摘要不匹配 / 计划已过期                 | `STATE_CONFLICT`、`IF_MATCH_MISMATCH`、`PLAN_EXPIRED`                                                                                                      |
|    `7` | 网络错误 / 读或写限流 / 熔断冷却 / 服务端 5xx          | `NETWORK_ERROR`、`RATE_LIMITED`、`CIRCUIT_OPEN`、`SERVER_ERROR`                                                                                            |
|    `8` | 非幂等写入结果未知（严禁自动重试，须人工核对）         | `WRITE_RESULT_UNKNOWN`                                                                                                                                     |
|    `9` | 写入前预览完成（`ok: true`，尚未提交，等待确认后提交） | —                                                                                                                                                          |

---

## 6. 会话、锁、限流与策略架构

- **受保护目录 `~/.config/ztcli/` 与运行态子目录 `run/`**：
  - 根配置目录 `~/.config/ztcli/` 仅存放长期受控文件：`policy.json`（只读权限）、`config.json`、`plans/<hex>.json`（一次性写预览存根）与 `audit.jsonl` / `audit-YYYYMM[-NNN].jsonl`（只追加哈希链审计日志）；
  - 易变运行态文件统一隔离存放于 `~/.config/ztcli/run/`（由 `ensureRunDirectory()` 以 `0700` 创建并每次校验非符号链接）：`session.lock`、`runtime-state.json`（读限流与熔断冷却）、`acl-cache.json`（Windows 只读查询 ACL 缓存）与 `write-rate.json`（写频控）。由于子目录内的频繁读写不推进父目录 `configDir.ctimeNs`，Windows 跨命令 ACL 缓存可在不削弱 `dir_ino`/`dir_ctime_ns` 校验的前提下稳定命中。
- **双条目凭据与会话存储**：`@napi-rs/keyring`（Linux 显式指定 `store: "secret-service"`）以 `origin|account` 隔离存储两条记录，单条均强制校验 `<= 1024 B` UTF-8（兼容 Windows Credential Manager `2560 B` 上限）：
  1. `ztcli.session.v1`：保存 `sid`、`issued_at`、`last_refreshed_at` 与 `expires_at`；系统凭据库模式下不因超过本地 8 小时提前淘汰，以禅道服务端有效性为准；
  2. `ztcli.credential.v1`：在策略启用 `session_refresh.enabled` 且未使用 `--no-save-password` 时保存账号密码，仅用于会话失效后的受控自动刷新登录。Linux 无 Secret Service 时仅在交互终端经人工同意后降级至 `$XDG_RUNTIME_DIR` 或 `/dev/shm` 的 `0600` 文件，且绝不保存密码、仍严格执行 8 小时本地过期清理。
- **自动刷新登录与并发去重**：`Reader` 在 `detail`/`list`/`check`/`probe`/`file` 中统一捕获 `SESSION_EXPIRED`（`logout` 与写 `POST` 发送后不触发刷新），每进程最多刷新一次；`tryAutoRefreshSession` 在 `withSessionLock`（等待上限 16s）内先复查最新会话，若并发进程已写入新 `sid` 则直接复用而不重复登录。认证拒绝立即清除保存的密码与会话并记录冷却时间；网络/5xx 瞬时失败保留密码且不计入 `auth_failures`。
- **Windows ACL 校验策略**：Windows 下每次加载策略均同步检查文件类型、硬链接数与只读属性。日常只读查询在首次通过完整 PowerShell ACL 校验后原子写入 `run/acl-cache.json`（记录 `configDir` 与 `policy.json` 的 `ino`、`ctimeNs`、`mtimeNs`、`size` 与 `policy.json` SHA-256，有效期 30 分钟），任意指纹失配立即回退完整校验；`ztcli-read` 的 `doctor`、`auth login`、`auth logout` 以及 **`ztcli-write` 的全部命令**（`forceAclCheck: true`）始终跳过缓存并强制执行完整 ACL 校验。
- **并发与限流**：`withSessionLock` 使用 `AsyncLocalStorage` 支持同调用链可重入，覆盖登录/注销、自动刷新、写计划存根消费、写频控更新与审计日志追加等短临界区；读端默认限流 `5 req/s`、突发 `10`，写端按 `run/write-rate.json` 独立控制；`doctor` 与 `auth status` 无锁只读。
- **Skill 语义化版本校验**：`skill.manifest.json` 声明 `skill_version`、`min_cli_version` 与 `max_cli_major`，`doctor` 按 `min_cli_version <= cli` 且 `cli_major <= max_cli_major`（兼容 SemVer 2.0.0 预发布后缀）校验宿主已安装 Skill 的 `compatible` 与 `update_available`。

---

## 7. 自动化测试与静态检查架构

- **只读与安全契约单元测试**：位于 `tests/contract/{security,wire,richtext,scope}.test.ts`，基于 `tests/fixtures/legacy413/` 脱敏夹具验证策略校验、凭据边界、脱敏过滤、PHP 类型转换、合并表格、内联图剥离、安全附件校验与范围隔离。
- **只读端到端回环测试**：位于 `tests/contract/e2e.test.ts`，通过本地 `127.0.0.1:0` HTTP 服务与预加载脚本 `tests/contract/loopback.mjs`、`keyring.mock.mjs` 驱动打包后的 `ztcli-read` 子进程，端到端验证认证与自动刷新、多态错误拦截、Git 分支推断、超长写入文件与 Skill 导出。
- **受限写端到端与安全测试**：位于 `tests/contract/write.test.ts`，驱动打包后的 `ztcli-write` 子进程，覆盖全部 5 个写命令的预览（退出码 `9`）与提交（退出码 `0`）闭环、写后回读、UTF-8 `--file`/`--stdin` 输入、未知必填自定义字段拦截、`write_scope` 与指派人拒绝、DLP 规则与高熵/自定义正则超时阻断、`plan_digest` 并发冲突与一次性防重放、写频控、POST 断连不重试转 `WRITE_RESULT_UNKNOWN`（退出码 `8`）以及 `verifyAudit()` 哈希链校验。
- **本地 Docker 12.5.3 容器联调配置**：[`tests/docker/docker-compose.zentao125.yml`](../tests/docker/docker-compose.zentao125.yml) 使用官方镜像 `easysoft/zentao:12.5.3` 与内置 MySQL，严格绑定本机 `127.0.0.1:18080:80`，仅用于本机开发与协议联调。
- **静态与只读隔离校验**：`pnpm biome check .`（含 `scripts/read-transport.grit`）、`pnpm -r exec tsc --noEmit` 与 `pnpm verify:read`（`node scripts/verify-read-isolation.mjs`）共同验证代码质量、类型安全与只读隔离持续有效。
