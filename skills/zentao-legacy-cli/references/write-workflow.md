# 写入命令与配置说明

`ztcli` 提供 29 项写操作。写命令默认直接提交。加 `--dry-run` 时会检查参数、读取表单、计算差异和校验本地文件，不提交业务表单或上传文件。预检与正式提交都受写入开关和产品、项目范围限制。

---

## 1. 通用选项与输入约定

### 1.1 全局选项

- `-o, --output <json|md|table|text|raw-json>`：按 CLI `-o/--output` > `.ztcli.json` `default_output` > `~/.config/ztcli/config.json` `default_output` > `json` 优先级确定输出格式；写命令支持 `json` 与 `text`，未显式传 `-o` 且配置默认值为其他格式时自动回退 `json`，人工核对变更差异时推荐使用 `-o text`。
- `--dry-run` 仅适用于业务写命令，输出 `dry_run: true`、`endpoint`、`payload`、`field_diffs`、`batch_summary`、`attachments` 与 `warnings`。其他命令收到该选项会在执行前返回 `INVALID_ARGUMENT`。

### 1.2 常用子命令选项

- `--mailto <accounts>`（适用于 `comment`、`task finish/assign/create/edit`、`bug confirm/assign/create/edit/resolve`、`story create`）：抄送站内成员账号（逗号分隔或重复传参），自动去重并清理控制字符。
- `--attach <path[:label]>`（适用于 `task finish/create/edit`、`bug create/edit/resolve/activate`、`file upload`、`story create/change`）：随单上传本地文件（可重复传参）。不设人为数量、体积或扩展名限制，具体限制由禅道服务端决定；仅在本地拦截明显高敏感凭据路径（详见第 4 节）。
- `--body-format <plain|md>`（适用于 `task create/edit`、`bug create/edit`）：正文输入格式，默认 `md`。`md` 模式将 Markdown 编译为转义后的受控 HTML 标签，放行 `http://`/`https://` 链接，拒绝 `javascript:`、`vbscript:` 与 `data:` 协议；`plain` 模式仅做 HTML 实体转义与 `<br />` 换行。`story create/change` 固定按 Markdown 编译。
- `--spec <path>` / `--spec-stdin` / `--from-draft <path>`：
  - `--spec` / `--spec-stdin` 适用于 `task create/split/edit`、`bug create/edit`、`story create/change/review`；
  - `--from-draft` 适用于 `task create/split`、`bug create`、`story create/change/review`（读取 `ztcli draft` 生成的 YAML Frontmatter Markdown 草稿；`effort add` 与 `bug resolve` 使用 `--file`）。
- **正文输入互斥**：行内参数（`--text`/`--work`/`--desc`/`--steps`/`--spec-text`）、文件参数（`--file`/`--desc-file`/`--steps-file`/`--spec-file`/`--verify-file`）与 `--stdin` 互斥；多行中文或含特殊符号的正文建议写入 UTF-8 文件传入。
- **位置参数别名**：单实体命令均支持 `--id <id>` 替代位置单号；`comment` 与 `file upload` 支持 `--entity <kind>`；`task split` 支持 `--parent <id>` 或 `--id <id>`；单实体写命令在省略单号时支持按当前 Git 分支与 `.ztcli.json` 规则推断。

- 拆分子任务前先填写每个 `items[].title`，按需补充预计工时、指派人和说明。
- 在开源版 12.5.3 中，同一批次内关联同一需求或均未关联需求的非事务任务需要使用不同名称。仅更换指派人或预计工时无法区分同名任务。
- 命令行、规格文件和草稿中明确给出的单号、父任务、项目和产品编号应一致。草稿的 `kind` 必须与操作匹配。日期须为有效的日历日期。
- 需求新建和变更规格中的 `need_not_review` 仅接受布尔值。确认免评审时可指定 `--no-review`。评审草稿不预选结果，请填写 `result` 或指定 `--result`。
- 任务描述、缺陷重现步骤、需求描述和验收标准按可编辑的表单原值合并。表单中缺失或禁用的正文不会作为空值提交。要求修改此类正文时预检失败。

### 1.3 多编号写入

仅 `task` 和 `bug` 的 `edit`、`assign`、`close` 支持多个位置编号。每次最多 100 个不同编号，用空格分隔，不与 `--id` 混用。批量编辑使用相同参数，不要在 `--spec` 或 `--spec-stdin` 内指定单据编号。

```sh
ztcli task edit 1001 1002 --pri 2 --dry-run -o json
ztcli bug assign 2001 2002 --assigned-to demo --dry-run -o json
ztcli task close 1003 1004 --dry-run -o json
```

单编号仍返回原有结果。多个编号按顺序独立执行，单据不存在或超出范围时继续。登录失效、缺少会话或参数错误时停止，`data.skipped_ids` 列出未执行的编号，不计入失败数。成功项在 `data.items`，含 `id`、`data`、`warnings`。失败项在 `data.errors`，含 `id` 和错误字段。`data.summary` 汇总 `requested`、`succeeded`、`failed`。任何一项失败都会返回 `ok: false` 和非零退出码，有结果未知的写入时优先退出 `8`。部分成功不会回滚。核对每项实际状态，不要重试整批。

多编号写入和预检的输出预算固定为 16 KiB。超出后先检查 `meta.spilled` 和 `meta.spill_path`。若实际写入已完成但转存失败，CLI 会告警并在标准输出保留结果。不要据此重新提交。

### 1.4 在正文中插入本地图片

在 UTF-8 Markdown 正文中使用 `![操作截图](images/step.png)`，并显式添加 `--upload-images`。普通附件继续用 `--attach`。

| 命令                                        | 正文文件选项   |
| ------------------------------------------- | -------------- |
| `task create`、`bug create`、`story create` | `--file`       |
| `task edit`                                 | `--desc-file`  |
| `bug edit`                                  | `--steps-file` |
| `story change`                              | `--spec-file`  |

```sh
ztcli bug edit 2001 --steps-file ./notes/repro.md --upload-images --dry-run -o json
```

- 使用 Markdown 正文，路径以正文文件所在目录为基准，子目录用 `/` 分隔。不要使用绝对路径、反斜杠、`..` 或指向目录外的符号链接。支持扩展名和文件头一致的 PNG、JPEG、GIF、WebP。
- 未启用上传时，图片以说明文字呈现。HTTP 或 HTTPS 图片不会被下载再上传。行内代码、代码块和转义的图片语法不会触发上传。需求的验收标准字段不支持本地图片上传。
- 预检通过 `inline_images` 列出待上传图片。实际执行时先上传图片再保存表单。如果出现 `orphan_images_possible`，先检查单据、操作历史和 `uploaded_images`。不要自动重试或删除既有图片。

---

## 2. 全量写命令速查（29 项）

### 2.1 评论与工时（3 项）

| 命令语法                                     | 核心参数与说明                                                                                                                                                                                                                                                                   |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ztcli comment <task\|bug\|story> [id]`      | 正文必填（`--text`/`--file`/`--stdin`）；支持 `--mailto`，不支持 `--attach`（任务/缺陷附件请使用 `file upload`）。需目标详情页存在静态评论表单，无可用表单时返回 `CAPABILITY_UNSUPPORTED`                                                                                        |
| `ztcli effort add [--task <id>\|--bug <id>]` | 企业版 4.1.3 日志工时；省略 `--task`/`--bug` 时按 Git 分支推断；禁止父任务；`--hours > 0`、`--work`/`--file`/`--stdin` 必填；`--task` 时 `--left >= 0` 必填，`--bug` 时 `--left` 可选；`--date` 默认当天。开源版无该模块时返回 `CAPABILITY_UNSUPPORTED` 提示改用 `task estimate` |
| `ztcli task estimate [id]`                   | 开源版 12.5.x 任务工时；前置状态 `wait`/`doing`/`pause`（禁止父任务）；`--hours > 0`、`--left >= 0`、`--date`、`--work`/`--file`/`--stdin`。企业版跳转工时入口时返回 `CAPABILITY_UNSUPPORTED` 提示改用 `effort add --task <id>`                                                  |

### 2.2 任务操作（11 项，另含 2.1 节中的 `task estimate`）

| 命令语法                       | 核心参数与说明                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ztcli task start [id]`        | 前置状态 `wait`（禁父任务与多人任务）；`--left >= 0` 必填；可选 `--consumed`、`--real-started`、`--text`/`--file`/`--stdin`                                                                                                                                                                                                                                                                                          |
| `ztcli task pause [id]`        | 前置状态 `doing`（禁父任务与多人任务）；可选 `--text`/`--file`/`--stdin`                                                                                                                                                                                                                                                                                                                                             |
| `ztcli task restart [id]`      | 前置状态 `pause`（禁父任务与多人任务）；可选 `--left`、`--consumed`、`--real-started`、`--text`/`--file`/`--stdin`                                                                                                                                                                                                                                                                                                   |
| `ztcli task finish [id]`       | 前置状态 `wait`/`doing`/`pause`（禁父任务与多人任务）；`--current-consumed >= 0` 必填；可选 `--assigned-to`、`--mailto`、`--attach`、`--text`/`--file`/`--stdin`                                                                                                                                                                                                                                                     |
| `ztcli task assign [id...]`    | 前置状态 `wait`/`doing`/`pause`（禁父任务与多人任务）；`--assigned-to` 必填；省略 `--left` 时自动回填当前剩余工时防清零；可选 `--mailto`、`--text`/`--file`/`--stdin`                                                                                                                                                                                                                                                |
| `ztcli task activate [id]`     | 前置状态 `done`/`closed`/`cancel`（禁父任务与多人任务）；说明必填（`--text`/`--file`/`--stdin`）；可选 `--assigned-to`、`--left`                                                                                                                                                                                                                                                                                     |
| `ztcli task close [id...]`     | 前置状态 `done`/`cancel`（禁父任务）；可选 `--text`/`--file`/`--stdin`                                                                                                                                                                                                                                                                                                                                               |
| `ztcli task cancel [id]`       | 前置状态 `wait`/`doing`/`pause`（禁父任务与多人任务）；取消原因必填（`--text`/`--file`/`--stdin`）                                                                                                                                                                                                                                                                                                                   |
| `ztcli task edit [id...]`      | 支持全部状态；增量编辑，按表单原值合并可编辑字段与富文本；支持 `--title`/`--name`、`--type`、`--pri`、`--estimate`、`--consumed`、`--left`、`--est-started`、`--real-started`、`--deadline`、`--module`、`--story`、`--assigned-to`、`--desc-append`/`--desc-replace`/`--desc-file`/`--desc-mode`（默认 `append`）、`--body-format`、`--mailto`、`--comment`、`--attach`、`--upload-images`、`--spec`/`--spec-stdin` |
| `ztcli task create`            | `--project`（可从 `.ztcli.json` 或 `--from-bug` 继承）、`--title`/`--name` 必填；校验 `deadline >= est_started`；可选 `--story`、`--module`、`--type`、`--assigned-to`、`--estimate`、`--pri`、`--est-started`、`--deadline`、`--from-bug`、`--desc`/`--file`/`--stdin`、`--body-format`、`--mailto`、`--attach`、`--upload-images`、`--spec`/`--spec-stdin`/`--from-draft`                                          |
| `ztcli task split [parent_id]` | 别名 `task batch-create`；通过 `--spec`/`--spec-stdin`/`--from-draft` 提供任务清单（JSON 数组/对象或 Markdown 表格/列表）；可选 `--parent`/`--id`、`--project`/`--story`/`--module`。指定父任务时前置状态须为 `wait`/`doing`/`pause`，禁止对已有子任务（`parent_id > 0`）或多人任务拆分                                                                                                                              |

### 2.3 缺陷操作（7 项）

| 命令语法                   | 核心参数与说明                                                                                                                                                                                                                                                                                                                                                                                                                              |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ztcli bug confirm [id]`   | 前置状态 `active` 且未确认；可选 `--assigned-to`、`--pri`、`--type`、`--deadline`、`--mailto`、`--text`/`--file`/`--stdin`                                                                                                                                                                                                                                                                                                                  |
| `ztcli bug resolve [id]`   | 前置状态 `active`；`--resolution` 必填，`fixed` 时须传 `--resolved-build`，`duplicate` 时须传 `--duplicate-bug`；可选 `--assigned-to`、`--mailto`、`--attach`、`--text`/`--file`/`--stdin`                                                                                                                                                                                                                                                  |
| `ztcli bug assign [id...]` | 前置状态 `active`/`resolved`；`--assigned-to` 必填；可选 `--mailto`、`--text`/`--file`/`--stdin`                                                                                                                                                                                                                                                                                                                                            |
| `ztcli bug activate [id]`  | 前置状态 `resolved`/`closed`；重开说明必填（`--text`/`--file`/`--stdin`）；可选 `--assigned-to`、`--opened-build`、`--attach`                                                                                                                                                                                                                                                                                                               |
| `ztcli bug close [id...]`  | 前置状态 `resolved`；可选 `--text`/`--file`/`--stdin`                                                                                                                                                                                                                                                                                                                                                                                       |
| `ztcli bug edit [id...]`   | 支持全部状态；增量编辑基线合并；支持 `--title`、`--severity`、`--pri`、`--type`、`--module`、`--project`、`--story`、`--task`、`--opened-build`、`--assigned-to`、`--deadline`、`--os`、`--browser`、`--keywords`、`--steps-append`/`--steps-replace`/`--steps-file`/`--steps-mode`（默认 `append`）、`--body-format`、`--mailto`、`--comment`、`--attach`、`--upload-images`、`--spec`/`--spec-stdin`                                      |
| `ztcli bug create`         | `--product`（可从 `.ztcli.json` 或 `--from-task` 继承）、`--title` 必填；`--opened-build` 缺失时回退仓库配置或表单默认项；可选 `--project`、`--branch`、`--module`、`--severity`、`--pri`、`--type`、`--assigned-to`、`--story`、`--task`、`--from-task`、`--os`、`--browser`、`--deadline`、`--keywords`、`--steps`/`--file`/`--stdin`、`--body-format`、`--mailto`、`--attach`、`--upload-images`、`--spec`/`--spec-stdin`/`--from-draft` |

### 2.4 需求与附件操作（8 项）

| 命令语法                             | 核心参数与说明                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ztcli story create`                 | 需提供产品、标题和需求说明。产品可取仓库默认值，标题和说明可来自规格或草稿。命令行使用 `--product`、`--title`、`--spec-text`/`--file`/`--stdin`；支持 `--no-review`（提交 `needNotReview=1`）；可选 `--branch`、`--module`、`--plan`、`--source`、`--source-note`、`--verify`、`--assigned-to`、`--pri`、`--estimate`、`--keywords`、`--mailto`、`--attach`、`--upload-images`、`--spec`/`--spec-stdin`/`--from-draft` |
| `ztcli story change [id]`            | 前置状态 `active`/`changed`；至少提供 `--title`、`spec`、`verify` 或 `--attach` 之一；支持 `--no-review`、`--spec-append`/`--spec-replace`/`--spec-file`/`--spec-mode`、`--verify-append`/`--verify-replace`/`--verify-file`/`--verify-mode`、`--assigned-to`、`--comment`、`--attach`、`--upload-images`、`--spec`/`--spec-stdin`/`--from-draft`                                                                      |
| `ztcli story review [id]`            | 前置状态 `draft`/`changed`；需明确给出评审结论，使用 `--result <pass\|revert\|clarify\|reject>` 或填写规格或草稿中的 `result`；`reject` 时 `--closed-reason` 必填（`duplicate` 需 `--duplicate-story`）；`clarify` 时备注必填；`draft` 状态禁 `revert`；可选 `--assigned-to`、`--reviewed-by`、`--reviewed-date`、`--text`/`--file`/`--stdin`、`--spec`/`--spec-stdin`/`--from-draft`                                  |
| `ztcli story close [id]`             | 前置状态 `draft`/`active`/`changed`；`--closed-reason` 必填（`duplicate` 时 `--duplicate-story` 必填）；可选 `--text`/`--file`/`--stdin`                                                                                                                                                                                                                                                                               |
| `ztcli story edit [id]`              | 编辑需求属性。至少指定 `--module`、`--plan`、`--source`、`--source-note`、`--pri`、`--estimate`、`--keywords` 之一，可附 `--comment`。指定 `--plan` 会用一个计划编号替换原计划。标题、描述或验收标准请用 `story change`                                                                                                                                                                                                |
| `ztcli story assign [id]`            | 前置状态 `draft`、`active`、`changed`。必填 `--assigned-to`，可用 `--text`、`--file` 或 `--stdin` 附备注                                                                                                                                                                                                                                                                                                               |
| `ztcli story activate [id]`          | 仅用于已关闭的需求。可用 `--assigned-to` 或表单默认指派人，`--status` 默认 `active`，可用 `--text`、`--file` 或 `--stdin` 附备注                                                                                                                                                                                                                                                                                       |
| `ztcli file upload <task\|bug> [id]` | `--attach <path[:label]>` 必填（可重复）；可选 `--text`/`--file`/`--stdin`。通过实体编辑表单基线合并与 `multipart/form-data` 向已有任务或缺陷挂载附件；需求附件请通过 `story create/change --attach` 上传                                                                                                                                                                                                              |

---

## 3. 配置项管理（`~/.config/ztcli/config.json`）

可通过 `ztcli config show` 查看，通过 `ztcli config set <key> <value>` 修改（普通文件 `0600` 权限，无需特殊系统锁权命令）：

```sh
ztcli config set base_url http://192.168.1.10/zentao
ztcli config set default_output json
ztcli config set allow_write true
ztcli config set allowed_products 8,9      # 用 all 或 [] 取消该项限制
ztcli config set allowed_projects 11       # 用 all 或 [] 取消该项限制
ztcli config set allow_insecure_tls false  # 内网自签名证书时设为 true
```

| 配置项               | 默认值   | 说明                                                                             |
| -------------------- | -------- | -------------------------------------------------------------------------------- |
| `base_url`           | 必填     | 禅道访问地址，支持 `http://`/`https://`、内网 IP、回环地址与可选子路径           |
| `default_account`    | 自动记录 | 默认登录账号                                                                     |
| `default_output`     | `"json"` | 默认输出格式：`json`、`md`、`table`、`text`、`raw-json`                          |
| `allow_write`        | `true`   | 写入总开关；设为 `false` 时阻断提交与预检并返回 `POLICY_DENIED`                  |
| `allow_auto_relogin` | `true`   | 允许用系统密钥环保存的密码自动重新登录。单次禁用请传 `--no-refresh`              |
| `keep_alive`         | `true`   | 按需启动后台保活。单次跳过自动启动与续期请传 `--no-keep-alive`                   |
| `keep_alive_ttl`     | `"2h"`   | 后台保活的空闲时长，正整数加 `m` 或 `h`，范围 15 分钟～8 小时                    |
| `allowed_products`   | `[]`     | 允许写入的产品 ID 白名单；空数组表示不限制                                       |
| `allowed_projects`   | `[]`     | 允许写入的项目 ID 白名单；空数组表示不限制                                       |
| `allow_insecure_tls` | `false`  | 设为 `true` 时允许自签名证书或跳过 TLS 证书校验                                  |
| `session_store`      | 自动维护 | 会话存储方式：`keyring`（系统密钥环）或 `file`（`~/.config/ztcli/session.json`） |

---

## 4. 编辑基线合并、本地文件校验与写异常边界

- 单条创建成功用 `created_id`，批量按输入顺序使用 `created_ids`。创建需能读取本人创建列表。独立上传的 `entity_id` 指向原单据，实际文件编号用 `file list` 查询。
- 服务端提示同名并指向已有单据时返回 `STATE_CONFLICT`。开源版 12.5.3 拒绝同一批次内的重复名称时返回 `VALIDATION_ERROR`。提交后遇到未识别的跳转、普通表单、5xx、空响应、解析失败、回查失败或新增编号不完整或冲突，均按 `WRITE_RESULT_UNKNOWN` 处理。先核查实际记录，禁止自动重发整批。

- **增量编辑与受保护字段**：`task edit` 与 `bug edit` 会先探测当前表单基线，仅覆盖显式修改的字段，保留未修改的可编辑字段及其原有富文本。系统流程字段（如任务的 `project`/`execution`/`status`/`parent`/`mode`，缺陷的 `product`/`branch`/`status`/`confirmed`/`resolution`）禁止在编辑接口修改，请使用对应的状态流转命令。
- **排期先后校验**：`task create`、`task split` 与 `task edit` 要求 `deadline >= est_started`。允许同日。编辑任务时可用空字符串清空预计开始日期、实际开始日期或截止日期，编辑缺陷时可用空字符串清空截止日期。省略字段则保留原值。
- **未知企业版必填字段**：若表单探测发现不在内置白名单内的必填自定义字段，写引擎会在 `warnings` 中提示并继续处理；如服务端仍因缺少该字段拒绝，可改用 `ztcli draft` 在网页端补全提交。
- **本地敏感路径校验**：通过 `--file`、`--spec`、`--from-draft` 或 `--attach` 读取本地文件时，会解析真实路径并拒绝 `~/.ssh`、`~/.aws`、`~/.gnupg`、`~/.config/ztcli` 目录以及 `.env`、`.env.*`、`*.pem`、`*.key`、`id_rsa`、`id_ed25519`、`id_ecdsa`、`id_dsa` 等高敏感凭据文件。普通文档和常见业务附件格式均正常放行。
- **非幂等写超时不重试**：写 `POST` 超时（普通表单 15 秒，携带附件的 `multipart/form-data` 上传 120 秒）或网络中断时返回 `WRITE_RESULT_UNKNOWN`（退出码 `8`，`retryable: false`），严禁自动重试，应先通过 `ztcli` 只读查询确认服务端实际状态。
