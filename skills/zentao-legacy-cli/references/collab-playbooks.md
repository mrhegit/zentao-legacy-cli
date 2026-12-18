# 研发协同操作手册

本文档提供研发人员与 AI 协同使用 `ztcli` 的 5 条常见操作流程。需要确认变更内容时，可先对任意写命令添加 `--dry-run -o text` 查看预检结果，确认无误后再去掉 `--dry-run` 提交。

> **Windows PowerShell 提示**：下文多行命令使用 Unix/macOS `\` 续行；在 PowerShell 中请改用反引号 `` ` `` 或合并为单行，含逗号的参数（如 `--fields "id,title"`）需使用双引号包裹，多行中文正文优先通过 UTF-8 文件（`--file` / `--desc-file` / `--steps-file` / `--from-draft` / `--spec`）传入。

---

## 流程 1：需求拆解与批量建子任务

1. **查看需求与父任务上下文**

   ```sh
   ztcli story view 3001 --related --images -o md
   ztcli task view 1001 --full --history-limit 0 -o json
   ```

   - 检查是否存在 `STORY_VERSION_DRIFT`；若需挂载到父任务，确认父任务状态为 `wait`/`doing`/`pause` 且不是子任务（`parent_id > 0`）或多人任务（`mode === "multi"`）。
   - 对照 `related.tasks` 和 `related.bugs`，避免重复拆分。若 `related.cases` 有测试用例，按实际编号用 `ztcli case view 41` 检查预期结果。
2. **探测表单可选枚举值**

   ```sh
   ztcli probe task batchCreate --project 11 --story 3001 --parent 1001 --options-only -o json
   ```

   - 获取合法的任务类型（`type`）、模块（`module`）和指派成员账号。
3. **生成并完善子任务草稿**

   ```sh
   ztcli draft subtasks --project 11 --parent 1001 --story 3001 --out .zt-cache/subtasks-1001.md
   ```

   - 在 YAML Frontmatter 的 `items` 中填写各子任务标题、类型、预计工时、指派人与说明。
4. **预检并提交**

   ```sh
   ztcli task split 1001 --from-draft .zt-cache/subtasks-1001.md --dry-run -o text
   ztcli task split 1001 --from-draft .zt-cache/subtasks-1001.md -o json
   ```

   - 核对返回的 `created_ids`，必要时运行 `ztcli task view 1001 --history-limit 0 -o json` 确认子任务列表。

---

## 流程 2：测试或代码审查发现问题后提 Bug

1. **核对关联任务与新建表单选项**

   ```sh
   ztcli task view 1001 --history-limit 0 -o json
   ztcli probe bug create --product 8 --options-only -o json
   ```

2. **生成 Bug 草稿（或直接命令行传参）**

   ```sh
   ztcli draft bug --product 8 --project 11 --task 1001 \
     --title "空参数提交返回 500 异常" --out .zt-cache/bug-draft.md
   ```

3. **预检并提交（支持随单上传截图或日志附件）**

   ```sh
   ztcli bug create --from-draft .zt-cache/bug-draft.md \
     --from-task 1001 --attach ./error.png:报错截图 --dry-run -o text
   ztcli bug create --from-draft .zt-cache/bug-draft.md \
     --from-task 1001 --attach ./error.png:报错截图 -o json
   ```

   - 若提交遇网络中断返回退出码 `8`（`WRITE_RESULT_UNKNOWN`），不要重试，先运行 `ztcli my bugs --role openedBy -o json` 核实是否已创建。

---

## 流程 3：缺陷确认、修复、解决与验证关闭

1. **查看缺陷并确认**

   ```sh
   ztcli bug view 2001 --full --images -o md
   ztcli bug confirm 2001 --pri 1 --text "已复现，开始排查" -o json
   ```

2. **结合 Git 提交生成解决说明草稿**

   ```sh
   ztcli draft resolve --id 2001 --base main --out .zt-cache/resolve-2001.md
   ```

   核对草稿中的提交说明和文件路径。将确认可提交的解决说明单独保存为 `.zt-cache/resolve-comment-2001.md`，去掉“待核对”等占位文字、内部 Git 信息和无关的网页链接。

3. **解决缺陷并转派回归**

   ```sh
   ztcli probe bug resolve 2001 --options-only -o json
   ztcli bug resolve 2001 --resolution fixed --resolved-build trunk \
     --assigned-to qa1 --file .zt-cache/resolve-comment-2001.md --attach ./verify.png:验证截图 -o json
   ```

4. **回归通过后关闭（或未通过时重新激活）**

   ```sh
   ztcli bug close 2001 --text "测试环境回归通过" -o json
   # 若需打回重开：
   ztcli bug activate 2001 --assigned-to dev1 --text "边界场景仍复现" -o json
   ```

---

## 流程 4：任务暂停、转派与增量编辑

1. **暂停进行中的任务**

   ```sh
   ztcli task pause 1001 --text "等待下游接口联调" -o json
   ```

2. **转派任务或增量更新字段**

   ```sh
   # 转派（省略 --left 时自动保留当前剩余工时，避免清零）
   ztcli task assign 1001 --assigned-to dev2 --mailto leader --text "转派继续联调" -o json

   # 增量编辑（默认 append 追加描述，自动保留原有表单字段、表格与图片）
   ztcli task edit 1001 --estimate 8 --deadline 2026-12-20 --desc-append "补充联调结论" --dry-run -o text
   ztcli task edit 1001 --estimate 8 --deadline 2026-12-20 --desc-append "补充联调结论" -o json
   ```

3. **恢复或完成任务**

   ```sh
   ztcli task restart 1001 --left 3 --text "下游已就绪，恢复开发" -o json
   ztcli task finish 1001 --current-consumed 2 --assigned-to leader --text "开发自测完成" -o json
   ```

---

## 流程 5：结合 Git 记录整理日报并登记工时

1. **基于本地 Git 历史生成工时草稿**

   ```sh
   ztcli draft effort --id 1001 --since yesterday -o json
   ztcli effort list --task 1001 --fields "date,consumed,left,work"
   ```

   对照 `data.evidence`、已有工时和单据目标，排除已登记或无关的工作。需要核对需求版本时，在草稿命令中加入 `--check-story`。企业版可再用 `ztcli effort list --all --since 2026-12-01 --until 2026-12-07` 汇总个人周记录。

2. **向用户确认工时数值并提交**
   - 实际消耗工时（`--hours`）、剩余工时（`--left`）与日期（`--date`）需由用户确认，不要仅按提交次数推算。
   - 禅道企业版 4.1.3 使用 `effort add`，开源版 12.5.x 使用 `task estimate`：

   ```sh
   # 企业版 4.1.3
   ztcli effort add --task 1001 --hours 2 --left 3 --file .zt-cache/work.txt -o json

   # 开源版 12.5.x
   ztcli task estimate 1001 --hours 2 --left 3 --file .zt-cache/work.txt -o json
   ```
