# zentao-legacy-cli

[![Node.js >=22.12](https://img.shields.io/badge/node-%3E%3D22.12-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Target ZenTao](https://img.shields.io/badge/ZenTao-Biz%204.1.3%20%2F%20OSS%2012.5.x-0c64eb)](docs/ARCHITECTURE.md)
![Version 1.0.2](https://img.shields.io/badge/version-1.0.2-0a7ea4)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

面向 **禅道企业版 4.1.3** 及对应 **开源版 12.5.x**（旧版 ZenTaoPHP `PATH_INFO` 接口，不含 RESTful API v1/v2；其他版本不做额外保证）的读写合一 TypeScript 命令行工具（`@mrhenpm/ztcli` / `ztcli`）与配套 Agent Skill（[`skills/zentao-legacy-cli/SKILL.md`](skills/zentao-legacy-cli/SKILL.md)），适用于日常终端操作及 Codex、Claude Code、Cursor 等 AI 编程客户端。

## 核心能力

- `ztcli` 将查询、表单探测、草稿生成、附件下载和 29 项写操作放在同一个命令行工具中，共享配置、会话与 HTTP 连接池。
- **查询**支持按项目、产品或个人角色筛选任务、缺陷和需求，按创建日或最后编辑日汇总工作。可一次查看多张单据，也可查看关联任务、需求、缺陷、测试用例、版本和工时明细。
- **写入**支持评论、工时登记、状态流转、新建、拆分子任务、增量编辑、需求评审、附件和正文图片上传。任务和缺陷可批量编辑、指派或关闭。
- **预检**使用 `--dry-run`，检查表单、字段差异和待上传文件，不提交业务表单或上传图片。预检和正式提交都受 `allow_write`、`allowed_projects` 和 `allowed_products` 限制。
- **会话管理**按站点地址和账号保存会话。同一域名下的不同部署子路径使用独立凭据。
- **面向自动化与 AI 客户端的输出格式**：支持 `json`、`md`、`table`、`text`、`raw-json` 五种格式；`-o json` 保持单一合法 JSON 输出与 `stdout`/`stderr` 分离；超长内容自动转存本地文件并返回精简索引摘要。

---

## 安装与快速开始

运行时最低要求 **Node.js `>= 22.12.0`**。

### 1. 全局安装

```sh
npm install -g @mrhenpm/ztcli
ztcli --version
```

### 2. 登录禅道

交互式登录（首次运行会自动引导创建 `~/.config/ztcli/config.json`，密码输入不回显）：

```sh
ztcli auth login
```

无交互环境或脚本中使用 `--password-stdin`（不提供明文 `--password` 选项）：

```sh
printf '%s\n' "$ZENTAO_PASSWORD" | ztcli auth login \
  --url http://192.168.1.10/zentao \
  --account demo \
  --password-stdin
```

- 系统密钥环可用时默认保存密码，可用 `ztcli auth login --no-save-password` 只保存会话。没有密钥环时，会话保存在 `~/.config/ztcli/session.json`（`0600`），不保存密码。
- `ztcli auth status` 检查本地存储，`ztcli auth check --no-refresh` 在线核验当前会话。浏览器和 CLI 各自保存会话。存储无法读取时，`auth status` 的 `logged_in` 和 `doctor` 的 `session_present` 为 `null`，保活进程仅按站点和账号匹配。请先检查存储，避免重复登录。
- 密钥环已保存密码时，缺少会话或会话过期可能触发**自动重新登录**，即使只做查询或预检也可能产生登录记录。加 `--no-refresh` 可单次禁用，运行 `ztcli config set allow_auto_relogin false` 可持续禁用。两者都不影响手动登录。在 `-o json`/`raw-json` 或非 TTY 环境下自动重新登录成功不会向 `stderr` 输出提示（结果通过 `meta.session_refreshed: true` 传达），异常或存储降级告警仍输出至 `stderr`。
- `ztcli auth logout` 尝试注销并清理本地会话与已保存密码。`session_cleared` 为 `null` 表示无法确认密钥环和本地文件中的会话均已清除，请检查会话存储后重新注销。若无法确认旧密码已清除，CLI 会发出警告并关闭密钥环自动重新登录。

#### 按需后台保活（默认开启）

登录或需要认证的业务命令成功后，CLI 会按需启动一个独立的 Node.js 进程。联网预检（`--dry-run`）也计入活动，批量命令须全部成功。每次自动启动新进程时，交互终端会提示进程号、检查间隔、空闲时限和关闭命令。复用已有进程时不重复提示。在非交互（非 TTY）环境下，若当前没有运行中的保活进程，业务命令不会自动派生新进程；用户在独立终端运行 `ztcli auth keep-alive start` 后，后续非 TTY 调用可跨调用自动续期。若同会话保活进程在启动阶段被宿主环境终止（`stop_reason: "start_terminated"`），自动派生会暂停，直至手动启动或下次重新登录恢复。

关闭终端后保活仍会继续。后台每隔 8 分钟检查一次“我的任务”，新的业务活动会推迟下次检查。持续使用时没有固定运行时长上限。默认空闲 2 小时后进程退出，下次使用时可再次启动。保活检查、`auth check`、`auth status` 和 `doctor` 不延长空闲时限。

- 用 `ztcli auth status -o text` 查看当前会话的保活开关、进程号、预计剩余时间、最近活动、检查结果和停止原因。此命令只查本地，确认会话在线请用 `ztcli auth check --no-refresh`。
- `ztcli auth keep-alive stop` 关闭保活并请求进程退出。`ztcli auth keep-alive start` 重新开启并立即检查一次。开关会保存在本地配置中。注销、更换会话、切换站点或账号、修改 TLS 验证设置时，CLI 会通知旧进程退出。用 `ztcli config set keep_alive_ttl 30m` 可将空闲时长改为 30 分钟。
- 保活需要读取“我的任务”的权限，只使用现有会话。能否延长会话取决于服务端策略。

只想用现有会话查询一次，可运行 `ztcli task view 1001 --no-refresh --no-keep-alive`。`--no-refresh` 禁止本次自动重新登录，`--no-keep-alive` 阻止本次命令自动启动保活或延长空闲时限，不会停止已有进程。

前台诊断用 `ztcli auth keep-alive start --foreground --interval 1m --duration 5m`，不改保活开关。同一会话已有保活进程时不能重复启动。按 Ctrl+C 可提前结束。交互终端省略 `--duration` 时按空闲时长退出。非交互终端必须同时指定 `--non-interactive` 和 `--duration`。前台按指定间隔检查，其他业务请求不会推迟检查。

#### 停止保活与退出登录

| 目的                   | 操作                         | 结果                                                                       |
| ---------------------- | ---------------------------- | -------------------------------------------------------------------------- |
| 保留登录，关闭保活     | `ztcli auth keep-alive stop` | 保存关闭设置并请求进程退出。下次使用不会自动启动                           |
| 保留保活设置，退出账号 | `ztcli auth logout`          | 请求停止保活、注销当前会话并清理本地会话与已保存的密码。下次登录沿用原开关 |
| 仅结束前台诊断         | 在诊断终端按 Ctrl+C          | 不改保活开关，也不注销                                                     |

用 `ztcli auth status -o text` 查看当前会话的状态。“停止中”表示请求已发出，请等到“已停止”。若从未启动且没有进程号，无需等待。注销或更换会话后，状态不再显示旧进程，可用原进程号在系统中确认退出。进程异常退出后，开关仍开启时，下次成功的业务命令可以再次启动保活。

#### 升级与卸载

以下命令适用于 npm 全局安装。Windows 上运行中的进程可能占用安装文件。先记下自动保活开关和进程号，运行 `ztcli auth keep-alive stop` 并确认进程退出。没有配置过站点时可以直接升级或卸载。

- **升级**。运行 `npm install -g @mrhenpm/ztcli@latest`，再用 `ztcli --version` 核对版本。要恢复原先开启的保活，可用 `ztcli config set keep_alive true` 等待下次业务活动，或在会话有效时用 `ztcli auth keep-alive start` 立即启动。
- **卸载**。如需清理登录信息，先运行 `ztcli auth logout` 并核对注销结果，再执行 `npm uninstall -g @mrhenpm/ztcli`。卸载命令只移除程序包。用户配置、缓存、系统凭据库中的条目和已导出的 Skill 需要单独管理。

### 3. 检查环境与配置

```sh
ztcli doctor -o text
ztcli config show -o text
```

如需关闭所有写操作或限制可写入的产品/项目范围：

```sh
ztcli config set allow_write false
ztcli config set allowed_products "8,9"
ztcli config set allowed_projects 11
# 内网自签名 HTTPS 证书按需启用
ztcli config set allow_insecure_tls true
```

### 4. 导出配套 Agent Skill（可选）

配套 Skill 支持 CLI `>=1.0.2` 且 `<2.0.0`。运行 `ztcli doctor` 可检查已安装的 Skill 是否兼容。

```sh
ztcli skill export --target codex   # 支持 codex | claude | cursor | agents
ztcli skill export --to ./my-skills # 或导出到自定义目录（覆盖已有文件加 --force）
```

---

## 常用命令示例

### 查询与草稿

```sh
# 查看可访问的产品、项目以及指定项目的成员和版本
ztcli product list --keyword 交易 --all
ztcli project list --status doing --all
ztcli user list --project 11 --keyword 张
ztcli build list --project 11
ztcli module list --product 8
ztcli build list --product 8
ztcli build view 12
ztcli case list --product 8 --keyword 登录
ztcli case view 41

# 项目任务、产品缺陷和研发需求。--all 从第一页开始扫描，默认最多处理 500 条
ztcli task list --project 11 --assigned-to demo --status doing --all --fields "id,title,status"
ztcli bug list --product 8 --keyword 登录 --date-field edited --since 2026-12-01 --until 2026-12-15
ztcli story list --product 8 --all --max-items 1000 --fields "id,title"

# 按角色筛选列表（只返回必要字段）
ztcli my tasks --role assignedTo --project 11 --fields "id,title,status" -o json
ztcli my bugs --role openedBy --product 8 -o table
ztcli my stories --role assignedTo --product 8 -o json

# 查看详情（支持单号、省略单号按当前 Git 分支推断，或直接传入当前站点的禅道详情链接）
ztcli view "https://zentao.example.internal/task-view-1001.html" --full -o md
ztcli task view 1001 "https://zentao.example.internal/task-view-1002.html" --brief
ztcli bug view 2001 --fields "id,title,steps"
ztcli task view 1001 --full --images -o md
ztcli bug view 2001 --full --images -o md
ztcli story view 3001 --related --images -o md
ztcli task history 1001 --offset 0 --limit 20 -o json

# 附件清单与流式下载（保留原始文件名，重名自动编号）
ztcli file list task 1001 -o json
ztcli file download 501 --out ./downloads
ztcli file download --bug 2001 --all --out ./downloads

# 按日志日期汇总个人工时（企业版），或读取一张单据的工时
ztcli effort list --since 2026-12-01 --until 2026-12-07 --all --fields "date,object_id,work,consumed"
ztcli effort list --task 1001
ztcli effort list --bug 2001

# 探测表单必填字段与下拉选项
ztcli probe bug create --product 8 --options-only -o json
ztcli probe task create --project 11 --module 5 --story 3001 --options-only -o json

# 生成子任务、工时和解决说明草稿。新建需求的草稿还需填写需求正文。
ztcli draft subtasks --project 11 --parent 1001 --out .zt-cache/subtasks.md
ztcli draft effort --since yesterday -o json
ztcli draft resolve --id 2001 --base main -o json
ztcli draft effort --id 1001 --since yesterday --check-story -o json
```

### 写入操作（默认直接提交，加 `--dry-run` 仅预检）

```sh
# 追加评论
ztcli comment task 1001 --text "已完成接口联调"

# 登记工时（企业版 4.1.3 使用 effort add；开源版 12.5.x 使用 task estimate）
ztcli effort add --task 1001 --hours 2 --left 3 --work "完成订单状态机修复"
ztcli task estimate 1001 --hours 2 --left 3 --work "完成订单状态机修复"

# 任务与缺陷流转
ztcli task start 1001 --left 4
ztcli task finish 1001 --current-consumed 2 --assigned-to leader
ztcli bug confirm 2001 --pri 1
ztcli bug resolve 2001 --resolution fixed --resolved-build trunk --text "已修复空指针问题"

# 增量编辑，先检查表单中可编辑的字段及差异
ztcli task edit 1001 --estimate 8 --desc-append "补充压测结论" --dry-run -o text
ztcli task edit 1001 --estimate 8 --desc-append "补充压测结论"

# 提交前填写子任务草稿中每个 items 项的 title、预计工时和说明
ztcli bug create --product 8 --title "空参数提交返回 500" --steps "1. 清空参数提交" --attach ./error.png
ztcli task split 1001 --from-draft .zt-cache/subtasks.md
ztcli file upload task 1001 --attach ./report.pdf:测试报告

# 需求新建与变更（支持 --no-review 提交免评审）
ztcli story create --product 8 --title "支持导出 CSV" --spec-text "列表页支持导出当前筛选结果" --no-review

# 修改需求属性、指派或激活已关闭需求
ztcli story edit 3001 --pri 2 --estimate 5 --dry-run
ztcli story assign 3001 --assigned-to demo --dry-run
ztcli story activate 3002 --dry-run

# 多编号共享相同参数，逐项核对预检结果
ztcli task assign 1001 1002 --assigned-to demo --dry-run
ztcli bug edit 2001 2002 --pri 2 --dry-run
ztcli bug close 2003 2004 --text "已回归" --dry-run

# 预检任务描述中的本地图片
ztcli task edit 1001 --desc-file ./notes/task.md --upload-images --dry-run
```

使用 `--spec` 或 `--from-draft` 时，单号和所属项目或产品编号需与命令行一致。`draft story --id 3001` 未指定标题时保留原标题。评审草稿需明确填写 `result` 或在提交时指定 `--result`。需求新建与变更规格中的 `need_not_review` 只接受布尔值 `true` 或 `false`。

### 正文图片和普通附件

Markdown 中的 `![示例](images/demo.png)` 默认只保留图片文字。要把本地图片插入正文，请显式使用 `--upload-images`。任务、缺陷和需求新建时配合 `--file`，修改时分别使用 `task edit --desc-file`、`bug edit --steps-file` 和 `story change --spec-file`。相对路径以正文文件所在目录为准，支持 PNG、JPEG、GIF、WebP，远程网址不会被下载上传。代码示例和转义的图片语法不会触发上传。需求验收标准不支持本地图片上传。普通附件仍用 `--attach`。

预检可在 `inline_images` 核对图片。实际提交会先上传图片，再保存表单。若后续失败，可能有图片未绑定，请先核查再操作。详见[写入说明](skills/zentao-legacy-cli/references/write-workflow.md)。

---

## 命令总览

全局选项包括 `-o, --output <json|md|table|text|raw-json>`、`--no-refresh`、`--no-keep-alive`、`--dry-run`、`-V, --version`、`-h, --help`。`--dry-run` 仅适用于业务写命令，其他命令收到该选项会在执行前返回 `INVALID_ARGUMENT`。

| 顶级命令             | 子命令                                                                                                                                                             | 说明                                                  |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| `auth`               | `login`、`status`、`check`、`keep-alive start`、`keep-alive stop`、`logout`                                                                                        | 登录会话与凭据管理                                    |
| `config`             | `show`、`set <key> <value>`                                                                                                                                        | 查看和修改 `~/.config/ztcli/config.json`              |
| `doctor`             | —                                                                                                                                                                  | 检查运行环境、配置、会话状态与 Skill 版本             |
| `view`               | `<url>`                                                                                                                                                            | 按当前站点的禅道详情链接直查任务、缺陷或需求详情      |
| `product`、`project` | `list`                                                                                                                                                             | 按名称、状态筛选，可用 `--all` 跨页查询               |
| `user`               | `list --project <id>`                                                                                                                                              | 按账号或姓名查询项目成员                              |
| `build`              | `list`、`view <id>`                                                                                                                                                | 按项目或产品列出版本，查看关联需求和缺陷              |
| `case`               | `list --product <id>`、`view <id>`                                                                                                                                 | 查看测试用例、步骤和预期结果                          |
| `module`             | `list --product <id>`                                                                                                                                              | 产品的研发需求模块                                    |
| `my`                 | `tasks`、`stories`、`bugs`                                                                                                                                         | 按角色与条件筛选我的条目列表                          |
| `task`               | `list`、`view`、`history`、`start`、`finish`、`assign`、`pause`、`restart`、`create`、`split`（`batch-create`）、`edit`、`estimate`、`activate`、`close`、`cancel` | 任务查询、流转、编辑、新建与批量拆分子任务            |
| `bug`                | `list`、`view`、`history`、`confirm`、`assign`、`create`、`edit`、`resolve`、`close`、`activate`                                                                   | 缺陷查询、确认、解决、编辑、新建与关闭激活            |
| `story`              | `list`、`view`、`history`、`create`、`edit`、`assign`、`activate`、`change`、`review`、`close`                                                                     | 需求查询、属性编辑、指派、激活、变更与评审            |
| `file`               | `list <entity> <id>`、`download [file_id]`、`upload [entity] [id]`                                                                                                 | 单附件流式下载，或指定一张单据和 `--all` 下载全部附件 |
| `comment`            | `[entity] [id]`                                                                                                                                                    | 为任务、缺陷或需求发表评论                            |
| `effort`             | `list`、`add`                                                                                                                                                      | 查询个人或单据工时，企业版可登记任务或缺陷工时        |
| `draft`              | `bug`、`task`、`story`、`subtasks`、`effort`、`resolve`                                                                                                            | 生成本地 Markdown 草稿与对应网页链接                  |
| `probe`              | `<module> <action> [id]`                                                                                                                                           | 只读探测表单字段、必填项与下拉枚举值                  |
| `skill`              | `export`                                                                                                                                                           | 导出内置 Agent Skill                                  |

---

## 配置文件与环境变量

### 本地主配置：`~/.config/ztcli/config.json`

普通用户读写权限（目录 `0700`，文件 `0600`），可用 `ztcli config set` 或文本编辑器直接维护：

```json
{
  "base_url": "https://zentao.example.internal/zentao",
  "default_account": "demo",
  "default_output": "json",
  "allow_write": true,
  "allow_auto_relogin": true,
  "keep_alive": true,
  "keep_alive_ttl": "2h",
  "allowed_products": [],
  "allowed_projects": [],
  "allow_insecure_tls": false
}
```

| 字段                 | 类型       | 默认值   | 说明                                                                               |
| -------------------- | ---------- | -------- | ---------------------------------------------------------------------------------- |
| `base_url`           | `string`   | 必填     | 禅道访问地址（支持 `http://`/`https://`、内网 IP、回环地址与子路径；禁止内嵌凭据） |
| `default_account`    | `string`   | 自动记录 | 默认登录账号                                                                       |
| `default_output`     | `string`   | `"json"` | 默认输出格式：`json`、`md`、`table`、`text` 或 `raw-json`                          |
| `allow_write`        | `boolean`  | `true`   | 业务写入开关，设为 `false` 时拒绝提交和预检                                        |
| `allow_auto_relogin` | `boolean`  | `true`   | 允许用系统密钥环中已保存的密码自动重新登录                                         |
| `keep_alive`         | `boolean`  | `true`   | 登录或已认证的业务命令成功时按需启动后台保活                                       |
| `keep_alive_ttl`     | `string`   | `"2h"`   | 保活进程的空闲时长，正整数加 `m` 或 `h`，范围 15 分钟～8 小时                      |
| `allowed_products`   | `number[]` | `[]`     | 允许写入的产品 ID 列表；空数组表示不限制                                           |
| `allowed_projects`   | `number[]` | `[]`     | 允许写入的项目 ID 列表；空数组表示不限制                                           |
| `allow_insecure_tls` | `boolean`  | `false`  | 设为 `true` 时允许自签名证书或跳过证书链校验                                       |
| `session_store`      | `string`   | 自动维护 | 会话存储方式：`keyring`（系统密钥环）或 `file`（`~/.config/ztcli/session.json`）   |

用 `ztcli config set allowed_projects "11,12"` 限制可写范围。`all` 或 `[]` 表示取消该项限制。关闭业务写入和预检使用 `ztcli config set allow_write false`。

### 仓库级配置：`.ztcli.json`（可选）

放置在 Git 仓库根目录（最大 64 KiB），用于提供默认项目/产品与 Git 分支单号匹配规则：

```json
{
  "default_project": 11,
  "default_product": 8,
  "default_module": 2,
  "default_build": "trunk",
  "default_task_type": "devel",
  "default_output": "json",
  "branch_patterns": [
    { "regex": "(?:^|/)(?:feat|task|zt)[-_#]?(\\d+)", "entity": "task" },
    { "regex": "(?:^|/)(?:fix|bug|hotfix)[-_#]?(\\d+)", "entity": "bug" },
    { "regex": "(?:^|/)story[-_#]?(\\d+)", "entity": "story" }
  ]
}
```

- 输出格式回退优先级：CLI `-o/--output` > `.ztcli.json` `default_output` > `~/.config/ztcli/config.json` `default_output` > `json`；写命令仅支持 `json` 与 `text`，未显式传 `-o` 且配置默认值为非 `json`/`text` 时自动回退为 `json`。
- 可选填 `base_url` 仅作团队约定参考，不会覆盖 `~/.config/ztcli/config.json` 中的用户主配置。
- 每条分支正则的匹配时限为 100 毫秒。表达式无效或匹配超时会返回 `CONFIG_INVALID`。

### 环境变量

- `HTTPS_PROXY` / `HTTP_PROXY`（支持大小写）：自动启用 `undici` `EnvHttpProxyAgent` 转发请求。
- `NODE_EXTRA_CA_CERTS`：为企业内网私有 CA 证书指定受信任根证书文件。

---

## 输出结构与退出码

`-o json` 始终向 `stdout` 输出单个合法 JSON，告警与交互提示输出至 `stderr`：

```json
{
  "schema_version": "1.0",
  "ok": true,
  "meta": {
    "command": "ztcli task view",
    "mode": "read",
    "source_url": "https://zentao.example.internal/task-view-1001.json",
    "spilled": false,
    "warnings": [],
    "session_refreshed": false
  },
  "data": {},
  "error": null
}
```

- `meta.mode` 取值为 `"read"`、`"write"` 或 `"dry-run"`。
- `my` 按本人角色查询。要查其他成员的单据，使用 `task list --project` 或 `bug list --product`、`story list --product`。不指定状态时查询所有可见状态。省略必需的项目或产品编号时，使用仓库的 `default_project` 或 `default_product`。显式参数优先。
- 列表默认每页 20 条，在客户端按已读记录筛选。`--keyword` 忽略大小写。任务、缺陷、需求、用例和 `my` 列表可用 `--date-field opened`（默认）按创建日筛选，或用 `--date-field edited` 按最后编辑日筛选。`--since` 和 `--until` 使用 `YYYY-MM-DD`，包含起止两天。单页没有匹配项时，请检查 `meta.pagination.has_more`。
- 任务、缺陷、需求、用例、产品、项目和个人工时列表的 `--all` 从首页逐页读取，按编号去重。默认每页 100 条，`--max-items` 默认限制为筛选前 500 条。实际页长以服务端响应为准。翻页期间页码回退时保留已读结果，`meta.pagination.complete` 为 `false`。手动指定越界的 `--page` 会报错。各字段含义和示例见[查询说明](skills/zentao-legacy-cli/references/read-workflow.md)。
- 任务、缺陷、需求详情使用 `--brief` 查看摘要，或用 `--fields` 选择顶层字段。`--brief` 不能与 `--fields` 同用。仅 `task view` 和 `bug view` 支持 `--full`，也不能与 `--brief` 同用；使用顶层 `ztcli view <url>` 传入需求链接时会自动忽略 `--full`。任务和缺陷选择 `story` 或 `story_version_drift` 时会读取关联需求。同时使用 `--full` 和 `--fields` 时，以选定字段为准。`story_version_drift` 为 `true` 表示单据关联的需求版本与当前版本不同，`false` 表示一致，`null` 表示未核对或缺少版本号。下载详情图片时不能使用 `--brief`，指定 `--fields` 时必须选中 `images`。
- `--related` 附带当前单据的一层关联摘要，可搭配 `--brief`。使用 `--fields` 时需选中 `related`。关联内容以服务器返回的可见条目为准。
- `draft effort` 和 `draft resolve` 的 JSON 包含 `markdown` 和 `evidence`。后者列出本地 Git 提交、已提交文件变化和工作区统计，口径见[Git 说明](skills/zentao-legacy-cli/references/effort-git.md)。默认从本地整理，`--base` 和 `--since` 不能同时指定。需要联网核对关联需求版本时，显式添加 `--check-story`，检查 `data.story_check`。
- 个人工时通过 `effort list` 查询，按日志日期过滤。选择 `--fields "work,images"` 可同时查看工时内容和对应图片清单。指定 `--task` 或 `--bug` 时只查询对应单据，不能同时传分页参数。开源版 12.5.3 可以读取任务工时，缺少个人和缺陷工时接口时返回 `CAPABILITY_UNSUPPORTED`。
- `build view` 显示版本页面返回的需求和缺陷。若 `story_total` 或 `bug_total` 大于返回的条数，请在网页核对后续页面。`case view` 和 `build view` 只接受单个编号，含图片时会返回 `images` 清单。
- 创建需要能读取本人创建列表。单条成功返回 `created_id`，批量成功按输入顺序返回 `created_ids`，排除禅道为保留已耗工时而克隆的子任务。独立上传只用 `entity_id` 标识所属单据，文件编号请查 `file list`。
- 服务端提示同名并指向已有单据时退出 `6`。开源版 12.5.3 拒绝同一批次内重复的任务名称时，返回校验错误，退出 `2`。写入后响应不明、编号冲突、回查失败或只创建了部分单据时退出 `8`。请先核对列表或父任务，避免重复提交。
- 查询和多编号写入默认采用 16 KiB 的输出预算。部分查询命令可用 `--max-stdout-bytes` 调整，最高 1048576 字节。多编号写入和预检的预算固定。超出预算时先检查 `meta.spilled`，通过 `meta.spill_path` 查看完整内容。实际写入后若转存失败，CLI 会告警并在标准输出保留结果。

### 多编号的结果与部分失败

任务、缺陷和需求的 `view`，以及任务和缺陷的 `edit`、`assign`、`close`，可以用空格分隔多个编号。每次最多指定 100 个不同编号，多编号写入不可同时指定 `--id`，用于多编号编辑的 `--spec` 或 `--spec-stdin` 也不能包含目标编号。只传一个编号时返回原有单条结果。

客户端按输入顺序逐单执行。JSON 的 `data.items` 包含成功项 `{id, data, warnings}`。有历史分页时，成功项另带 `pagination` 和 `next_command`。`data.errors` 包含失败项的编号、错误码和说明，`data.summary` 给出 `requested`、`succeeded`、`failed`。会话失效、未登录或参数错误时停止，`data.skipped_ids` 列出尚未执行的编号，不计入失败数。单张单据不存在或超出允许范围时继续处理其余编号。任一项失败时 `ok: false`，退出码非零。若存在写入结果未知的条目，优先退出 `8`。已成功写入的条目不会回滚。先核对失败编号的实际状态，避免整批重试。

| 退出码 | 含义                     | 对应 `error.code`                                                                                      |
| -----: | ------------------------ | ------------------------------------------------------------------------------------------------------ |
|    `0` | 成功（含 `--dry-run`）   | —                                                                                                      |
|    `1` | 协议解析或内部错误       | `INTERNAL_ERROR`、`PROTOCOL_INTEGRITY_ERROR`、`PROTOCOL_PARSE_ERROR`                                   |
|    `2` | 参数、校验或接口兼容错误 | `INVALID_ARGUMENT`、`EMPTY_INPUT`、`VALIDATION_ERROR`、`SKILL_TARGET_EXISTS`、`CAPABILITY_UNSUPPORTED` |
|    `3` | 未登录或会话过期         | `AUTH_REQUIRED`、`SESSION_EXPIRED`                                                                     |
|    `4` | 配置、范围或权限限制     | `CONFIG_INVALID`、`POLICY_DENIED`、`SECURITY_CROSS_ORIGIN_REDIRECT`、`FORBIDDEN`                       |
|    `5` | 目标单据不存在           | `NOT_FOUND`                                                                                            |
|    `6` | 业务状态冲突             | `STATE_CONFLICT`                                                                                       |
|    `7` | 网络错误、限流或服务端错 | `NETWORK_ERROR`、`RATE_LIMITED`、`SERVER_ERROR`                                                        |
|    `8` | 写请求结果未知（勿重试） | `WRITE_RESULT_UNKNOWN`                                                                                 |

---

## 本地开发与构建

构建工具 `tsdown` 要求 Node.js 版本满足 `^22.18.0 || ^24.11.0 || >=26.0.0`。运行已安装的 CLI 需要 Node.js 22.12.0 或更高版本。

```sh
pnpm install
pnpm build
pnpm test
pnpm exec biome check .
```

### 发布正式版

维护者提交版本更新后，推送与包版本一致的新标签（格式为 `v主版本.次版本.补丁版本`）。普通分支推送不会触发发布。

1. 同步更新 `apps/ztcli/package.json` 的版本、`packages/cli-shared/src/index.ts` 的 CLI 版本、Skill 清单和 `SKILL.md` 的 `skill_version`，以及本页版本徽章（构建入口版本自动从 `apps/ztcli/package.json` 注入，并由 `sync-skill.mjs` 统一核验）。
2. [发布工作流](.github/workflows/publish.yml) 核对版本，运行检查和测试，在工作区外试装打好的包。
3. GitHub Actions 在 `npm` 环境通过 OIDC 将同一安装包发布为 `latest`，随后创建对应的 [GitHub Release](https://github.com/mrhegit/zentao-legacy-cli/releases)。

若 npm 已发布成功，只有创建 Release 失败，在 Actions 中选择 **Re-run failed jobs**。已发布的版本不能覆盖，修正包内容需发布新版本。

更多说明：

- 安全边界与凭据管理：[SECURITY.md](SECURITY.md)
- 系统架构与协议细节：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- Agent Skill 入口：[skills/zentao-legacy-cli/SKILL.md](skills/zentao-legacy-cli/SKILL.md)
