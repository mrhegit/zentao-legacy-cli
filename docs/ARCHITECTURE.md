# 系统架构与协议说明

本文档面向维护者与贡献者，说明 `zentao-legacy-cli` 的工作区结构、禅道企业版 4.1.3 / 开源版 12.5.x 读写协议适配、流式附件处理、增量编辑基线合并、配置会话管理及自动化测试结构。安全边界与凭据管理说明见 [`SECURITY.md`](../SECURITY.md)。

---

## 1. Monorepo 工作区与单包构建

项目基于 pnpm Workspace 构建，包含 1 个私有根工作区、5 个内部共享包与 1 个独立可发布的统一 CLI 应用（共 7 个工作区包）：

| 路径                      | 包名                    | 职责                                                                                                                        |
| ------------------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `.`                       | `zentao-legacy-cli`     | 私有根工作区，统一管理构建、测试、Biome 与 TypeScript 配置                                                                  |
| `packages/domain`         | `@ztcli/domain`         | 领域模型（`Summary`、`Detail`、`HistoryEntry`、`storyVersionDrift`）、29 项写动作枚举、状态转换规则、错误码与退出码 `0–8`   |
| `packages/security`       | `@ztcli/security`       | `config.json` 读写与校验、系统密钥环与本地文件会话存储、跨进程会话锁、日志脱敏、文件名净化与敏感路径校验                    |
| `packages/protocol-read`  | `@ztcli/protocol-read`  | `PATH_INFO` 只读路由、双层 JSON 解包与 MD5 校验、PHP 弱类型解析、多态响应识别、表单字段探测、富文本转换与流式附件下载       |
| `packages/protocol-write` | `@ztcli/protocol-write` | 29 项写动作执行引擎、写入开关与产品/项目范围校验、表单基线合并、Markdown 安全 HTML 编译、multipart 上传与正文图片绑定       |
| `packages/cli-shared`     | `@ztcli/cli-shared`     | 统一 JSON 输出结构（`Meta<"read" \| "write" \| "dry-run">`）、错误恢复提示、超长转存（Spill-to-File）、Git 与 `.ztcli.json` |
| `apps/ztcli`              | `@mrhenpm/ztcli`        | 统一读写 CLI 应用（命令名 `ztcli`），整合查询、配置、认证、草稿、探测、Skill 导出与全部 29 项写子命令                       |

### 打包与元数据同步

- `apps/ztcli` 使用 `tsdown` 构建 ESM 分包。`bin/ztcli.mjs` 加载 `dist/ztcli.mjs`，后台保活使用 `dist/keep-alive-worker.mjs`。发布包包含整个 `dist/` 目录。
- 未内联的运行时外部依赖仅保留 3 项：`@napi-rs/keyring`（原生密钥环绑定）、`undici`（HTTP 代理与 TLS 传输）与 `turndown`（HTML 转 Markdown）。
- `scripts/sync-skill.mjs` 核对 CLI 与 Skill 版本一致后，将根目录 `skills/zentao-legacy-cli/` 同步至 `apps/ztcli/skills/zentao-legacy-cli/`。`apps/ztcli/src/skill.ts` 优先读取包内目录，缺失时查找工作区根目录。
- `prepack` 先运行 `pnpm run build`，构建 CLI 并同步 Skill。随后由 `scripts/sync-pkg-meta.mjs` 将根目录 `README.md`（相对链接自动改写为完整 GitHub URL）与 `LICENSE` 同步至 `apps/ztcli/`。

---

## 2. 配置、会话与连接池复用

- **单一配置 `~/.config/ztcli/config.json`**：目录 `0700`、文件 `0600`，通过 `packages/security/src/config.ts` 的 `ConfigSchema` 校验。支持 `base_url`（含 `http:`/`https:` 与可选子路径）、`default_account`、`default_output`、`allow_write`、`allow_auto_relogin`、`keep_alive`、`keep_alive_ttl`、`allowed_products`、`allowed_projects`、`allow_insecure_tls`、`session_store`。
- **双模式会话存储（`packages/security/src/session.ts`）**：
  - 优先写入系统密钥环（`ztcli.session.v1` 与可选 `ztcli.credential.v1`，按规范化的站点地址和账号存储，区分同域名下的部署子路径）；
  - 系统密钥环不可用时自动降级为 `~/.config/ztcli/session.json`（`0600` 权限），不落盘密码。
- **自动重新登录**（`apps/ztcli/src/auth.ts`、`packages/security/src/runtime.ts`）
  - 当 `allow_auto_relogin` 为 `true`（默认），未传全局 `--no-refresh`，且系统密钥环已保存密码时，`createReader` 可以在缺少会话或读取时会话过期后自动重新登录。每个 `Reader` 最多触发一次，并发读取共享结果，写入使用 `reader.currentSid`，不重发业务 `POST`。
  - 手动登录、退出和自动重新登录使用 `~/.config/ztcli/run/session.lock` 互斥。回收超时锁前检查持有者。无权探测进程时保留锁，只有确认持有者已退出或锁已损坏才回收。自动重新登录在锁内核对站点、账号与配置，可复用其他进程刚保存的会话。两次尝试至少间隔 30 秒。认证被拒时尝试清除已保存的密码和会话。若无法确认旧密码已清除，`clearLoginCredential` 会发出警告，并在站点与账号仍匹配时禁用通过密钥环自动重新登录。
- **按需保活**（`apps/ztcli/src/keep-alive.ts`）
  - `keep_alive` 默认开启。登录或已认证的业务命令成功后，交互终端可按需启动后台，非交互调用只为已有进程续期。批量命令须全部成功才记录活动。空闲满 `keep_alive_ttl`（默认 2 小时）后进程退出。持续使用时没有固定运行时长上限。`--no-keep-alive` 跳过本次自动启动和续期。
  - 保活与 `auth check` 都用 `Reader.check()` 请求 `/my-task-assignedTo-id_desc-0-1-1.json`，校验响应中的 `tasks`。保活只用现有会话。后台默认每 8 分钟检查一次，保活请求、`auth check`、`auth status` 和 `doctor` 均不算业务活动。
  - `auth check` 和 `doctor --online` 核验会话后用当前会话探测个人工时，探测本身不触发重登。工时集合按 `parseMyEfforts` 校验。认证失败和安全错误传给上层。
  - 启动时在会话锁内检查 `~/.config/ztcli/run/keep-alive.json`，并发请求共用一个进程。联网预检成功也会记录活动。子进程独立于终端运行。每次自动启动新进程并保存状态后，仅向交互终端的标准错误流提示一次。自动启动或记录活动失败时仅发出警告，保留原业务结果。
  - `auth status` 和 `doctor` 通过 `data.keep_alive` 区分保活开关和进程状态。启动阶段意外退出记为 `start_terminated`，同一会话暂停自动启动，直至手动启动或重新登录。运行中意外退出记为 `process_exited`。无法读取会话时只按站点和账号查找进程，状态查询用 `null` 表示会话未确认。
  - `auth keep-alive start` 开启保活并立即检查一次，`auth keep-alive stop` 关闭保活并请求进程退出。两条命令均保存开关。`start --foreground` 用于前台诊断，不修改持久配置。注销、会话失效、更换会话、切换站点、账号或 TLS 设置时请求旧进程退出，保留开关设置。前台诊断按固定间隔检查，`--non-interactive` 需要显式的 `--duration`。

---

## 3. 只读协议、富文本与流式下载（`@ztcli/protocol-read`）

### 3.1 路由、传输层与双层 JSON 解包

- 请求地址由 `buildSiteUrl(config.base_url, path)` 拼接，统一支持根域名部署和子路径部署（如 `http://host/zentao`）。
- 常态复用 Node.js 原生连接池；仅在配置了 `HTTPS_PROXY`/`HTTP_PROXY` 或 `allow_insecure_tls: true` 时通过 `createSafeDispatcher` 创建 `undici` `EnvHttpProxyAgent` / `Agent`。
- 所有请求使用 `redirect: "manual"` 并校验同源重定向；JSON/HTML 响应体上限 `20 MiB`，默认请求超时 `15 s`；只读 GET 收到 `429` 或 `5xx` 时，等待一段时间后重试。
- 禅道双层 JSON `{ status: "success", data: "<JSON字符串>", md5: "..." }` 先校验 `data` 原始 UTF-8 字节 MD5，再二次 `JSON.parse()` 并由 Zod v4 弱类型组合器解析为领域实体。

### 列表范围和分页

个人列表使用 `my` 角色视图。项目任务、产品缺陷和研发需求分别使用 `project-task`、`bug-browse`、`product-browse`。任务和缺陷使用 `all`，研发需求使用 `allstory`。这三个视图都按编号降序读取。列表查询只发送 GET，筛选在客户端完成，避免多个进程通过 `search-buildQuery` 覆盖同一会话的搜索条件。禅道仍可能在会话中保存最近浏览的位置。

项目和产品目录读取 `projectStats`、`productStats`。项目成员来自 `project-team` 的 `teamMembers`，版本来自 `project-build` 按产品分组的 `projectBuilds` 或 `product-build` 的 `builds`。模块取自研发需求列表的 `modules`，忽略编号 0 的根节点。响应中顶层编号和嵌套对象编号至少提供一处。任一编号与请求不符时，客户端拒绝使用该结果。

测试用例从 `testcase-browse` 和 `testcase-view` 读取。版本详情使用 `build-view-<id>.html`，因为 12.5.3 的 JSON 接口可能返回 `data: false`。解析时核对版本编号，读取版本名称、日期、描述、可见的关联需求和缺陷。若页面中的关联总数大于解析出的条数，CLI 保留 `story_total`、`bug_total` 并告警。

个人工时使用 `my-effort-all-date_desc-0-<limit>-<page>.json`。指定任务或缺陷时先读详情，若没有工时字段则用 GET 查询 `effort-createForObject` 的明细。仅在可选工时接口返回空响应或 HTTP 404 时判定该接口不可用。原单据不存在仍返回 `NOT_FOUND`。缺少工时模块时，任务可通过 `task-recordEstimate` 的 `estimates` 获取工时。缺少能力时返回 `CAPABILITY_UNSUPPORTED`，避免将未读取的数据算成零。

当父子任务或父子需求出现在同一页时，禅道会把子项放入父项的 `children`。项目任务和产品需求列表会先将这些子项展开，再按编号降序排列。这样同一批单据在不同页长下使用相同的统计口径。

`--all` 适用于单据、测试用例、产品、项目和个人工时列表。客户端保持请求页长不变，按服务端页数、记录总数或实际页长判断是否还有下一页，按单号去重。自动翻页遇到页码回退时保留此前的记录，标记结果不完整。手动指定页码时，返回页码不符会报错。扫描上限按筛选前的原始条目计算。最后一页超出上限时，只处理上限以内的条目。`--date-field opened|edited` 分别比较 `opened_date` 或 `last_edited_date` 的日期部分，工时比较日志日期，包含起止日。编号顺序不能保证创建日期严格递增，因此客户端不会依据某一条记录的日期停止翻页。从第一页读到末页后，若唯一编号数与服务端总数不符，`complete` 为 `false`，并在 `meta.warnings` 说明原因。

单据详情的 `--related` 从本次响应提取一层任务、需求、缺陷和用例摘要。若服务端只提供编号，标题或状态可以为空。任务和缺陷的 `--full` 或显式选中的 `story`、`story_version_drift` 可另读关联需求详情。`story_version_drift` 在未比较或版本号缺失时为 `null`，一致为 `false`，不一致为 `true`。精简详情不做无关正文、历史和图片转换。`--fields images` 会处理历史记录中的图片，历史条数受 `--history-limit` 限制。

### 3.2 多态响应归一化与表单探测

- `normalizeResponse` 统一识别 3xx 重定向、HTTP 200 登录页、权限拒绝页（`/user-deny`）、顶层 JS `confirm(...)`（映射为 `STATE_CONFLICT`）与顶层 `alert(...)` / `{ result: "fail" }` 业务错误。
- `parseForm` 提取控件类型、必填标记、`disabled`、`multiple`、默认值、`raw_default_value`（供编辑基线使用）、`form_action`、`enctype` 与 `unknown_required`；隐藏字段自动过滤密码与敏感键，`extractFormCsrfTokens` 仅在内存态提取防伪令牌用于提交。

### 3.3 富文本处理与流式附件下载

- **富文本清洗（`richtext.ts`）**：通过 `cheerio` 移除 `<script>`/`<style>` 和危险协议，放行 `http://`/`https://` 链接并剥离 URL 中的 `zentaosid`；简单表格转为 GFM 管道表，含 `rowspan`/`colspan` 的复杂表格保留清洗后的 HTML `<table>`。
- **正文图片下载**：自动提取内联 Base64 图片，使用 `--images` 时按并发度 `3` 下载同源远程图片，不向第三方域名发送 Cookie；单张下载失败仅记录 `warnings` 不中断正文返回。
- **流式附件下载**。仅对响应头设置 30 秒超时。客户端将响应体写入临时文件并同步计算 SHA-256，完成后通过硬链接创建目标文件。文件系统不支持硬链接时使用排他复制。遇到重名时追加序号，避免并发下载相互覆盖。普通附件不限制类型和大小。正文远程图片读入内存，单张上限为 20 MiB。
- `file download --all` 先读取指定任务、缺陷或需求的附件清单，按附件编号去重，再逐件流式下载。单件失败时停止后续下载，保留已保存的文件。

---

## 4. 写入协议引擎（`@ztcli/protocol-write`）

### 4.1 模块划分与执行流程

`packages/protocol-write/src/` 按职责拆分为：

- `engine.ts`：统一入口 `executeWrite(config, account, getSid, reader, input, { dryRun, workspaceDir })`；
- `handlers/{core-actions,workflow,create,edit,lifecycle,story,registry}.ts`：29 项写动作处理器；
- `guard.ts`：`allow_write` 开关、`allowed_products`/`allowed_projects` 可选范围校验、`mailto` 清洗去重；
- `merge.ts`：编辑表单基线合并与系统流程字段保护；
- `markdown-to-html.ts`：受控 HTML 标签编译与协议校验；
- `attachments.ts`：普通附件预检通过 `stat.size` 和最多 64 KiB 文件头获取大小与类型。正文 JPEG 图片按段读取尺寸，跳过较大的 EXIF 和 ICC 数据。
- `transport.ts`：`resolveSafeEndpoint`、URL 编码与 `multipart/form-data` 提交、响应解析与新建编号提取。

执行链路：

1. **参数与配置校验**：调用对应 handler 的 `validateInput` 与 `assertWriteEnabled(config)`。
2. **写前准备（`handler.prepare`）**：未配置产品/项目范围限制时并发执行详情拉取、表单探测与本地附件预检（仅读文件头 64 KiB 识别 MIME 与 `stat.size`，避免 `--dry-run` 整文件读入大附件）；`comment` 与 `file.upload` 跳过冗余详情请求；有范围限制时先核对任务所属项目、缺陷或需求所属产品。编辑保留表单已选的原值，不允许选用被禁用的选项。
3. **预检返回（`--dry-run`）**：预检与提交使用相同的写入开关和范围限制。合并表单后再次核对实际提交的项目和产品。命令行、规格文件和表单地址中明确给出的目标编号必须一致。预检通过后返回 `WriteResult`（含 `endpoint`、`payload`、`field_diffs`、`batch_summary`、`attachments`、`inline_images`、`warnings`），退出码 `0`，不发送写请求、不整文件读取附件。
4. **提交业务表单**。每张单据的主表单只提交一次。普通表单超时为 15 秒，multipart 请求为 120 秒。响应上限为 20 MiB，手动检查重定向，业务 POST 不自动重试。启用 `--upload-images` 后，先用同一 `uid` 分别上传本地图片，将正文标记替换为服务器返回的站内路径，再用这个 `uid` 提交主表单。图片和主表单没有共同的回滚机制。
5. **结果核对**。仅创建类操作在 POST 前读取本人最新创建编号，读取失败即停止。提交后按需分页读取本人新增记录，核对创建人、项目或产品、标题和指派人，区分明确指派与未指派。任务还核对父任务、关联需求与预计工时，排除继承已耗工时的自动克隆。逐行唯一匹配并与响应编号核对后，单条返回 `created_id`，批量按输入顺序返回 `created_ids`。独立上传复用编辑接口，保留原单据 `entity_id` 和附件摘要。
6. **错误分类**。同名提示指向已有单据时返回 `STATE_CONFLICT`。业务 POST 后遇到维护页、未识别的跳转、仅包含取消函数的表单、5xx、空响应、无法解析或完整性校验失败，或新增编号不能唯一核实时返回 `WRITE_RESULT_UNKNOWN`，不重发。预检不读取创建编号基线。

### 4.2 增量编辑基线合并与双版本工时适配

- **增量编辑（`merge.ts`）**：禅道旧版编辑接口采用全量表单提交。`buildMergedEditPayload` 以实时表单基线为准，仅覆盖用户指定的字段；未修改的可编辑字段保留表单原值。任务描述、缺陷重现步骤、需求描述和验收标准在表单中缺失或禁用时不提交，明确请求修改这些字段则报错。富文本默认采用 `append` 模式（可选 `replace`），保留原有合并表格与图片引用。
- 开源版 12.5.3 使用隐藏字段 `consumed` 提交累计工时。编辑任务或单独上传附件时，客户端保留表单中的累计工时，避免服务端将缺失值按零处理。
- **提交响应**。开源版 12.5.3 评论成功时返回独立的父窗口刷新脚本。普通表单内的取消函数不能确认提交。创建任务后，明确成功的 JSON 可以指向项目需求列表，返回新编号前仍须读取本人创建列表。
- **双版本工时适配**：企业版 4.1.3 使用 `effort add`（`task estimate` 收到指向 `effort-createForObject` 的 302 跳转时返回 `CAPABILITY_UNSUPPORTED` 提示改用 `effort add`）；开源版 12.5.x 使用 `task estimate`（`effort add` 遇 404 或空页时返回 `CAPABILITY_UNSUPPORTED` 提示改用 `task estimate`）。
- **需求操作**。`story edit` 修改属性，保留表单提供的未修改字段。标题或内容变更经 `story change` 处理。`story assign` 核对表单状态再指派。`story activate` 仅处理已关闭的需求，目标状态默认为 `active`。
- **本地草稿**。`draft effort` 和 `draft resolve` 从 Git 读取最多 30 个非合并提交及 `--numstat -z` 统计，将 `commits`、`committed`、`working_tree`、`base` 和 `since` 写入 `evidence`。`--since` 与 `--base` 互斥，指定基线时已提交统计取基线至 HEAD 的净变化。默认不查询禅道，显式使用 `--check-story` 才读取单据和关联需求并输出 `story_check`。

---

## 5. 输出契约与退出码

- 统一 JSON 结构 `{ schema_version: "1.0", ok, meta, data, error }`，全部字段使用 `snake_case`。
- 失败时 `error` 包含 `code`、`message`、`details`、`retryable`、`requires_human`、`remediation`、`server_excerpt`。`retryable: true` 仅适用于只读查询（非 `auth` 命令）且退出码为 `7` 的错误；写操作失败固定为 `retryable: false`。
- **多编号命令**。任务、缺陷、需求的 `view` 与任务、缺陷的 `edit`、`assign`、`close` 共享按编号顺序执行的逻辑。每次最多 100 个不同编号，编号和详情字段在创建读取客户端前校验。成功项 `items` 保留 `id`、`data`、`warnings`，有历史分页时附 `pagination` 和 `next_command`。失败项 `errors` 包含 `id` 与错误字段。`summary` 中的 `requested`、`succeeded`、`failed` 均按单据计数。单据不存在或超出范围时继续。遇到认证或参数错误时停止，剩余编号列入 `skipped_ids`，不计入失败数。失败时 `ok` 为 `false`，优先使用退出码 8，其次为中止批次的错误，其他情况使用首个错误。批次不可整体重试。
- 查询和多编号写入的默认输出预算为 16 KiB。部分只读命令支持 `--max-stdout-bytes`，最高 1048576 字节。多编号写入与预检采用固定预算，转存后保留批次 `summary` 和 `read_hint`。实际写入后若转存失败，客户端告警并在标准输出保留原结果。
- 单据列表和目录转存后，摘要包含 `entity`、`count` 和 `read_hint`。调用方通过 `meta.spill_path` 读取文件。详情的 `--brief` 和 `--fields` 在转存前筛选输出字段。
- 退出码覆盖 `0–8`，共 20 项 `ErrorCode`，定义于 `packages/domain/src/index.ts`。

---

## 6. 自动化测试与静态检查

- **契约与单元测试（`tests/contract/`）**：
  - `security.test.ts`：配置校验、会话存储与降级、输出脱敏、文件名净化与敏感路径校验、Git 草稿统计；
  - `keep-alive.test.ts` 覆盖前台计时、休眠唤醒、连续失败和 Ctrl+C 中断，并通过 CLI 验证后台启停、并发请求复用与空闲计时。
  - `wire.test.ts`、`richtext.test.ts`、`scope.test.ts`：双层 JSON 与弱类型解析、富文本清洗与图片并发下载、表单探测、Git 推断与输出溢出；
  - `write-protocol.test.ts`、`write.test.ts` 和 `e2e.test.ts` 覆盖写动作、表单基线合并、预检、附件和正文图片、批量结果及错误分类。
  - `e2e.test.ts`：基于本地回环模拟服务驱动 `apps/ztcli/dist/ztcli.mjs`，验证读写命令、旧密码清理失败、自动重新登录开关和 `--no-refresh`。
- **本地容器联调**：[`tests/docker/docker-compose.zentao125.yml`](../tests/docker/docker-compose.zentao125.yml) 使用 `easysoft/zentao:12.5.3`（绑定 `127.0.0.1:18080:80`）。
- **质量检查**：`pnpm exec biome check .`、`pnpm -r exec tsc --noEmit`、`pnpm build` 与 `pnpm test`。
