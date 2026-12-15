# zentao-legacy-cli

[![Node.js >=22.12](https://img.shields.io/badge/node-%3E%3D22.12-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Target ZenTao](https://img.shields.io/badge/ZenTao-Biz%204.1.3%20%2F%20OSS%2012.5.x-0c64eb)](docs/ARCHITECTURE.md)
[![Version 1.0.0](https://img.shields.io/badge/version-1.0.0-0a7ea4)](CHANGELOG.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

面向 **禅道企业版 4.1.3** 及同代开源版 **12.5.x**（旧版 ZenTaoPHP `PATH_INFO` 接口，不含 RESTful API v1/v2）的轻量、跨平台、读写分离 TypeScript 命令行套件与 Agent Skill（[`skills/zentao-legacy-cli/`](skills/zentao-legacy-cli/SKILL.md)），适用于 **Codex、Claude Code、Cursor** 等 AI 编程客户端与日常终端操作。

项目同时发布两个独立 npm 包，按职责严格拆分权限边界：

- **`@mrhegit/ztcli-read`（`ztcli-read`）**：只读查询、附件下载、表单字段探测与本地 Markdown 草稿生成工具（含系统凭据库会话失效自动刷新登录与配套 Agent Skill）。全包仅在人工交互登录 `/user-login.json` 时发送 `POST` 请求，源码与构建产物不含任何业务写入逻辑。
- **`@mrhegit/ztcli-write`（`ztcli-write`）**：按需安装的受限写入工具，聚焦 4 类高频低风险写操作（共 5 个命令：追加备注、开始任务、登记工时、完成任务、解决缺陷）。默认关闭写入策略，须经「写入前预览（退出码 `9`）→ 人工确认 → `--apply --if-match <plan_digest>` 提交 → 写后回读核验」闭环，内置出站敏感信息防泄露（DLP）、写频控与只追加 SHA-256 哈希链审计日志。

> [!IMPORTANT]
> - 仓库内的自动化测试基于脱敏合成夹具、本地回环模拟服务与本机容器环境，接入公司正式禅道站点前请先进行只读连通验证与合规确认。
> - 涉及复杂新建、需求变更、需求评审或企业版自定义必填字段时，仍应通过 `ztcli-read draft` 生成本地草稿与网页链接，由人工在浏览器中完成提交。

---

## 适用场景与方案对比

| 方案                       | 兼容企业版 4.1.3                                         | 需求与表格信息完整度                                                                        | 凭据与权限边界                                                                                      | AI 客户端集成体验                                                                   |
| -------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| 官方 `easysoft/zentao-cli` | 不支持（需 API 2.0，企业版 13.5+）                       | 仅适配新版接口                                                                              | 官方 Token                                                                                          | 官方支持                                                                            |
| 常见社区旧版工具           | 部分兼容                                                 | 多依赖网页文本提取，容易截断长正文或丢失合并单元格结构                                      | 常含明文密码存储，或读写权限混合                                                                    | 输出未控长，错误提示不统一                                                          |
| **`zentao-legacy-cli`**    | 支持（专为 4.1.3 `PATH_INFO` 双层 JSON 与 MD5 校验设计） | 按需解析名称并裁剪冗余字典、保留合并表安全 HTML、剥离 Base64 内联图片、超长自动写入临时文件 | 只读与受限写独立成包、系统凭据库隔离存储会话与可选密码、默认拒绝（Fail-Closed）策略与哈希链审计日志 | 统一 `snake_case` JSON 信封、预览/确认/回读写闭环、明确错误恢复建议与多模态看图流程 |

---

## 系统架构简图

```mermaid
flowchart LR
    Agent["AI 编程客户端<br/>(Codex / Claude Code / Cursor)"]
    Skill["skills/zentao-legacy-cli/<br/>(SKILL.md 与 4 份参考文档)"]
    ReadCLI["ztcli-read<br/>(10 个只读与草稿子命令)"]
    WriteCLI["ztcli-write<br/>(5 个受限写子命令，默认预览)"]
    ReadPkg["共享基础与只读层<br/>(@ztcli/domain · security · protocol-read · cli-shared)"]
    WritePkg["受限写入控制层<br/>(@ztcli/protocol-write: 作用域 · DLP · 计划摘要 · 审计链)"]
    Store["系统凭据库 & ~/.config/ztcli/<br/>(policy.json · run/ · plans/ · audit.jsonl)"]
    ZenTao["禅道企业版 4.1.3<br/>(https://zentao.example.invalid)"]

    Agent -.按需加载使用规范.-> Skill
    Agent --"允许自动查询"--> ReadCLI
    Agent --"人工审批后提交"--> WriteCLI
    ReadCLI --> ReadPkg
    WriteCLI --> WritePkg
    WritePkg --> ReadPkg
    ReadPkg --> Store
    WritePkg --> Store
    ReadPkg --"只读 GET / 人工登录 POST"--> ZenTao
    WritePkg --"单次受限 POST + 写后回读"--> ZenTao
```

---

## 安装与快速开始

运行时要求 **Node.js `>= 22.12.0`**。仅推荐通过 npm 全局安装独立命令行包：

### 第 1 步：全局安装 CLI 包

```sh
# 1. 安装只读查询与草稿工具（必装）
npm install -g @mrhegit/ztcli-read
ztcli-read --version

# 2. 如需执行受限写操作，按需安装写入工具（可选）
npm install -g @mrhegit/ztcli-write
ztcli-write --version
```

### 第 2 步：在独立终端完成人工登录

```sh
ztcli-read auth login
```

交互示例（以下地址与账号均为占位示例，实际请填写公司站点）：

```text
请输入禅道 HTTPS 根域名 https://zentao.example.invalid
已创建并锁定只读策略。后续人工修改后请重新锁定，执行 chmod 400 ~/.config/ztcli/policy.json
账号 demo
密码（不回显）
已将密码保存至系统凭据库，会话失效时将自动刷新登录。
{"schema_version":"1.0","ok":true,"meta":{...},"data":{"origin":"https://zentao.example.invalid","account":"demo","session_store":"keyring","credential_saved":true,"auto_relogin_enabled":true,"issued_at":"2026-12-15T08:00:00.000Z","last_refreshed_at":null,"expires_at":"2026-12-15T16:00:00.000Z","note":"已将密码保存至系统凭据库，会话失效时将自动刷新登录。"},"error":null}
```

- 首次登录会在交互终端引导创建 `~/.config/ztcli/policy.json` 并锁定站点域名与只读权限（默认 `write_scope.enabled: false`，仅允许只读）。
- 系统凭据库（`@napi-rs/keyring`）可用且策略开启 `session_refresh.enabled` 时，默认会将密码单独保存至系统凭据库条目 `ztcli.credential.v1`，并在服务端返回会话失效时自动重新登录刷新会话（单条命令最多触发一次，并在 `stderr` 提示一行、在 `meta.session_refreshed` 标记为 `true`；写请求的非幂等 `POST` 发送后绝不自动刷新重试）。如不希望保存密码，可运行 `ztcli-read auth login --no-save-password`。
- 无桌面环境的 Linux `tmpfs` 降级模式不会保存密码，仍严格遵循 8 小时本地有效期。
- 若自动刷新登录被禅道拒绝（例如密码已修改），工具会立即清除系统凭据库中保存的密码与会话以防触发账号锁定；若是网络或 5xx 瞬时异常，则保留已保存密码。
- 结束工作后可运行 `ztcli-read auth logout`，先请求服务端注销会话（返回 `server_revoked`），再同时清除本地会话、已保存密码与自动刷新冷却状态（返回 `session_cleared`、`credential_cleared`）。

### 第 3 步：执行环境、策略与审计自检

```sh
ztcli-read doctor --verify-audit -o json
```

检查本地 Node.js 版本、`policy.json` 权限与内容、会话与凭据状态、宿主目录已安装 Skill 的版本兼容性以及 `audit*.jsonl` 审计哈希链完整性。

### 第 4 步：执行常用查询与受限写入

```sh
# 1. 查询指派给我的任务（仅返回所需字段）
ztcli-read my tasks --page 1 --limit 20 --fields id,title,status -o json

# 2. 查看任务详情，自动关联查询研发需求正文并下载同源原型图
ztcli-read task view 1001 --full --images -o md

# 3. 根据本地 Git 提交记录生成工时登记草稿与禅道网页链接
ztcli-read draft effort --id 1001 --since 2026-12-01 -o md

# 4. 受限写入示例（需先在 policy.json 中开启 write_scope 并配置白名单）
#    先写入前预览（退出码 9），核对变更与 plan_digest 后再携带 --apply --if-match 提交
ztcli-write comment task 1001 --file ./comment.txt -o json
ztcli-write comment task 1001 --file ./comment.txt --apply --if-match sha256:<64位十六进制> -o json
```

---

## 命令速查矩阵与输出示例

### 1. 只读与草稿命令（`ztcli-read`，10 个子命令）

| 子命令   | 常用示例                                                                           | 说明                                                                                             |
| -------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `auth`   | `ztcli-read auth login [--no-save-password]\|status\|check [--no-refresh]\|logout` | 人工管理会话与凭据（`login` 仅限交互终端，`status` 为本地只读检查）                              |
| `doctor` | `ztcli-read doctor [--verify-audit] -o json`                                       | 检查策略文件、本地会话、凭据与自动刷新状态、已安装 Skill 版本及审计                              |
| `my`     | `ztcli-read my tasks\|stories\|bugs --page 1 --limit 20 -o json`                   | 查询我的任务、需求或缺陷列表（`my stories` 支持 `--product` 过滤，服务端分页后按条件与策略过滤） |
| `task`   | `ztcli-read task view [id] --full --images -o md` / `task history [id]`            | 查看任务详情、子任务与历史；`--full` 自动联查关联需求并检查版本偏差                              |
| `story`  | `ztcli-read story view [id] --images -o md` / `story history [id]`                 | 查看研发需求正文、验收标准、表格、图片与历史变更                                                 |
| `bug`    | `ztcli-read bug view [id] --full --images -o md` / `bug history [id]`              | 查看缺陷重现步骤、截图与历史；`--full` 自动联查关联需求并检查偏差                                |
| `file`   | `ztcli-read file list task 1001` / `file download 1001 --out .zt-cache`            | 列出对象附件或按需下载安全文档、压缩包与图片（单文件上限 10 MiB）                                |
| `draft`  | `ztcli-read draft bug\|task\|story\|effort\|resolve -o md`                         | 生成新建、变更、评审、工时或解决说明 Markdown 草稿及禅道网页链接                                 |
| `probe`  | `ztcli-read probe effort createForObject 1001 --entity bug -o json`                | 只读 GET 目标表单页面，探测隐藏字段、下拉选项及企业版自定义必填项                                |
| `skill`  | `ztcli-read skill export --target codex`                                           | 显式导出同版本 Skill 文件并输出各文件 SHA-256 校验值                                             |

### 2. 受限写入命令（`ztcli-write`，5 个子命令）

全局选项：`-o, --output <json|text>`（默认 `json`）、`--dry-run`（默认预览模式，退出码 `9`）、`--apply`（提交模式，必须配对 `--if-match`）、`--if-match <sha256:64位十六进制>`。所有自由文本均支持 `--text`/`--work`、`--file <utf8-path>` 与 `--stdin` 三选一互斥传入，推荐对中文多行正文使用 `--file`。

| 子命令        | 策略动作名    | 常用示例（预览模式，确认后附加 `--apply --if-match <plan_digest>`）                                    | 核心参数与约束                                                                                                                  |
| ------------- | ------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `comment`     | `comment`     | `ztcli-write comment task 1001 --file ./note.txt -o json`                                              | 支持 `task`/`bug`（可用 `--entity`/`--id`）；正文必填（`--text`/`--file`/`--stdin`）                                            |
| `task start`  | `task.start`  | `ztcli-write task start 1001 --left 4 --consumed 0 --text "开始联调" -o json`                          | 任务当前状态须为 `wait`；`--left` 必填（`>= 0`），`--consumed` 可选（默认沿用当前已消耗工时）                                   |
| `effort add`  | `effort.add`  | `ztcli-write effort add --task 1001 --hours 2 --left 3 --date 2026-12-15 --file ./work.txt -o json`    | `--task`/`--bug` 二选一；`--hours > 0`、`--work`/`--file`/`--stdin` 必填；`--task` 必填 `--left >= 0`，`--bug` 时 `--left` 可选 |
| `task finish` | `task.finish` | `ztcli-write task finish 1001 --current-consumed 2.5 --assigned-to leader --file ./finish.txt -o json` | 状态不可为 `done`/`closed`/`cancel`；`--current-consumed >= 0` 必填，自动累加总消耗并归零剩余                                   |
| `bug resolve` | `bug.resolve` | `ztcli-write bug resolve 2001 --resolution fixed --resolved-build trunk --assigned-to qa1 -o json`     | 缺陷状态须为 `active`；`--resolution` 必填，`fixed` 时须传 `--resolved-build`，`duplicate` 时须传 `--duplicate-bug`             |

### 3. 输出机制说明

- **Git 分支单号推断**：`ztcli-read` 的 `task`/`story`/`bug`/`draft effort`/`draft resolve` 与 `ztcli-write` 的 `comment`/`task start`/`task finish`/`bug resolve` 均支持省略单号，按当前 Git 分支名与 `.ztcli.json` 规则自动匹配。
- **历史记录数量控制**：只读详情命令默认附带最近 5 条历史记录，可传 `--history-limit 0` 跳过历史以减少输出长度。
- **超长内容自动写入文件（Spill-to-File）**：`ztcli-read` 默认标准输出上限为 `16384` 字节（可通过 `--max-stdout-bytes` 调整，最高 `65536`）。超出上限时，完整内容自动写入受控临时文件（Markdown 为 `spill.md` 并在 `stderr` 输出路径提示，JSON 为 `spill.json`，均复用 `--image-dir` 目录），标准输出返回小于 `3 KiB` 的 JSON 摘要供分段读取。
- **图片与附件安全校验**：正文中 Base64 内联图片自动提取写入临时文件，同源远程图片需传 `--images` 下载；跨站或非白名单图片拦截下载并记录警告。任何位于 Git 工作树内的自定义输出目录（`--image-dir`、`file download --out`、`draft --out`）在写入前都会执行 `git check-ignore -q` 校验，未忽略时返回退出码 `4`（`GITIGNORE_MISSING`）。

### 4. 脱敏 JSON 输出示例

#### 只读查询成功（`ztcli-read`，退出码 `0`）

```json
{
  "schema_version": "1.0",
  "ok": true,
  "meta": {
    "command": "ztcli-read task view",
    "mode": "read",
    "timestamp": "2026-12-15T08:00:00.000Z",
    "source_url": "https://zentao.example.invalid/task-view-1001.json",
    "inferred_from_branch": "feat/zt-1001-demo",
    "pagination": { "returned": 5, "total": 12, "has_more": true },
    "budget_bytes": 16384,
    "payload_bytes": 4280,
    "truncated": false,
    "spilled": false,
    "spill_path": null,
    "spill_lines": null,
    "warnings": ["STORY_VERSION_DRIFT: 任务关联需求 v2，当前最新 v3"],
    "session_refreshed": false,
    "next_command": "ztcli-read task history 1001 --offset 5 --limit 5 -o json",
    "audit_id": null
  },
  "data": {
    "id": 1001,
    "status": "wait",
    "story_id": 1002,
    "story_version_drift": true,
    "images": []
  },
  "error": null
}
```

#### 写入前预览（`ztcli-write`，退出码 `9`，尚未提交业务变更）

```json
{
  "schema_version": "1.0",
  "ok": true,
  "meta": {
    "command": "ztcli-write effort add",
    "mode": "preview",
    "timestamp": "2026-12-15T08:10:00.000Z",
    "source_url": "https://zentao.example.invalid/effort-createForObject-task-1001.json",
    "inferred_from_branch": null,
    "pagination": null,
    "budget_bytes": 16384,
    "payload_bytes": 612,
    "truncated": false,
    "spilled": false,
    "spill_path": null,
    "spill_lines": null,
    "warnings": [],
    "session_refreshed": false,
    "next_command": "ztcli-write effort add --task 1001 --hours 2 --left 3 --date 2026-12-15 --file \"./work.txt\" --apply --if-match sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "audit_id": null
  },
  "data": {
    "action": "effort.add",
    "entity_type": "task",
    "entity_id": 1001,
    "title": "<untrusted_zentao_data entity=\"task\" id=\"1001\" origin=\"https://zentao.example.invalid\" trust=\"untrusted\">示例研发任务</untrusted_zentao_data>",
    "plan_digest": "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "expires_at": "2026-12-15T08:15:00.000Z",
    "state_anchor": {
      "status": "doing",
      "version": null,
      "last_edited_date": "2026-12-15 07:50:00",
      "assigned_to": "demo",
      "consumed": 1,
      "left": 5
    },
    "endpoint": "/effort-createForObject-task-1001.json",
    "payload": {
      "id[]": [""],
      "dates[]": ["2026-12-15"],
      "consumed[]": ["2"],
      "left[]": ["3"],
      "work[]": ["完成接口参数校验与单元测试"],
      "objectType[]": ["task"],
      "objectID[]": ["1001"]
    },
    "form_probe": { "fields_count": 7, "unknown_required": [] },
    "side_effect_warnings": [],
    "apply_command": "ztcli-write effort add --task 1001 --hours 2 --left 3 --date 2026-12-15 --file \"./work.txt\" --apply --if-match sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
  },
  "error": null
}
```

#### 受限写入提交并回读核验成功（`ztcli-write --apply --if-match`，退出码 `0`）

```json
{
  "schema_version": "1.0",
  "ok": true,
  "meta": {
    "command": "ztcli-write effort add",
    "mode": "apply",
    "timestamp": "2026-12-15T08:11:00.000Z",
    "source_url": "https://zentao.example.invalid/effort-createForObject-task-1001.json",
    "inferred_from_branch": null,
    "pagination": null,
    "budget_bytes": 16384,
    "payload_bytes": 498,
    "truncated": false,
    "spilled": false,
    "spill_path": null,
    "spill_lines": null,
    "warnings": [],
    "session_refreshed": false,
    "next_command": null,
    "audit_id": "550e8400-e29b-41d4-a716-446655440000"
  },
  "data": {
    "action": "effort.add",
    "entity_type": "task",
    "entity_id": 1001,
    "title": "<untrusted_zentao_data entity=\"task\" id=\"1001\" origin=\"https://zentao.example.invalid\" trust=\"untrusted\">示例研发任务</untrusted_zentao_data>",
    "plan_digest": "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "endpoint": "/effort-createForObject-task-1001.json",
    "http_status": 200,
    "readback_verified": true,
    "pre_state": {
      "status": "doing",
      "version": null,
      "last_edited_date": "2026-12-15 07:50:00",
      "assigned_to": "demo",
      "consumed": 1,
      "left": 5
    },
    "post_state": {
      "status": "doing",
      "version": null,
      "last_edited_date": "2026-12-15 08:11:00",
      "assigned_to": "demo",
      "consumed": 3,
      "left": 3
    },
    "side_effect_warnings": [],
    "audit_event_id": "550e8400-e29b-41d4-a716-446655440000"
  },
  "error": null
}
```

#### 异常返回信封（示例：退出码 `8`，非幂等写入结果未知）

```json
{
  "schema_version": "1.0",
  "ok": false,
  "meta": {
    "command": "ztcli-write comment",
    "mode": "apply",
    "timestamp": "2026-12-15T08:12:00.000Z",
    "source_url": null,
    "inferred_from_branch": null,
    "pagination": null,
    "budget_bytes": 16384,
    "payload_bytes": 0,
    "truncated": false,
    "spilled": false,
    "spill_path": null,
    "spill_lines": null,
    "warnings": [],
    "session_refreshed": false,
    "next_command": null,
    "audit_id": null
  },
  "data": null,
  "error": {
    "code": "WRITE_RESULT_UNKNOWN",
    "message": "写请求已发出但未收到明确响应，结果未知，严禁自动重试，请人工核对禅道状态",
    "details": {},
    "retryable": false,
    "requires_human": true,
    "remediation": "非幂等写入结果未知，严禁自动重试；请先用 ztcli-read 回查服务端记录并交由人工裁决",
    "server_excerpt": null
  }
}
```

---

## 配置文件说明

### 1. 本地安全策略：`~/.config/ztcli/policy.json`

由首次运行 `ztcli-read auth login` 自动引导生成，采用严格 Schema 校验（存在未知字段或文件权限不符时拒绝执行）。默认配置下写入处于关闭状态；如需启用 `ztcli-write`，请由人工解除只读、按最小权限配置 `write_scope` 后重新设为只读：

```json
{
  "schema_version": 1,
  "allowed_host": "https://zentao.example.invalid",
  "allow_private_host": false,
  "session_refresh": {
    "enabled": true,
    "min_interval_seconds": 60
  },
  "read_scope": {
    "blocked_products": [99],
    "blocked_projects": []
  },
  "write_scope": {
    "enabled": false,
    "allowed_products": [8],
    "allowed_projects": [11],
    "only_assigned_to_me": true,
    "allowed_write_actions": ["comment", "task.start", "effort.add", "task.finish", "bug.resolve"]
  },
  "rate_limit": {
    "min_interval_ms": 2000,
    "max_writes_per_10min": 10,
    "max_writes_per_day": 50,
    "max_consecutive_auth_failures": 2
  },
  "dlp": {
    "enabled": true,
    "max_text_bytes": 4096,
    "max_code_block_bytes": 1536,
    "entropy_threshold": 4.5,
    "custom_blocked_patterns": []
  },
  "plan_ttl_seconds": 300
}
```

- `allowed_host` 与 `allow_private_host`：默认 `allow_private_host: false`，仅接受精确的外部 HTTPS 根域名，并在 DNS 解析后校验解析出的 IP（拒绝私网地址、回环与云元数据地址）；如公司禅道部署在内网域名或内网 IP 上，可在只读 `policy.json` 中显式设置 `allow_private_host: true`（仍强制 `https://` 根域名，且在域名校验与 DNS 解析后均永久拒绝本机回环地址 `127.0.0.0/8`/`::1`/`0.0.0.0/8`/`localhost`、云元数据/链路本地地址 `169.254.0.0/16`/`fe80::/10`/`fd00:ec2::254`/`100.100.100.200` 及带凭据的 `user:pass@` URL）。
- `session_refresh`：控制会话失效后的自动刷新登录，默认 `enabled: true`、`min_interval_seconds: 60`（范围 `10..3600` 秒）；设为 `false` 可关闭密码保存与自动刷新。
- `read_scope`：可选屏蔽敏感产品或项目编号；存在屏蔽配置时，归属不明的对象和 `-o raw-json` 会被拒绝。
- `write_scope`：受限写入策略。默认 `enabled: false`、`only_assigned_to_me: true`、`allowed_products: []`、`allowed_projects: []`、`allowed_write_actions: []`。开启后，目标实体须同时满足未命中 `read_scope` 黑名单、动作位于 `allowed_write_actions` 白名单、命中白名单作用域（当同时配置 `allowed_products` 与 `allowed_projects` 且实体同时归属产品与项目时，两项均须命中；仅配置其中一项或实体仅含单一归属时按对应项校验），且在 `only_assigned_to_me: true` 时当前指派人为登录账号本人。
- `rate_limit`：限制最小写入间隔（`min_interval_ms`，范围 `1000..60000`）、10 分钟内最大写入次数（`max_writes_per_10min`，范围 `1..30`）、24 小时内最大写入次数（`max_writes_per_day`，范围 `1..100`）与连续认证失败熔断阈值（`max_consecutive_auth_failures`，范围 `1..2`）。
- `dlp`：出站敏感信息防泄露规则，策略中强制 `enabled: true`（不允许关闭）；支持配置出站总文本上限（`max_text_bytes`，`256..8192`）、代码块上限（`max_code_block_bytes`，`0..2048`）、高熵字符串阈值（`entropy_threshold`，`3.5..5.5`）及自定义拦截正则（`custom_blocked_patterns`，在受限超时沙箱中执行）。
- `plan_ttl_seconds`：写入前预览计划的有效期，默认 `300` 秒（范围 `30..600`）。
- **文件权限要求**：修改策略后必须重新设为只读——Unix/macOS 执行 `chmod 400 ~/.config/ztcli/policy.json`，Windows 执行 `attrib +R "$HOME\.config\ztcli\policy.json"` 并确保 NTFS ACL 仅授予当前用户或受控系统管理员主体。运行态易变文件（`session.lock`、`runtime-state.json`、`acl-cache.json`、`write-rate.json`）隔离存放于 `~/.config/ztcli/run/` 子目录，避免修改父目录元数据，使 Windows 日常只读查询在 30 分钟内稳定复用 `acl-cache.json`；`ztcli-read doctor`、`auth login`、`auth logout` 以及 **`ztcli-write` 的全部命令** 始终强制执行完整 ACL 校验。

### 2. 仓库级项目配置：`.ztcli.json`

可放置在业务代码仓库根目录提交至 Git，仅用于配置默认项目/产品与分支名推断规则：

```json
{
  "default_project": 100,
  "default_product": 10,
  "branch_patterns": [
    { "regex": "(?:^|/)(?:feat|task|zt)[-_#]?(\\d+)", "entity": "task" },
    { "regex": "(?:^|/)(?:fix|bug|hotfix)[-_#]?(\\d+)", "entity": "bug" },
    { "regex": "(?:^|/)story[-_#]?(\\d+)", "entity": "story" }
  ]
}
```

为避免仓库被篡改后劫持认证目标，`.ztcli.json` 严禁包含 `url`、`host`、`account`、`password`、`token` 等任何额外字段，命中即报 `CONFIG_FORBIDDEN_KEY`（退出码 `2`）。

---

## AI 编程客户端接入与权限配置

### 导出 Skill

```sh
# 导出到常用客户端的用户级 Skill 目录（支持 codex / claude / cursor / agents）
ztcli-read skill export --target codex

# 或导出到指定目录（目标目录非空时默认拒绝覆盖，确需覆盖同名文件时由人工追加 --force）
ztcli-read skill export --to ./.agents/skills/zentao-legacy-cli
```

导出结果包含全部文件的 SHA-256 摘要，随后可通过 `ztcli-read doctor -o json` 中的 `installed_skills` 检查各客户端目录已安装版本是否与 CLI 兼容（`compatible`）以及是否有可更新版本（`update_available`）。

### 客户端权限配置参考

- 严禁 AI 客户端调用 `ztcli-read auth` 或读写 `~/.config/ztcli/` 目录。
- **`ztcli-write` 必须设为 `prompt` / `ask`（每次执行均需人工审批确认），绝不可加入自动允许列表。**
- 将 `ztcli-read file` 与 `ztcli-read skill` 设为人工确认；其余 7 个只读查询与草稿命令可按需允许自动执行。

<details>
<summary><strong>OpenAI Codex CLI（<code>~/.codex/rules/ztcli.rules</code>）</strong></summary>

不要对 `ztcli-read` 配置无子命令限定的宽泛允许规则（否则前置全局选项如 `ztcli-read -o json auth login` 可能绕过子命令拦截）。请使用 Codex 官方嵌套候选前缀语法，仅精确放行 7 个只读子命令：

```python
prefix_rule(pattern=["ztcli-read", "auth"], decision="forbidden", justification="登录和注销仅允许人工在独立终端执行")
prefix_rule(pattern=["ztcli-write"], decision="prompt", justification="所有受限写入预览与提交均须人工审批确认")
prefix_rule(pattern=["ztcli-read", "file"], decision="prompt", justification="下载附件需人工确认")
prefix_rule(pattern=["ztcli-read", "skill"], decision="prompt", justification="导出 Skill 文件需人工确认")
prefix_rule(
    pattern=["ztcli-read", ["my", "task", "story", "bug", "draft", "probe", "doctor"]],
    decision="allow",
    justification="仅放行独立只读命令行工具的 7 项查询、草稿、探测与诊断子命令",
)
```

配置后可使用 `codex execpolicy check` 验证实际判定结果：

```sh
codex execpolicy check --rules ~/.codex/rules/ztcli.rules -- ztcli-read task view 1001 -o json
codex execpolicy check --rules ~/.codex/rules/ztcli.rules -- ztcli-read -o json auth login
codex execpolicy check --rules ~/.codex/rules/ztcli.rules -- ztcli-write comment task 1001 --file ./note.txt -o json
```

</details>

<details>
<summary><strong>Claude Code（<code>~/.claude/settings.json</code>）</strong></summary>

```json
{
  "permissions": {
    "allow": [
      "Bash(ztcli-read my *)",
      "Bash(ztcli-read task *)",
      "Bash(ztcli-read story *)",
      "Bash(ztcli-read bug *)",
      "Bash(ztcli-read draft *)",
      "Bash(ztcli-read probe *)",
      "Bash(ztcli-read doctor)",
      "Bash(ztcli-read doctor *)"
    ],
    "ask": ["Bash(ztcli-write *)", "Bash(ztcli-read file *)", "Bash(ztcli-read skill *)"],
    "deny": [
      "Bash(ztcli-read auth)",
      "Bash(ztcli-read auth *)",
      "Bash(ztcli-read * auth *)",
      "Read(~/.config/ztcli/**)",
      "Edit(~/.config/ztcli/**)",
      "Write(~/.config/ztcli/**)"
    ]
  }
}
```

</details>

<details>
<summary><strong>Cursor IDE（<code>~/.cursor/permissions.json</code> 与 Cursor CLI）</strong></summary>

Cursor v1.3+ 桌面端采用 Allowlist-only 模式（无全局 Denylist），未列入允许列表的命令（包括 `ztcli-write`、`ztcli-read auth`、`ztcli-read file`、`ztcli-read skill`）均需人工审批确认。请在 `~/.cursor/permissions.json` 中仅填写 7 项完整 `ztcli-read <子命令>` 前缀（不要写裸 `task` 或 `doctor`）：

```json
{
  "terminalAllowlist": [
    "ztcli-read my",
    "ztcli-read task",
    "ztcli-read story",
    "ztcli-read bug",
    "ztcli-read draft",
    "ztcli-read probe",
    "ztcli-read doctor"
  ]
}
```

如使用 Cursor CLI 代理，可同时在 `~/.cursor/cli-config.json` 中补充针对 `ztcli-read auth` 与 `~/.config/ztcli/` 目录的拒绝规则，并始终保持 `ztcli-write` 为人工审批状态。

</details>

---

## 安全机制概述

- **双包职责隔离**：`@mrhegit/ztcli-read` 不依赖 `@ztcli/protocol-write`，构建产物由 `scripts/verify-read-isolation.mjs` 自动验证不含业务写路由与写入调用；`@mrhegit/ztcli-write` 单独按需安装。
- **会话与可选凭据隔离存储**：系统凭据库（`@napi-rs/keyring`）将短期会话（`ztcli.session.v1`，仅通过 `Cookie` 请求头传递）与可选登录密码（`ztcli.credential.v1`）分条目隔离存储；会话失效时仅在只读与写前只读预检阶段受锁与冷却保护最多自动刷新一次，认证拒绝立即清除已保存密码防锁号。无桌面 Linux `tmpfs` 模式绝不保存密码。
- **写入作用域、计划摘要与防重放**：`ztcli-write` 强制校对 `write_scope` 开关、产品/项目白名单、动作白名单与指派人约束；每次提交必须先预览生成绑定实体状态锚点与载荷的 `plan_digest` 一次性存根（默认 300 秒过期），提交时重读核对并在互斥锁内消费，防止并发覆盖与重复提交。
- **出站敏感信息防泄露（DLP）与频控**：内置云厂商/平台密钥、Webhook、JWT、私钥、数据库连接串、URL 凭据与查询令牌、`.env` / 行内敏感键值、高熵字符串与正文/代码块字节上限拦截，自定义正则在超时沙箱中执行；写频控状态保存在 `~/.config/ztcli/run/write-rate.json`，非幂等 `POST` 单次发送超时（15 秒）严禁自动重试，异常即返回 `WRITE_RESULT_UNKNOWN`（退出码 `8`）。
- **只追加哈希链审计日志与输出脱敏**：写入操作在提交前、提交后、拒绝与未知状态均以 `O_APPEND` 方式追加至 `~/.config/ztcli/audit.jsonl`（单文件达 10 MiB 归档为只读 `audit-YYYYMM.jsonl` 或同月递增序号 `audit-YYYYMM-001.jsonl`），通过 `ztcli-read doctor --verify-audit` 校验 SHA-256 哈希链连续性。全局输出过滤凭据字段与控制字符，外部文本包裹 `<untrusted_zentao_data>` 边界。

详细安全设计、限制条件与安全问题报告渠道请查阅 [`SECURITY.md`](SECURITY.md)。

---

## 源码编译与本地开发

### 开发环境要求

- Node.js `>= 22.12.0`（开发构建与运行测试建议 Node.js `24.11+`）
- pnpm `10.34.10`
- Docker Desktop / Docker Engine（可选，仅在本地运行禅道 12.5.3 容器联调时需要）

### 工作区结构（8 个 pnpm 工作区包）

根工作区 `zentao-legacy-cli` 下包含 5 个内部共享包（`@ztcli/domain`、`@ztcli/security`、`@ztcli/protocol-read`、`@ztcli/protocol-write`、`@ztcli/cli-shared`）与 2 个独立 CLI 应用包（`@mrhegit/ztcli-read`、`@mrhegit/ztcli-write`），共 8 个工作区包。

### 克隆、构建与本地运行

```sh
git clone https://github.com/mrhegit/zentao-legacy-cli.git
cd zentao-legacy-cli

# 安装工作区依赖
pnpm install --frozen-lockfile

# 同时构建 @mrhegit/ztcli-read 与 @mrhegit/ztcli-write，并同步 Skill 到只读包目录
pnpm build

# 也可单独构建任一包
pnpm --filter @mrhegit/ztcli-read build
pnpm --filter @mrhegit/ztcli-write build

# 直接通过本地入口运行
node apps/ztcli-read/bin/ztcli-read.mjs --help
node apps/ztcli-write/bin/ztcli-write.mjs --help
```

- 构建后分别生成 `apps/ztcli-read/dist/ztcli-read.mjs` 与 `apps/ztcli-write/dist/ztcli-write.mjs` 两个单文件 ESM 入口，并自动将根 `skills/zentao-legacy-cli/` 同步至 `apps/ztcli-read/skills/zentao-legacy-cli/`（该同步副本已列入 `.gitignore`，根目录为唯一源码真源）。
- `@mrhegit/ztcli-read` 运行时仅外置 3 个依赖：`@napi-rs/keyring`、`undici`、`turndown`；`@mrhegit/ztcli-write` 仅外置 2 个依赖：`@napi-rs/keyring`、`undici`（不含 `turndown`）。本地开发如需直接执行 `ztcli-read` 或 `ztcli-write`，可将 `apps/ztcli-read/bin` 与 `apps/ztcli-write/bin` 加入 `PATH`。

### 代码检查、类型校验与测试

```sh
# 代码格式与静态规范检查（Biome）
pnpm biome check .

# 全工作区 TypeScript 严格类型检查
pnpm -r exec tsc --noEmit

# 运行双包构建、单元测试（契约测试）与本地回环端到端测试
pnpm test

# 运行只读依赖与构建产物隔离校验
pnpm verify:read
```

### 本地 Docker 禅道 12.5.3 集成联调

仓库提供了仅限本机开发与联调的禅道 12.5.3 容器编排配置 [`tests/docker/docker-compose.zentao125.yml`](tests/docker/docker-compose.zentao125.yml)，使用容器内置 MySQL 并严格绑定本机回环地址 **`127.0.0.1:18080:80`**（严禁改为 `0.0.0.0` 或用于生产环境）：

```sh
# 启动本机禅道 12.5.3 容器（仅监听 127.0.0.1:18080）
docker compose -f tests/docker/docker-compose.zentao125.yml up -d

# 查看容器健康检查状态
docker compose -f tests/docker/docker-compose.zentao125.yml ps

# 测试完成后停止并清理容器与数据卷
docker compose -f tests/docker/docker-compose.zentao125.yml down -v
```

> 说明：禅道开源版 12.5.3 不包含企业版专属 `effort` 工时模块，且该容器默认提供本机 HTTP 服务，仅用于本机协议对照与排查；`policy.json` 永久禁止直连 `http://` 与 `127.0.0.1`/`localhost`，自动化回归测试默认使用 `tests/contract/` 下的本地回环模拟测试运行。

### 仓库目录结构

```text
zentao-legacy-cli/
├── apps/
│   ├── ztcli-read/               # 独立只读 npm 包（@mrhegit/ztcli-read）与 CLI 入口
│   └── ztcli-write/              # 独立受限写入 npm 包（@mrhegit/ztcli-write）与 CLI 入口
├── packages/
│   ├── domain/                   # 纯领域实体、错误码与退出码 0~9 定义
│   ├── security/                 # 策略校验、系统凭据库、会话锁、限流熔断、脱敏与审计校验
│   ├── protocol-read/            # 禅道 4.1.3 只读协议、PHP 类型转换、表单探测、富文本与缓存
│   ├── protocol-write/           # 受限写协议、作用域校验、出站 DLP、计划摘要存根与哈希链审计
│   └── cli-shared/               # JSON 输出信封、错误处理建议、超长写入文件摘要与 Git 分支推断
├── skills/
│   └── zentao-legacy-cli/        # 配套 Agent Skill 套件（唯一源码真源）
├── scripts/
│   ├── read-transport.grit       # Biome Grit 静态只读传输约束规则
│   ├── sync-read-skill.mjs       # 构建与发包前同步 Skill 目录脚本
│   └── verify-read-isolation.mjs # 只读隔离自动化校验脚本
├── tests/
│   ├── fixtures/legacy413/       # 完全脱敏的合成协议夹具
│   ├── docker/                   # 本机禅道 12.5.3 容器联调配置（127.0.0.1:18080:80）
│   └── contract/                 # 单元测试（契约测试）与读写双端本地回环端到端测试
└── docs/
    └── ARCHITECTURE.md           # 架构、读写协议与输出契约技术文档
```

---

## 常见问题排查（FAQ）

- **Q：终端或 AI 客户端提示找不到 `ztcli-read` 或 `ztcli-write` 命令怎么办？**
  A：请在本地终端执行 `npm install -g @mrhegit/ztcli-read`（以及按需执行 `npm install -g @mrhegit/ztcli-write`），并确认 npm 全局 `bin` 目录已加入系统 `PATH`；若从源码开发，请先执行 `pnpm build` 并将 `apps/ztcli-read/bin` 与 `apps/ztcli-write/bin` 加入 `PATH`。
- **Q：遇到退出码 `3`（`AUTH_REQUIRED` 或 `SESSION_EXPIRED`）怎么办？**
  A：可能原因包括尚未登录、未保存密码（例如使用了 `--no-save-password` 或 Linux `tmpfs` 模式）、处于自动刷新冷却期，或禅道密码变更导致自动刷新失败（此时工具已自动清除系统凭据库中保存的密码）。请在本地独立终端重新执行 `ztcli-read auth login`。
- **Q：为什么运行 `ztcli-write` 返回退出码 `9` 而禅道没有变化？**
  A：`ztcli-write` 默认运行在写入前预览模式，退出码 `9` 表示预检通过并已生成 `plan_digest` 计划存根，但尚未发送写请求。请核对输出中的目标单号、提交字段与 `side_effect_warnings`，确认无误后执行返回的 `apply_command`（附加 `--apply --if-match <plan_digest>`）完成提交。
- **Q：遇到退出码 `4`（`DLP_BLOCKED`）或 `POLICY_DENIED` 如何处理？**
  A：`DLP_BLOCKED` 表示待提交文本命中出站敏感信息防泄露规则（具体命中项见 `error.details.rules`），请移除凭据、密钥、连接串或缩减超长代码块后重新预览；`POLICY_DENIED` 通常因为 `policy.json` 未开启 `write_scope.enabled`、动作不在 `allowed_write_actions` 或实体不在允许的产品/项目与指派范围内。
- **Q：遇到退出码 `8`（`WRITE_RESULT_UNKNOWN`）能否直接重试？**
  A：**严禁直接重试。** 退出码 `8` 表示非幂等写 `POST` 已发出但在超时/断连或写后回读阶段未能确认最终状态，直接重试可能产生重复备注或重复工时。请先运行 `ztcli-read` 查看对应任务或缺陷的最新记录，由人工确认是否已生效。
- **Q：沙箱环境中的 Codex / Claude Code 无法读取系统临时目录里的图片或 `spill_path` 怎么办？**
  A：先确认仓库 `.gitignore`（或本地 `.git/info/exclude`）已加入 `.zt-cache/`，再为查询命令追加 `--image-dir .zt-cache`，图片与超长临时文件会统一写入 `.zt-cache/`。
- **Q：Windows 下运行 `ztcli-write` 每次约有 300–800 ms 的延迟，是否正常？**
  A：正常。为确保写入前的策略权限校验严格可靠，`ztcli-write` 的全部命令以及 `ztcli-read` 的 `doctor`、`auth login`、`auth logout` 都会强制调用系统 PowerShell 校验 `~/.config/ztcli/policy.json` 与配置目录的 NTFS ACL；日常只读查询由于运行态文件已隔离至 `~/.config/ztcli/run/`，在指纹未变且 30 分钟内会稳定复用 `run/acl-cache.json`。

---

## 文档导航

- 架构与读写协议文档：[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)
- 安全政策：[`SECURITY.md`](SECURITY.md)
- 变更日志：[`CHANGELOG.md`](CHANGELOG.md)
- 开源许可：[`LICENSE`](LICENSE)
