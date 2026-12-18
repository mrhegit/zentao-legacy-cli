# 查询与证据核对

## 1. 选择查询范围和字段

先确定查询范围。个人工作用 `my`，项目任务用 `task list`，产品缺陷和研发需求用 `bug list`、`story list`。个人列表的 `--project`、`--product` 只筛选本人角色下的记录。项目和产品列表包含当前账号有权查看的各状态单据。

只允许使用现有会话执行当次查询时，加 `--no-refresh --no-keep-alive`。前者禁止自动重新登录，后者跳过本次自动启动保活和延长空闲时限。已有保活进程仍会运行。

```sh
ztcli product list --keyword 交易 --all
ztcli project list --status doing --all
ztcli user list --project 11 --keyword 张
ztcli build list --project 11
ztcli build list --product 8
ztcli build view 12
ztcli case list --product 8 --keyword 登录 --all
ztcli case view 41
ztcli module list --product 8

ztcli task list --project 11 --status doing --assigned-to demo --all --fields "id,title"
ztcli bug list --product 8 --keyword 登录 --date-field edited --since 2026-12-01 --until 2026-12-15 --all
ztcli story list --product 8 --all --max-items 1000 --fields "id,title,status"
```

- 缺少必需的项目或产品编号时，CLI 从 Git 仓库根目录的 `.ztcli.json` 读取 `default_project` 或 `default_product`。显式参数优先。用 `meta.container` 核对实际编号和来源，`cli` 表示命令行，`repo` 表示仓库配置。
- 项目成员按账号或姓名匹配关键词，仅返回 `account` 和 `realname`。有重名时先确认账号。项目版本包含 `product_id`。产品模块列出研发需求的模块路径，创建缺陷时请用 `probe bug create` 确认缺陷模块。
- 产品和项目目录可按名称关键词和状态筛选。任务、缺陷、需求、测试用例和 `my` 按标题关键词与状态筛选。关键词忽略大小写。除测试用例外，以上单据还可用 `--assigned-to` 指定账号。
- 单据和测试用例默认按创建日期筛选，等同于 `--date-field opened`。用 `--date-field edited` 查询最后编辑日。日期使用 `YYYY-MM-DD`，起止日均包含在内，没有对应日期的记录不会命中。编号顺序不代表日期顺序。
- 单页默认 20 条，每页最多 100 条。筛选只作用于已读页面，即使返回空列表，也要检查 `has_more`。
- 单据列表、`my`、测试用例、产品、项目及个人工时支持 `--all`。从首页开始，每页默认 100 条，按编号去重。`--all` 与 `--page` 互斥。`--max-items` 只能与 `--all` 同用，默认处理前 500 条原始记录，匹配到的数量可能更少。
- `meta.pagination.total` 为服务端筛选前总数，未知时为 `null`。`fetched` 是去重和客户端筛选前处理的条数，`returned` 是实际匹配条数，`has_more` 表示还有记录可读。汇总时先检查 `complete`。若为 `false`，请说明范围，按 `meta.warnings` 或 `meta.next_command` 继续查询。服务端可能限制每页条数。自动翻页遇页码回退时只保留已读页面，`complete` 为 `false`。手动请求超出范围的页码会报错。

### 测试用例、版本与工时

- `case list --product 8` 查询产品测试用例。查看 `case view 41` 的 `precondition`、`steps[].description` 和 `steps[].expect`，通过 `parent_id` 核对上下级步骤。
- `build list` 选择 `--project` 或 `--product` 之一，不传时依次查仓库的 `default_project` 和 `default_product`。`build view 12` 展示版本页面可见的需求和缺陷，若 `story_total`、`bug_total` 大于返回条数，请在网页核对其他页。`case view` 和 `build view` 每次只读一个编号，含图时返回 `images` 清单。
- `effort list --all --since 2026-12-01 --until 2026-12-07` 汇总个人日志，日期依据为工时日期。查询单张单据时改用 `effort list --task 1001` 或 `effort list --bug 2001`，可指定日期范围，不传分页参数。选择字段时可用 `--fields "date,consumed,work,images"`，`images` 对应每条工时的图片清单，个人工时可加 `object_type,object_id,object_title`。接口差异见[工时说明](effort-git.md)。

### 个人列表与详情

`ztcli` 支持 5 种输出格式（`-o, --output`）：`json`、`md`、`table`、`text` 与 `raw-json`。查询列表时建议配合 `--role`、`--status`、`--project`/`--product` 与 `--fields` 缩小返回数据量（以下单号均为示例）：

```sh
# 按角色查询我的任务（role: assignedTo | openedBy | finishedBy，默认 assignedTo）
ztcli my tasks --role assignedTo --status doing --page 1 --limit 20 --fields "id,title,status" -o json
ztcli my tasks --role finishedBy --project 11 --page 1 --limit 20 -o json

# 按角色查询我的需求（role: assignedTo | openedBy，默认 assignedTo；支持 --product，不支持 --project）
ztcli my stories --role openedBy --product 8 --page 1 --limit 20 --fields "id,title,status" -o json

# 按角色查询我的缺陷（role: assignedTo | openedBy | resolvedBy，默认 assignedTo）
ztcli my bugs --role resolvedBy --product 8 --project 11 --page 1 --limit 20 -o json

# 按禅道详情链接直查（支持标准路径与 ?m=...&f=view&... 参数，自动校验同站与子路径）
ztcli view "https://zentao.example.internal/task-view-1001.html" --full -o md
ztcli task view "https://zentao.example.internal/task-view-1001.html" 1002 --brief

# 只读取需要的详情字段
ztcli task view 1001 1002 --brief
ztcli bug view 2001 --fields "id,title,steps"
ztcli story view 3001 --fields "spec,verify"
ztcli story view 3001 --brief --related
ztcli story view 3001 3002 --fields "id,title,related"

# 分页查看历史记录（支持省略单号按当前 Git 分支推断）
ztcli task history 1001 --offset 0 --limit 20 -o json
ztcli story history 3001 --offset 0 --limit 20 -o json
ztcli bug history 2001 --offset 0 --limit 20 -o json
```

- 详情的 `--brief` 返回编号、标题、状态、优先级、指派人等主要字段，省略正文和历史。它与 `--fields` 互斥。仅任务、缺陷详情支持 `--full`，与 `--brief` 互斥。`--fields` 接受逗号分隔的顶层字段名。任务和缺陷选择 `story` 或 `story_version_drift` 时会读取关联需求。同时使用 `--full` 和 `--fields` 时，以所选字段为准。只选 `id,title` 不会发起关联需求查询。
- 指定详情字段并下载图片时，使用 `--fields "id,images" --images`。历史图片的范围受 `--history-limit` 限制。 `--images` 与 `--brief` 互斥，和 `--fields` 合用时必须选中 `images`。
- `task|story|bug` 的 `view` 与 `history` 均支持省略单号按当前 Git 分支与 `.ztcli.json` 规则推断；详情默认返回最近 5 条历史记录，传入 `--history-limit 0` 可跳过历史。
- 关联需求的任务或缺陷可通过 `ztcli task view <id> --full --images -o md` 或 `ztcli bug view <id> --full --images -o md` 联查需求正文；若 `story_version_drift` 为 `true`（或 `meta.warnings` 含 `STORY_VERSION_DRIFT`），先提示用户核对需求历史变更。`false` 表示两个版本一致，未核对或版本号缺失时为 `null`。多编号结果请逐项查看 `items[].data.story_version_drift` 与 `items[].warnings`。
- `--related` 仅展开一层关联摘要，可与 `--brief` 同用。传入 `--fields` 时显式选择 `related` 即可。关联任务、需求、缺陷和用例分别在 `tasks`、`stories`、`bugs`、`cases` 中，个别条目可能只有编号。不要根据空标题猜测内容。
- `task view`、`bug view`、`story view` 均支持传入单号或同实体禅道详情链接（允许单条与批量混合，实体不匹配时返回 `INVALID_ARGUMENT`；跨站或子路径不匹配时返回 `POLICY_DENIED`）；每次最多接受 100 个不同编号，使用空格分隔，按输入顺序逐条查询。顶层快捷命令 `ztcli view <url>` 自动识别任务、缺陷或需求并复用详情查询与全部展示选项（`--brief`、`--full`、`--related`、`--fields`、`--images`、`--image-dir`、`--history-limit`、`--max-stdout-bytes`；传入需求链接时自动忽略 `--full`）。单个编号仍直接返回详情。多个编号的 JSON 使用 `data.items`、`data.errors`、`data.summary`，成功项保留 `id`、`data`、`warnings`，有历史分页时另带 `pagination` 和 `next_command`。遇到认证或参数错误，查看 `skipped_ids` 确认未执行的编号。若部分失败，退出码非零，仍可读取成功项。

### 常用 `--fields` 字段速查

在 PowerShell 中，逗号分隔的 `--fields` 参数请使用双引号包裹（如 `--fields "id,title,status"`）。传入未识别字段时，CLI 会在错误信息及 `error.details.allowed_fields` 中返回当前命令支持的完整字段列表。

| 命令类型                                     | 常用字段                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 列表（`my` / `task\|bug\|story\|case list`） | `id`、`title`、`status`、`type`、`priority`、`severity`、`project`、`product`、`module`、`assigned_to`、`opened_by`、`opened_date`、`last_edited_date`、`deadline`、`estimate`、`consumed`、`left`、`story_id`、`parent_id`、`stage`、`plan`、`resolution`                                                                                 |
| 详情（`task\|bug\|story view`）              | 除上述常用字段外，任务含 `description`、`children`、`story`、`story_version_drift`、`efforts`、`files`、`history`、`images`、`related`；缺陷含 `steps`、`story`、`story_version_drift`、`efforts`、`files`、`history`、`images`、`related`；需求含 `spec`、`verify`、`files`、`history`、`images`、`related`（`-o raw-json` 另支持 `raw`） |
| 工时列表（`effort list`）                    | `id`、`date`、`account`、`consumed`、`left`、`work`、`images`；个人工时（未指定 `--task`/`--bug`）另含 `object_type`、`object_id`、`object_title`                                                                                                                                                                                          |

## 2. 表单探测与枚举选项查询（`probe`）

在准备新建、指派、解决或拆分子任务前，可使用只读 `probe` 获取真实表单字段、必填项与下拉枚举值：

```sh
# 仅输出下拉、单选与多选字段的可选值
ztcli probe bug create --product 8 --options-only -o json
ztcli probe task create --project 11 --module 5 --story 3001 --options-only -o json
ztcli probe task batchCreate --project 11 --parent 1001 --options-only -o json
ztcli probe task assignTo 1001 --project 11 --options-only -o json
ztcli probe bug resolve 2001 --options-only -o json

# 完整探测表单字段（含 unknown_required 提示）
ztcli probe effort createForObject 1001 --entity task -o json
```

- 支持参数：`--project <id>`、`--product <id>`、`--story <id>`、`--module <id>`、`--parent <id>`、`--branch <id>` 与 `--entity <task|bug>`（`--entity` 仅用于 `effort createForObject`）。
- 禅道企业版 4.1.3 的任务创建页控件可能随 `--module` 动态变化，且默认页可能不返回需求下拉项；创建指定模块或关联需求的任务前，建议带 `--module` / `--story` 调用 `probe task create --options-only` 确认合法枚举值。
- `probe` 仅发送只读 HTTP `GET` 请求，自动过滤密码及敏感隐藏字段。

## 3. 结构化草稿生成（`draft`）与 `.ztcli.json`

仓库根目录可选的 `.ztcli.json`（最大 64 KiB）支持以下配置项：`base_url`、`default_project`、`default_product`、`default_module`、`default_build`、`default_task_type`、`default_output` 与 `branch_patterns`。

- 输出格式回退优先级为：CLI `-o/--output` > `.ztcli.json` 的 `default_output` > `~/.config/ztcli/config.json` 的 `default_output` > `json`；写命令支持 `json` 与 `text`，在未显式传 `-o` 且默认值为非 `json`/`text` 时自动回退为 `json`。
- `.ztcli.json` 中的 `base_url` 仅作团队约定参考，不会覆盖 `~/.config/ztcli/config.json` 中的用户主配置。

`ztcli draft` 支持 6 类模板：`bug`、`task`、`subtasks`、`story`、`effort`、`resolve`。其中 `bug`、`task`、`subtasks`、`story` 生成标准 YAML Frontmatter + Markdown，可直接作为 `ztcli ... --from-draft <file>` 的输入：

```sh
ztcli draft bug --product 8 --project 11 --task 1001 --title "示例缺陷" --out .zt-cache/bug.md
ztcli draft task --project 11 --story 3001 --type devel --estimate 4 --title "示例任务" --out .zt-cache/task.md
ztcli draft subtasks --project 11 --parent 1001 --story 3001 --out .zt-cache/subtasks.md
ztcli draft story --product 8 --title "示例需求" --out .zt-cache/story.md
ztcli draft story --id 3001 --review -o md
```

- 新建任务、缺陷或需求的草稿需填写标题。新建需求还需填写说明，拆分子任务前请填写每项的 `items[].title`。需求变更用 `ztcli draft story --id 3001`，省略标题时不修改原题。将需求描述写在正文中，验收标准写在 `## 验收标准` 下。评审草稿的 `result` 留空，导入时必须明确指定评审结论。
- `--out <file>` 用于将草稿写入本地文件（不覆盖已有文件，且禁止写入 `.git/`、`~/.config/ztcli`、`~/.ssh`、`~/.aws`、`~/.gnupg`）；`--open` 用于在交互终端中打开对应禅道网页供人工核对。

## 4. 超长输出转存与表格处理

- 输出默认预算为 16384 字节。支持 `--max-stdout-bytes` 的命令可将预算调至最高 1048576 字节。超过预算时，完整内容转存为 Markdown 或 JSON。
- `meta.spilled` 为 `true` 时，按 `meta.spill_path` 读取转存文件。详情可参考 `data.sections` 定位章节。列表摘要显示 `entity` 与 `count`，批量结果先核对 `summary`。
- 简单 HTML 表格会转换为 GFM 管道表；含 `rowspan`/`colspan` 或嵌套块级元素的复杂合并表格会保留清洗后的 `<table>`，需逐行对照表头解读。

## 5. 正文图片与流式附件下载

- **正文图片**：内联 Base64 图片自动提取保存至缓存目录；传入 `--images` 时按并发度 3 下载同源远程图片，不向第三方域名发送 `zentaosid` Cookie，单张图片失败仅输出 warning 而不中断正文返回。可使用 `--image-dir <dir>` 指定图片与溢出文件目录（禁止写入 `.git/` 或 `~/.config/ztcli`）。
- **流式附件下载**：先通过 `ztcli file list <task|story|bug> <id> -o json` 查看附件编号与名称，再执行 `ztcli file download <file_id> --out <dir>`：
  - 普通附件以流式方式下载，不限制文件类型和大小。文件权限为 `0600`，重名时自动追加序号。通过 `--images` 下载的正文远程图片单张上限为 20 MiB。
  - 若下载返回跨源重定向，CLI 会立即中止并返回 `SECURITY_CROSS_ORIGIN_REDIRECT`，不向第三方源站发送会话 Cookie。
- 下载一张单据的全部附件时使用 `ztcli file download --task 1001 --all --out ./downloads`。可将 `--task` 换成 `--bug` 或 `--story`，只选一种，不再传附件编号。按编号逐件保存，出现失败时停止，已写入文件保留。
