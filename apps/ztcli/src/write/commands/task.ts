import { repoConfig } from "@ztcli/cli-shared";
import { CliError } from "@ztcli/domain";
import type { RichTextMode } from "@ztcli/protocol-write";
import type { Command } from "commander";
import {
  bindWriteCommand,
  collectRepeatable,
  parseAccountFlag,
  parseAccountListFlag,
  parseAttachOption,
  parseBodyFormat,
  parseDateFlag,
  parseEditDate,
  parseImageSource,
  parseIntRangeFlag,
  parseNumberFlag,
  parseOptionalIdFlag,
  parseOptionalNumberFlag,
  parseRichTextMode,
  parseTargetId,
  readUtf8TextFile,
  resolveEntityId,
  resolveFreeText,
} from "../parse.js";
import type { WriteRunner } from "../types.js";

const TASK_EDIT_KNOWN_SPEC_KEYS = new Set([
  "kind",
  "id",
  "title",
  "name",
  "desc",
  "description",
  "desc_mode",
  "body_format",
  "bodyFormat",
  "type",
  "pri",
  "priority",
  "estimate",
  "consumed",
  "left",
  "est_started",
  "estStarted",
  "real_started",
  "realStarted",
  "deadline",
  "module",
  "module_id",
  "story",
  "story_id",
  "assigned_to",
  "assignedTo",
  "mailto",
  "mailto[]",
  "comment",
]);

function extractTaskEditExtraFields(
  fields: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!fields) return undefined;
  const extras: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (TASK_EDIT_KNOWN_SPEC_KEYS.has(key) || value === undefined) continue;
    extras[key] = value;
  }
  return Object.keys(extras).length > 0 ? extras : undefined;
}

function resolveTitleAndName(opts: Record<string, unknown>): string | undefined {
  const title = opts.title === undefined ? undefined : String(opts.title).trim();
  const name = opts.name === undefined ? undefined : String(opts.name).trim();
  if (title !== undefined && name !== undefined && title !== name) {
    throw new CliError("INVALID_ARGUMENT", "参数 --title 与 --name 冲突，请仅指定其一");
  }
  return title ?? name;
}

export function registerTaskWriteCommands(taskGroup: Command, runWrite: WriteRunner): void {
  // 1. task start
  bindWriteCommand(
    taskGroup
      .command("start [id]")
      .description("开始状态为 wait 的任务")
      .option("--id <id>", "目标任务单号（位置参数别名）")
      .option("--consumed <hours>", "已消耗工时（可选，非负数）")
      .option("--left <hours>", "预计剩余工时（必填，非负数）")
      .option("--real-started <YYYY-MM-DD>", "实际开始日期（YYYY-MM-DD）")
      .option("--text <text>", "行内备注（与 --file / --stdin 互斥）")
      .option("--file <path>", "从 UTF-8 文件读取备注")
      .option("--stdin", "从标准输入管道读取 UTF-8 备注"),
    "task start",
    async ({ meta, args, opts }) => {
      const entityId = resolveEntityId("task", args[0], opts.id, meta);
      const consumed = parseOptionalNumberFlag(opts.consumed, "--consumed", { min: 0 });
      const left = parseNumberFlag(opts.left, "--left", { min: 0 });
      const realStarted = parseDateFlag(opts.realStarted, "--real-started");
      const text = await resolveFreeText(
        { file: opts.file, stdin: opts.stdin, inline: opts.text },
        "--text",
        false,
      );
      return {
        action: "task.start",
        entity_type: "task",
        entity_id: entityId,
        consumed,
        left,
        ...(realStarted !== undefined ? { real_started: realStarted } : {}),
        comment: text,
      };
    },
    runWrite,
  );

  // 2. task finish
  bindWriteCommand(
    taskGroup
      .command("finish [id]")
      .description("完成任务")
      .option("--id <id>", "目标任务单号（位置参数别名）")
      .option("--current-consumed <hours>", "本次消耗工时（必填，非负数）")
      .option("--assigned-to <account>", "完成后指派人账号（可选）")
      .option("--mailto <accounts>", "抄送站内成员账号（逗号分隔或重复传参）", collectRepeatable)
      .option("--attach <path[:label]>", "随单上传的本地附件（可重复传参）", collectRepeatable)
      .option("--text <text>", "行内备注（与 --file / --stdin 互斥）")
      .option("--file <path>", "从 UTF-8 文件读取备注")
      .option("--stdin", "从标准输入管道读取 UTF-8 备注"),
    "task finish",
    async ({ meta, args, opts }) => {
      const entityId = resolveEntityId("task", args[0], opts.id, meta);
      const currentConsumed = parseNumberFlag(opts.currentConsumed, "--current-consumed", {
        min: 0,
      });
      const assignedTo = parseAccountFlag(opts.assignedTo, "--assigned-to");
      const mailto = parseAccountListFlag(opts.mailto);
      const attachments = parseAttachOption(opts.attach);
      const text = await resolveFreeText(
        { file: opts.file, stdin: opts.stdin, inline: opts.text },
        "--text",
        false,
      );
      return {
        action: "task.finish",
        entity_type: "task",
        entity_id: entityId,
        current_consumed: currentConsumed,
        assigned_to: assignedTo,
        ...(mailto ? { mailto } : {}),
        comment: text,
        ...(attachments ? { attachments } : {}),
      };
    },
    runWrite,
  );

  // 3. task assign
  bindWriteCommand(
    taskGroup
      .command("assign [id...]")
      .description("指派任务给指定成员")
      .option("--id <id>", "目标任务单号（位置参数别名）")
      .option("--assigned-to <account>", "目标指派人账号（必填）")
      .option("--left <hours>", "预计剩余工时（可选，默认保留原值）")
      .option("--mailto <accounts>", "抄送站内成员账号（逗号分隔或重复传参）", collectRepeatable)
      .option("--text <text>", "行内备注（与 --file / --stdin 互斥）")
      .option("--file <path>", "从 UTF-8 文件读取备注")
      .option("--stdin", "从标准输入管道读取 UTF-8 备注"),
    "task assign",
    async ({ meta, args, opts }) => {
      const entityId = resolveEntityId("task", args[0], opts.id, meta);
      const assignedTo = parseAccountFlag(opts.assignedTo, "--assigned-to");
      if (!assignedTo) {
        throw new CliError("INVALID_ARGUMENT", "缺少必填参数 --assigned-to <account>");
      }
      const left = parseOptionalNumberFlag(opts.left, "--left", { min: 0 });
      const mailto = parseAccountListFlag(opts.mailto);
      const text = await resolveFreeText(
        { file: opts.file, stdin: opts.stdin, inline: opts.text },
        "--text",
        false,
      );
      return {
        action: "task.assign",
        entity_type: "task",
        entity_id: entityId,
        assigned_to: assignedTo,
        ...(left !== undefined ? { left } : {}),
        ...(mailto ? { mailto } : {}),
        ...(text !== undefined ? { comment: text } : {}),
      };
    },
    runWrite,
  );

  // 4. task pause
  bindWriteCommand(
    taskGroup
      .command("pause [id]")
      .description("暂停进行中的任务")
      .option("--id <id>", "目标任务单号（位置参数别名）")
      .option("--text <text>", "行内备注（与 --file / --stdin 互斥）")
      .option("--file <path>", "从 UTF-8 文件读取备注")
      .option("--stdin", "从标准输入管道读取 UTF-8 备注"),
    "task pause",
    async ({ meta, args, opts }) => {
      const entityId = resolveEntityId("task", args[0], opts.id, meta);
      const text = await resolveFreeText(
        { file: opts.file, stdin: opts.stdin, inline: opts.text },
        "--text",
        false,
      );
      return {
        action: "task.pause",
        entity_type: "task",
        entity_id: entityId,
        ...(text !== undefined ? { comment: text } : {}),
      };
    },
    runWrite,
  );

  // 5. task restart
  bindWriteCommand(
    taskGroup
      .command("restart [id]")
      .description("继续已暂停的任务")
      .option("--id <id>", "目标任务单号（位置参数别名）")
      .option("--left <hours>", "预计剩余工时（可选，非负数）")
      .option("--consumed <hours>", "已消耗工时（可选，非负数）")
      .option("--real-started <YYYY-MM-DD>", "实际开始日期（YYYY-MM-DD）")
      .option("--text <text>", "行内备注（与 --file / --stdin 互斥）")
      .option("--file <path>", "从 UTF-8 文件读取备注")
      .option("--stdin", "从标准输入管道读取 UTF-8 备注"),
    "task restart",
    async ({ meta, args, opts }) => {
      const entityId = resolveEntityId("task", args[0], opts.id, meta);
      const left = parseOptionalNumberFlag(opts.left, "--left", { min: 0 });
      const consumed = parseOptionalNumberFlag(opts.consumed, "--consumed", { min: 0 });
      const realStarted = parseDateFlag(opts.realStarted, "--real-started");
      const text = await resolveFreeText(
        { file: opts.file, stdin: opts.stdin, inline: opts.text },
        "--text",
        false,
      );
      return {
        action: "task.restart",
        entity_type: "task",
        entity_id: entityId,
        ...(consumed !== undefined ? { consumed } : {}),
        ...(left !== undefined ? { left } : {}),
        ...(realStarted !== undefined ? { real_started: realStarted } : {}),
        ...(text !== undefined ? { comment: text } : {}),
      };
    },
    runWrite,
  );

  // 6. task create
  bindWriteCommand(
    taskGroup
      .command("create")
      .description("创建新任务（支持命令行参数或 --spec/--from-draft 规格文件）")
      .option("--project <id>", "所属项目编号（未指定且无 --from-bug 时尝试读取仓库默认项目）")
      .option("--story <id>", "关联需求编号")
      .option("--module <id>", "所属模块编号（未指定时尝试读取仓库默认模块）")
      .option("--title <text>", "任务名称")
      .option("--name <text>", "任务名称（--title 别名）")
      .option("--type <value>", "任务类型（如 devel、test、design）")
      .option("--assigned-to <account>", "指派人账号")
      .option("--estimate <hours>", "预计工时（非负数）")
      .option("--pri <1-4>", "优先级（1 至 4）")
      .option("--est-started <YYYY-MM-DD>", "预计开始日期（YYYY-MM-DD）")
      .option("--deadline <YYYY-MM-DD>", "截止日期（YYYY-MM-DD）")
      .option("--from-bug <id>", "来源缺陷编号（自动继承项目、需求与模块）")
      .option("--desc <text>", "任务描述正文（与 --file / --stdin 互斥）")
      .option("--file <path>", "从 UTF-8 文件读取任务描述")
      .option("--upload-images", "上传 --file 所在目录内的 Markdown 正文图片")
      .option("--stdin", "从标准输入管道读取任务描述")
      .option("--body-format <plain|md>", "正文格式：plain 或 md（默认 md）")
      .option("--mailto <accounts>", "抄送站内成员账号（逗号分隔或重复传参）", collectRepeatable)
      .option("--attach <path[:label]>", "随单上传的本地附件（可重复传参）", collectRepeatable)
      .option("--spec <path>", "从 JSON 或 YAML Frontmatter Markdown 文件读取任务规格")
      .option("--spec-stdin", "从标准输入读取任务规格")
      .option("--from-draft <path>", "从 ztcli draft 生成的草稿文件读取任务规格"),
    "task create",
    async ({ opts }) => {
      const { loadOptionalSpec, pickSpecField, pickSpecString } = await import("../spec.js");
      const spec = await loadOptionalSpec(opts, "task");
      const specFields = spec?.fields;
      const repoCfg = repoConfig();
      const rawBodyFormat =
        opts.bodyFormat ?? pickSpecField(specFields, "body_format", "bodyFormat");
      const bodyFormat = rawBodyFormat !== undefined ? parseBodyFormat(rawBodyFormat) : undefined;

      const fromBug = parseTargetId("--from-bug", [
        opts.fromBug,
        specFields?.from_bug,
        specFields?.fromBug,
      ]);
      const explicitProjectId = parseTargetId("--project", [
        opts.project,
        specFields?.project,
        specFields?.project_id,
      ]);
      const projectId =
        explicitProjectId ?? (fromBug === undefined ? repoCfg.default_project : undefined);
      const fallbackProjectId =
        fromBug !== undefined && explicitProjectId === undefined
          ? repoCfg.default_project
          : undefined;
      const storyId = parseOptionalIdFlag(
        opts.story ?? pickSpecField(specFields, "story", "story_id"),
        "--story",
        true,
      );
      const moduleId =
        parseOptionalIdFlag(
          opts.module ?? pickSpecField(specFields, "module", "module_id"),
          "--module",
          true,
        ) ?? (fromBug === undefined ? repoCfg.default_module : undefined);

      const name = resolveTitleAndName(opts) ?? pickSpecString(specFields, "title", "name");
      if (!name) {
        throw new CliError("EMPTY_INPUT", "创建任务必须提供 --title 或在规格文件中指定 title");
      }

      const type =
        (opts.type !== undefined ? String(opts.type).trim() : undefined) ??
        pickSpecString(specFields, "type") ??
        repoCfg.default_task_type;
      const assignedTo = parseAccountFlag(
        opts.assignedTo ?? pickSpecField(specFields, "assigned_to", "assignedTo"),
        "--assigned-to",
      );
      const estimate = parseOptionalNumberFlag(
        opts.estimate ?? pickSpecField(specFields, "estimate"),
        "--estimate",
        { min: 0 },
      );
      const pri = parseIntRangeFlag(
        opts.pri ?? pickSpecField(specFields, "pri", "priority"),
        "--pri",
        1,
        4,
      );
      const estStarted = parseDateFlag(
        opts.estStarted ?? pickSpecField(specFields, "est_started", "estStarted"),
        "--est-started",
      );
      const deadline = parseDateFlag(
        opts.deadline ?? pickSpecField(specFields, "deadline"),
        "--deadline",
      );

      const cliDesc = await resolveFreeText(
        { file: opts.file, stdin: opts.stdin, inline: opts.desc },
        "--desc",
        false,
      );
      const desc = cliDesc ?? pickSpecString(specFields, "desc", "description") ?? spec?.body;
      const mailto = parseAccountListFlag(
        opts.mailto ?? pickSpecField(specFields, "mailto", "mailto[]"),
      );
      const attachments = parseAttachOption(opts.attach);

      return {
        action: "task.create",
        image_source_file: parseImageSource(opts.uploadImages, opts.file, bodyFormat),
        entity_type: "task",
        ...(projectId !== undefined ? { project_id: projectId } : {}),
        ...(fallbackProjectId !== undefined ? { fallback_project_id: fallbackProjectId } : {}),
        ...(storyId !== undefined ? { story_id: storyId } : {}),
        ...(moduleId !== undefined ? { module_id: moduleId } : {}),
        ...(fromBug !== undefined ? { from_bug: fromBug } : {}),
        name,
        ...(type !== undefined ? { type } : {}),
        ...(assignedTo !== undefined ? { assigned_to: assignedTo } : {}),
        ...(pri !== undefined ? { pri } : {}),
        ...(estimate !== undefined ? { estimate } : {}),
        ...(estStarted !== undefined ? { est_started: estStarted } : {}),
        ...(deadline !== undefined ? { deadline } : {}),
        ...(desc !== undefined ? { desc } : {}),
        ...(bodyFormat !== undefined ? { body_format: bodyFormat } : {}),
        ...(mailto ? { mailto } : {}),
        ...(attachments ? { attachments } : {}),
      };
    },
    runWrite,
  );

  // 7. task split / batch-create (task.batchCreate)
  bindWriteCommand(
    taskGroup
      .command("split [parent_id]")
      .alias("batch-create")
      .description("批量拆分子任务或批量创建任务（从 --spec / --spec-stdin / --from-draft 读取）")
      .option("--id <id>", "父任务编号（位置参数别名）")
      .option("--parent <id>", "父任务编号（位置参数别名）")
      .option("--project <id>", "所属项目编号（有父任务时可自动继承）")
      .option("--story <id>", "关联需求编号（有父任务时可自动继承）")
      .option("--module <id>", "所属模块编号（有父任务时可自动继承）")
      .option("--spec <path>", "子任务规格文件路径（JSON 数组/对象或 Markdown 表格/列表）")
      .option("--spec-stdin", "从标准输入读取子任务规格")
      .option("--from-draft <path>", "从 ztcli draft subtasks 生成的草稿文件读取"),
    "task split",
    async ({ args, opts }) => {
      const { extractBatchTaskItems, loadOptionalSpec, pickSpecField } = await import("../spec.js");
      const spec = await loadOptionalSpec(opts, "subtasks");
      if (!spec) {
        throw new CliError(
          "EMPTY_INPUT",
          "task split 必须通过 --spec、--spec-stdin 或 --from-draft 提供子任务规格",
        );
      }
      const specFields = spec.fields;
      const repoCfg = repoConfig();

      const parentId = parseTargetId("--parent/--id", [
        args[0],
        opts.parent,
        opts.id,
        specFields.parent,
        specFields.parent_id,
      ]);
      const projectId =
        parseTargetId("--project", [opts.project, specFields.project, specFields.project_id]) ??
        (parentId === undefined ? repoCfg.default_project : undefined);
      const storyId = parseOptionalIdFlag(
        opts.story ?? pickSpecField(specFields, "story", "story_id"),
        "--story",
        true,
      );
      const moduleId =
        parseOptionalIdFlag(
          opts.module ?? pickSpecField(specFields, "module", "module_id"),
          "--module",
          true,
        ) ?? (parentId === undefined ? repoCfg.default_module : undefined);

      const items = extractBatchTaskItems(spec, repoCfg.default_task_type);

      return {
        action: "task.batchCreate",
        entity_type: "task",
        ...(projectId !== undefined ? { project_id: projectId } : {}),
        ...(parentId !== undefined ? { parent_id: parentId } : {}),
        ...(storyId !== undefined ? { story_id: storyId } : {}),
        ...(moduleId !== undefined ? { module_id: moduleId } : {}),
        items,
      };
    },
    runWrite,
  );

  // 8. task edit
  bindWriteCommand(
    taskGroup
      .command("edit [id...]")
      .description("增量编辑任务字段（自动保留未改动的表单基线与富文本）")
      .option("--id <id>", "目标任务单号（位置参数别名）")
      .option("--title <text>", "更新任务名称")
      .option("--name <text>", "更新任务名称（--title 别名）")
      .option("--type <value>", "更新任务类型")
      .option("--pri <1-4>", "更新优先级（1 至 4）")
      .option("--estimate <hours>", "更新预计工时")
      .option("--consumed <hours>", "更新已消耗工时")
      .option("--left <hours>", "更新预计剩余工时")
      .option("--est-started <YYYY-MM-DD>", "更新预计开始日期，传空字符串可清空")
      .option("--real-started <YYYY-MM-DD>", "更新实际开始日期，传空字符串可清空")
      .option("--deadline <YYYY-MM-DD>", "更新截止日期，传空字符串可清空")
      .option("--module <id>", "更新所属模块编号")
      .option("--story <id>", "更新关联需求编号")
      .option("--assigned-to <account>", "更新指派人账号")
      .option("--desc-append <text>", "向原任务描述末尾追加文本（推荐，不破坏原有富文本）")
      .option("--desc-replace <text>", "替换任务描述正文")
      .option("--desc-file <path>", "从 UTF-8 文件读取任务描述（默认追加，可配合 --desc-mode）")
      .option("--upload-images", "上传 --desc-file 所在目录内的 Markdown 正文图片")
      .option("--desc-mode <append|replace>", "描述更新模式：append 或 replace（默认 append）")
      .option("--body-format <plain|md>", "正文格式：plain 或 md（默认 md）")
      .option("--mailto <accounts>", "抄送站内成员账号（逗号分隔或重复传参）", collectRepeatable)
      .option("--comment <text>", "本次编辑备注")
      .option("--attach <path[:label]>", "随单上传的本地附件（可重复传参）", collectRepeatable)
      .option("--spec <path>", "从 JSON 或 YAML Frontmatter Markdown 文件读取编辑字段")
      .option("--spec-stdin", "从标准输入读取编辑字段"),
    "task edit",
    async ({ meta, args, opts }) => {
      const { loadOptionalSpec, pickSpecField, pickSpecString } = await import("../spec.js");
      const spec = await loadOptionalSpec(opts, "task");
      const specFields = spec?.fields;
      const rawBodyFormat =
        opts.bodyFormat ?? pickSpecField(specFields, "body_format", "bodyFormat");
      const bodyFormat = rawBodyFormat !== undefined ? parseBodyFormat(rawBodyFormat) : undefined;

      const specId = pickSpecField(specFields, "id");
      if (args.length > 1 && specId !== undefined) {
        throw new CliError("INVALID_ARGUMENT", "批量编辑任务时规格文件不能指定 id");
      }
      const entityId = resolveEntityId("task", args[0], opts.id, meta, specId);

      const hasAppend = opts.descAppend !== undefined;
      const hasReplace = opts.descReplace !== undefined;
      const hasDescFile = opts.descFile !== undefined;
      if (Number(hasAppend) + Number(hasReplace) + Number(hasDescFile) > 1) {
        throw new CliError(
          "INVALID_ARGUMENT",
          "参数 --desc-append、--desc-replace 与 --desc-file 互斥，仅允许指定其一",
        );
      }

      const explicitDescMode = parseRichTextMode(
        opts.descMode ?? pickSpecField(specFields, "desc_mode"),
        "--desc-mode",
      );
      let desc: string | undefined;
      let descMode: RichTextMode | undefined = explicitDescMode;

      if (hasAppend) {
        desc = String(opts.descAppend);
        descMode = "append";
      } else if (hasReplace) {
        desc = String(opts.descReplace);
        descMode = "replace";
      } else if (hasDescFile) {
        desc = await readUtf8TextFile(String(opts.descFile).trim(), "--desc-file");
        descMode = explicitDescMode ?? "append";
      } else if (spec) {
        const specDesc = pickSpecString(specFields, "desc", "description") ?? spec.body;
        if (specDesc !== undefined) {
          desc = specDesc;
          descMode = explicitDescMode ?? "append";
        }
      }

      const name = resolveTitleAndName(opts) ?? pickSpecString(specFields, "title", "name");
      const type =
        (opts.type !== undefined ? String(opts.type).trim() : undefined) ??
        pickSpecString(specFields, "type");
      const pri = parseIntRangeFlag(
        opts.pri ?? pickSpecField(specFields, "pri", "priority"),
        "--pri",
        1,
        4,
      );
      const estimate = parseOptionalNumberFlag(
        opts.estimate ?? pickSpecField(specFields, "estimate"),
        "--estimate",
        { min: 0 },
      );
      const consumed = parseOptionalNumberFlag(
        opts.consumed ?? pickSpecField(specFields, "consumed"),
        "--consumed",
        { min: 0 },
      );
      const left = parseOptionalNumberFlag(
        opts.left ?? pickSpecField(specFields, "left"),
        "--left",
        { min: 0 },
      );
      const estStarted = parseEditDate(
        opts.estStarted ?? pickSpecField(specFields, "est_started", "estStarted"),
        "--est-started",
      );
      const realStarted = parseEditDate(
        opts.realStarted ?? pickSpecField(specFields, "real_started", "realStarted"),
        "--real-started",
      );
      const deadline = parseEditDate(
        opts.deadline ?? pickSpecField(specFields, "deadline"),
        "--deadline",
      );
      const moduleId = parseOptionalIdFlag(
        opts.module ?? pickSpecField(specFields, "module", "module_id"),
        "--module",
        true,
      );
      const storyId = parseOptionalIdFlag(
        opts.story ?? pickSpecField(specFields, "story", "story_id"),
        "--story",
        true,
      );
      const assignedTo = parseAccountFlag(
        opts.assignedTo ?? pickSpecField(specFields, "assigned_to", "assignedTo"),
        "--assigned-to",
      );
      const mailto = parseAccountListFlag(
        opts.mailto ?? pickSpecField(specFields, "mailto", "mailto[]"),
      );
      const comment =
        (opts.comment !== undefined ? String(opts.comment) : undefined) ??
        pickSpecString(specFields, "comment");
      const attachments = parseAttachOption(opts.attach);
      const extraFields = extractTaskEditExtraFields(specFields);

      return {
        action: "task.edit",
        image_source_file: parseImageSource(opts.uploadImages, opts.descFile, bodyFormat),
        entity_type: "task",
        entity_id: entityId,
        ...(name !== undefined ? { name } : {}),
        ...(desc !== undefined ? { desc, desc_mode: descMode } : {}),
        ...(bodyFormat !== undefined ? { body_format: bodyFormat } : {}),
        ...(type !== undefined ? { type } : {}),
        ...(pri !== undefined ? { pri } : {}),
        ...(estimate !== undefined ? { estimate } : {}),
        ...(consumed !== undefined ? { consumed } : {}),
        ...(left !== undefined ? { left } : {}),
        ...(estStarted !== undefined ? { est_started: estStarted } : {}),
        ...(realStarted !== undefined ? { real_started: realStarted } : {}),
        ...(deadline !== undefined ? { deadline } : {}),
        ...(moduleId !== undefined ? { module_id: moduleId } : {}),
        ...(storyId !== undefined ? { story_id: storyId } : {}),
        ...(assignedTo !== undefined ? { assigned_to: assignedTo } : {}),
        ...(mailto ? { mailto } : {}),
        ...(comment !== undefined ? { comment } : {}),
        ...(attachments ? { attachments } : {}),
        ...(extraFields ? { extra_fields: extraFields } : {}),
      };
    },
    runWrite,
  );

  // 9. task estimate (开源版工时登记 task-recordEstimate)
  bindWriteCommand(
    taskGroup
      .command("estimate [id]")
      .description("登记任务工时（适配开源版 task-recordEstimate 接口）")
      .option("--id <id>", "目标任务单号（位置参数别名）")
      .option("--hours <hours>", "本次消耗工时（必填，大于 0）")
      .option("--left <hours>", "预计剩余工时（必填，非负数）")
      .option("--date <YYYY-MM-DD>", "日志日期，默认今天本地日期")
      .option("--work <text>", "工作内容说明（与 --file / --stdin 互斥）")
      .option("--file <path>", "从 UTF-8 文件读取工作内容")
      .option("--stdin", "从标准输入管道读取 UTF-8 工作内容"),
    "task estimate",
    async ({ meta, args, opts }) => {
      const entityId = resolveEntityId("task", args[0], opts.id, meta);
      const hours = parseNumberFlag(opts.hours, "--hours", { min: 0, exclusive: true });
      const left = parseNumberFlag(opts.left, "--left", { min: 0 });
      const date = parseDateFlag(opts.date, "--date", true) as string;
      const text = await resolveFreeText(
        { file: opts.file, stdin: opts.stdin, inline: opts.work },
        "--work",
        true,
      );
      return {
        action: "task.estimate",
        entity_type: "task",
        entity_id: entityId,
        hours,
        left,
        date,
        work: text ?? "",
      };
    },
    runWrite,
  );

  // 10. task activate
  bindWriteCommand(
    taskGroup
      .command("activate [id]")
      .description("重新激活已结束的任务（需填写说明）")
      .option("--id <id>", "目标任务单号（位置参数别名）")
      .option("--assigned-to <account>", "激活后指派人账号（可选）")
      .option("--left <hours>", "激活后预计剩余工时（可选，非负数）")
      .option("--text <text>", "激活原因说明（必填，与 --file / --stdin 互斥）")
      .option("--file <path>", "从 UTF-8 文件读取激活说明")
      .option("--stdin", "从标准输入管道读取 UTF-8 激活说明"),
    "task activate",
    async ({ meta, args, opts }) => {
      const entityId = resolveEntityId("task", args[0], opts.id, meta);
      const assignedTo = parseAccountFlag(opts.assignedTo, "--assigned-to");
      const left = parseOptionalNumberFlag(opts.left, "--left", { min: 0 });
      const text = await resolveFreeText(
        { file: opts.file, stdin: opts.stdin, inline: opts.text },
        "--text",
        true,
      );
      return {
        action: "task.activate",
        entity_type: "task",
        entity_id: entityId,
        ...(assignedTo ? { assigned_to: assignedTo } : {}),
        ...(left !== undefined ? { left } : {}),
        comment: text ?? "",
      };
    },
    runWrite,
  );

  // 11. task close
  bindWriteCommand(
    taskGroup
      .command("close [id...]")
      .description("关闭已完成或已取消的任务")
      .option("--id <id>", "目标任务单号（位置参数别名）")
      .option("--text <text>", "行内备注（与 --file / --stdin 互斥）")
      .option("--file <path>", "从 UTF-8 文件读取备注")
      .option("--stdin", "从标准输入管道读取 UTF-8 备注"),
    "task close",
    async ({ meta, args, opts }) => {
      const entityId = resolveEntityId("task", args[0], opts.id, meta);
      const text = await resolveFreeText(
        { file: opts.file, stdin: opts.stdin, inline: opts.text },
        "--text",
        false,
      );
      return {
        action: "task.close",
        entity_type: "task",
        entity_id: entityId,
        ...(text !== undefined ? { comment: text } : {}),
      };
    },
    runWrite,
  );

  // 12. task cancel
  bindWriteCommand(
    taskGroup
      .command("cancel [id]")
      .description("取消任务（必须提供取消原因）")
      .option("--id <id>", "目标任务单号（位置参数别名）")
      .option("--text <text>", "取消原因说明（必填，与 --file / --stdin 互斥）")
      .option("--file <path>", "从 UTF-8 文件读取取消原因")
      .option("--stdin", "从标准输入管道读取 UTF-8 取消原因"),
    "task cancel",
    async ({ meta, args, opts }) => {
      const entityId = resolveEntityId("task", args[0], opts.id, meta);
      const text = await resolveFreeText(
        { file: opts.file, stdin: opts.stdin, inline: opts.text },
        "--text",
        true,
      );
      return {
        action: "task.cancel",
        entity_type: "task",
        entity_id: entityId,
        comment: text ?? "",
      };
    },
    runWrite,
  );
}
