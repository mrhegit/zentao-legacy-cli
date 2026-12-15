# 受限写入与草稿边界

> **职责划分**：
> - **`ztcli-write`** 仅支持 5 个低风险受限写命令：`comment`、`task start`、`effort add`、`task finish`、`bug resolve`。
> - **`ztcli-read draft`** 用于复杂新建、需求变更、需求评审或遇到企业版自定义必填字段的场景，生成本地 Markdown 草稿与禅道网页链接交由用户在浏览器中核对提交。
> - 不要编造白名单之外的写命令，也不要通过脚本、HTTP 请求或浏览器自动化绕过 `ztcli-write` 策略与审批流程。

## 1. 写入前预览、确认与提交闭环

`ztcli-write` 默认运行在预览模式（也可显式传 `--dry-run`，与 `--apply` 互斥），全局支持 `-o json`（默认）或 `-o text`。每条写入必须完整执行以下四步：

1. **写入前预览（退出码 `9`）**：不加 `--apply` 执行命令。CLI 会依次校验策略开关（`write_scope.enabled` 与动作白名单）、出站敏感信息防泄露（DLP）、实体归属与指派范围、实时表单探测（校验是否含未知自定义必填字段）以及状态前置条件，并生成有效期默认 300 秒的一次性计划存根与 `plan_digest`（`sha256:<64位小写十六进制>`）。
2. **展示预览并等待用户确认**：向用户展示目标单号、标题、提交端点、`payload`、`side_effect_warnings` 与计划有效期。未经用户明确同意，严禁提交。
3. **带摘要提交（退出码 `0`）**：用户确认后，执行预览给出的 `apply_command`（附加 `--apply --if-match <plan_digest>`），等待 AI 客户端人工审批弹窗放行。提交前 CLI 会重新拉取目标实体并重算 `plan_digest`，核验计划未过期、未消费且实体状态未变动，随后在互斥锁内将计划标记为已消费并发送单次 `POST` 请求。
4. **核对写后回读**：提交成功后检查 `data.readback_verified`、`pre_state`、`post_state` 与 `audit_event_id`，向用户汇报变更结果。

## 2. 全部 5 个受限写命令语法

以下单号、工时与版本均为占位示例；除 `effort add` 外，其余 4 个命令省略单号时支持按当前 Git 分支规则推断。

### 2.1 追加备注（`comment`）

```sh
# 预览（退出码 9）
ztcli-write comment task 1001 --file ./comment.txt -o json
# 或使用命名参数与 bug 实体
ztcli-write comment --entity bug --id 2001 --text "已完成本地复现并补充日志分析" -o json

# 经用户确认后提交
ztcli-write comment task 1001 --file ./comment.txt --apply --if-match sha256:<64位十六进制> -o json
```

- 必填：实体类型（`task` 或 `bug`，支持位置参数或 `--entity`）、单号（支持位置参数或 `--id`）、正文（`--text` / `--file` / `--stdin` 三选一必填）。

### 2.2 开始任务（`task start`）

```sh
# 预览（退出码 9）；前置条件：任务状态必须为 wait
ztcli-write task start 1001 --left 4 --consumed 0 --text "开始联调接口" -o json

# 经用户确认后提交
ztcli-write task start 1001 --consumed 0 --left 4 --text "开始联调接口" --apply --if-match sha256:<64位十六进制> -o json
```

- 必填：`--left <hours>`（非负数字）。
- 可选：`--consumed <hours>`（非负数字，不传时沿用任务当前已消耗工时）、`--text` / `--file` / `--stdin` 备注。
- 副作用提示：`--left 0` 会产生警告，提交前需确认是否符合预期。

### 2.3 登记工时（`effort add`）

```sh
# 预览（退出码 9）；必须且仅能指定 --task 或 --bug 其一
ztcli-write effort add --task 1001 --hours 2 --left 3 --date 2026-12-15 --file ./work.txt -o json
ztcli-write effort add --bug 2001 --hours 1.5 --work "定位并修复空指针异常" -o json

# 经用户确认后提交
ztcli-write effort add --task 1001 --hours 2 --left 3 --date 2026-12-15 --file ./work.txt --apply --if-match sha256:<64位十六进制> -o json
```

- 必填：`--task <id>` 或 `--bug <id>`（二选一互斥）、`--hours <hours>`（必须大于 `0`）、工作内容（`--work` / `--file` / `--stdin` 三选一必填）；`--task` 模式下 `--left <hours>` 必填（非负数字），`--bug` 模式下 `--left` 可选（未传且表单不含 `left` 控件时不提交 `left[]`）。
- 可选：`--date <YYYY-MM-DD>`（默认使用本机当天日期）。
- 副作用提示：仅在 `--task` 且 `--left 0` 时可能触发禅道自动将任务流转为已完成状态，必须在确认阶段提醒用户。

### 2.4 完成任务（`task finish`）

```sh
# 预览（退出码 9）；前置条件：任务状态不可为 done / closed / cancel
ztcli-write task finish 1001 --current-consumed 2.5 --assigned-to leader --file ./finish-note.txt -o json

# 经用户确认后提交
ztcli-write task finish 1001 --current-consumed 2.5 --assigned-to leader --file ./finish-note.txt --apply --if-match sha256:<64位十六进制> -o json
```

- 必填：`--current-consumed <hours>`（本次消耗工时，非负数字；CLI 会自动累加任务原有已消耗工时生成 `consumed`）。
- 可选：`--assigned-to <account>`（不传时依次回退表单默认指派人、任务创建人或当前登录账号）、`--text` / `--file` / `--stdin` 备注。
- 副作用提示：完成任务会将剩余工时归零并流转状态为 `done`。

### 2.5 解决缺陷（`bug resolve`）

```sh
# 预览（退出码 9）；前置条件：缺陷状态必须为 active
ztcli-write bug resolve 2001 --resolution fixed --resolved-build trunk --assigned-to qa1 --file ./resolve-note.txt -o json

# 重复缺陷必须指定 --duplicate-bug（非 fixed 且表单未要求时可省略 --resolved-build）
ztcli-write bug resolve 2001 --resolution duplicate --duplicate-bug 1998 -o json

# 经用户确认后提交
ztcli-write bug resolve 2001 --resolution fixed --resolved-build trunk --assigned-to qa1 --file ./resolve-note.txt --apply --if-match sha256:<64位十六进制> -o json
```

- 必填：`--resolution <enum>`（需命中目标表单允许的解决方案选项，如 `fixed`、`duplicate`）。
- 条件必填：`--resolution fixed`（或目标表单标为必填）时必须传 `--resolved-build <value>`（需命中目标表单允许的版本选项，如 `trunk` 或版本编号）；`--resolution duplicate` 时必须传 `--duplicate-bug <id>`。
- 可选：`--assigned-to <account>`（不传时依次回退表单默认指派人或缺陷创建人）、`--text` / `--file` / `--stdin` 备注。

## 3. UTF-8 自由文本输入（`--file` 与 `--stdin`）

为防止跨平台终端（尤其是 Windows PowerShell / CMD）的编码转换、引号转义、`$变量` 展开或换行丢失破坏正文，并确保预览与提交阶段的 `plan_digest` 字节级一致，建议对含中文多行文本或特殊符号的内容优先使用 `--file`（UTF-8）或 `--stdin`：

```sh
# 推荐：写入 UTF-8 临时文件，预览与提交复用同一文件（自动剥离 UTF-8 BOM）
ztcli-write comment task 1001 --file /tmp/zt-comment.txt -o json
ztcli-write comment task 1001 --file /tmp/zt-comment.txt --apply --if-match sha256:<64位十六进制> -o json

# 管道传入标准输入（UTF-8，上限 1 MiB，不支持在交互终端直接挂起等待）
printf '已完成回归验证：\n1. 空参数边界已校验\n2. 日志字段已补全\n' | ztcli-write comment task 1001 --stdin -o json
```

- `--text`/`--work`、`--file` 与 `--stdin` 严格三选一互斥，同时传入会返回退出码 `2`（`INVALID_ARGUMENT`）。
- 预览返回多行或含特殊字符的正文时，`apply_command` 会提示改用 `--file <utf8-path>`；若预览时使用 `--file`，提交时不得修改该文件内容，否则重算出的 `plan_digest` 不一致将触发 `IF_MATCH_MISMATCH`（退出码 `6`）。

## 4. 关键写入退出码与异常拦截

| 退出码 | 错误码                          | 含义与处理要求                                                                                            |
| -----: | ------------------------------- | --------------------------------------------------------------------------------------------------------- |
|    `2` | `IF_MATCH_REQUIRED`             | 使用 `--apply` 但未传 `--if-match <plan_digest>` → 必须先运行预览获取摘要。                               |
|    `2` | `UNKNOWN_REQUIRED_CUSTOM_FIELD` | 目标表单存在企业版自定义必填字段 → 停止写入，改用 `ztcli-read draft` 生成草稿在网页补全。                 |
|    `4` | `POLICY_DENIED`                 | `write_scope.enabled` 为 `false`、动作未在白名单、实体未命中允许的产品/项目或非指派给本人 → 停止并说明。  |
|    `4` | `DLP_BLOCKED`                   | 出站正文命中密钥/连接串/私钥/高熵凭据、总字节或代码块超限、自定义规则拦截 → 请用户脱敏或精简后再预览。    |
|    `6` | `STATE_CONFLICT`                | 目标实体状态不满足前置条件（例如开始非 `wait` 任务、解决非 `active` 缺陷）→ 只读核对最新状态。            |
|    `6` | `IF_MATCH_MISMATCH`             | 目标状态已变更、参数与预览不一致、计划存根缺失或已消费 → 重新只读核对并重新预览确认。                     |
|    `6` | `PLAN_EXPIRED`                  | 超过 `plan_ttl_seconds`（默认 300 秒）→ 重新执行预览并再次取得用户确认。                                  |
|    `7` | `RATE_LIMITED`                  | 命中最小写入间隔、10 分钟上限或 24 小时上限 → 暂停写入，待窗口恢复后再试。                                |
|    `8` | `WRITE_RESULT_UNKNOWN`          | 非幂等 POST 超时/断连或写后回读失败（`retryable: false, requires_human: true`）→ **严禁重试**，人工核对。 |
|    `9` | （无错误，`ok: true`）          | 写入前预览完成，尚未发送写 POST，等待用户确认后执行 `--apply --if-match`。                                |

## 5. 复杂表单草稿（`draft`）与字段探测（`probe`）

涉及新建缺陷/任务/需求、需求变更、需求评审或遭遇企业版自定义必填字段时，使用只读工具生成草稿与网页链接：

```sh
ztcli-read draft bug --product 1001 --title "示例缺陷" -o md
ztcli-read draft task --project 1001 --story 1002 --title "示例任务" -o md
ztcli-read draft story --product 1001 --title "示例需求" -o md
ztcli-read draft story --id 1001 --title "示例变更" -o md
ztcli-read draft story --id 1001 --review -o md
```

- 保存草稿文件（`--out`）需征得用户授权，要求扩展名为 `.md`、不覆盖已有文件、路径位于当前工作区或系统临时目录内；位于 Git 工作树内时强制执行 `git check-ignore -q` 校验（未忽略报 `GITIGNORE_MISSING`，退出码 `4`）。
- 打开浏览器（`--open`）仅允许在交互式终端且获用户明确授权时使用；非 TTY 环境返回 `POLICY_DENIED`（退出码 `4`）。
- 需要提前查看某表单字段、下拉选项（如 `resolution`、`resolvedBuild`）或企业版必填项时，运行只读表单探测：

```sh
ztcli-read probe task start 1001 -o json
ztcli-read probe effort createForObject 1001 --entity task -o json
ztcli-read probe effort createForObject 2001 --entity bug -o json
ztcli-read probe task finish 1001 -o json
ztcli-read probe bug resolve 2001 -o json
```

- `probe` 仅发送只读 `GET` 请求，自动隐藏敏感令牌与密码字段默认值（置为 `null`）；如发现 `unknown_required` 非空，列出全部未知必填项并转由用户通过网页表单完成提交。
