import { repoConfig } from "@ztcli/cli-shared";
import { CliError, checkId } from "@ztcli/domain";
import type { RichTextMode } from "@ztcli/protocol-write";
import type { Command } from "commander";
import {
  bindWriteCommand,
  collectRepeatable,
  parseAccountFlag,
  parseAccountListFlag,
  parseAttachOption,
  parseBodyFormat,
  parseCsvList,
  parseDateFlag,
  parseEditDate,
  parseImageSource,
  parseIntRangeFlag,
  parseOptionalIdFlag,
  parseRichTextMode,
  parseTargetId,
  readUtf8TextFile,
  resolveEntityId,
  resolveFreeText,
} from "../parse.js";
import type { WriteRunner } from "../types.js";

const BUG_EDIT_KNOWN_SPEC_KEYS = new Set([
  "kind",
  "id",
  "title",
  "steps",
  "steps_mode",
  "body_format",
  "bodyFormat",
  "severity",
  "pri",
  "priority",
  "type",
  "module",
  "module_id",
  "project",
  "project_id",
  "story",
  "story_id",
  "task",
  "task_id",
  "opened_build",
  "openedBuild",
  "openedBuild[]",
  "build",
  "assigned_to",
  "assignedTo",
  "deadline",
  "os",
  "browser",
  "keywords",
  "mailto",
  "mailto[]",
  "comment",
]);

function extractBugEditExtraFields(
  fields: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!fields) return undefined;
  const extras: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (BUG_EDIT_KNOWN_SPEC_KEYS.has(key) || value === undefined) continue;
    extras[key] = value;
  }
  return Object.keys(extras).length > 0 ? extras : undefined;
}

export function registerBugWriteCommands(bugGroup: Command, runWrite: WriteRunner): void {
  // 1. bug confirm
  bindWriteCommand(
    bugGroup
      .command("confirm [id]")
      .description("确认激活状态的缺陷")
      .option("--id <id>", "目标缺陷单号（位置参数别名）")
      .option("--assigned-to <account>", "指派人账号")
      .option("--pri <1-4>", "优先级（1 至 4）")
      .option("--type <value>", "缺陷类型")
      .option("--deadline <YYYY-MM-DD>", "截止日期（YYYY-MM-DD）")
      .option("--mailto <accounts>", "抄送站内成员账号（逗号分隔或重复传参）", collectRepeatable)
      .option("--text <text>", "行内备注（与 --file / --stdin 互斥）")
      .option("--file <path>", "从 UTF-8 文件读取备注")
      .option("--stdin", "从标准输入管道读取 UTF-8 备注"),
    "bug confirm",
    async ({ meta, args, opts }) => {
      const entityId = resolveEntityId("bug", args[0], opts.id, meta);
      const assignedTo = parseAccountFlag(opts.assignedTo, "--assigned-to");
      const pri = parseIntRangeFlag(opts.pri, "--pri", 1, 4);
      const type = opts.type === undefined ? undefined : String(opts.type).trim() || undefined;
      const deadline = parseDateFlag(opts.deadline, "--deadline");
      const mailto = parseAccountListFlag(opts.mailto);
      const text = await resolveFreeText(
        { file: opts.file, stdin: opts.stdin, inline: opts.text },
        "--text",
        false,
      );
      return {
        action: "bug.confirm",
        entity_type: "bug",
        entity_id: entityId,
        ...(assignedTo ? { assigned_to: assignedTo } : {}),
        ...(type ? { type } : {}),
        ...(pri !== undefined ? { pri } : {}),
        ...(deadline ? { deadline } : {}),
        ...(mailto ? { mailto } : {}),
        ...(text !== undefined ? { comment: text } : {}),
      };
    },
    runWrite,
  );

  // 2. bug assign
  bindWriteCommand(
    bugGroup
      .command("assign [id...]")
      .description("指派缺陷给指定成员")
      .option("--id <id>", "目标缺陷单号（位置参数别名）")
      .option("--assigned-to <account>", "目标指派人账号（必填）")
      .option("--mailto <accounts>", "抄送站内成员账号（逗号分隔或重复传参）", collectRepeatable)
      .option("--text <text>", "行内备注（与 --file / --stdin 互斥）")
      .option("--file <path>", "从 UTF-8 文件读取备注")
      .option("--stdin", "从标准输入管道读取 UTF-8 备注"),
    "bug assign",
    async ({ meta, args, opts }) => {
      const entityId = resolveEntityId("bug", args[0], opts.id, meta);
      const assignedTo = parseAccountFlag(opts.assignedTo, "--assigned-to");
      if (!assignedTo) {
        throw new CliError("INVALID_ARGUMENT", "缺少必填参数 --assigned-to <account>");
      }
      const mailto = parseAccountListFlag(opts.mailto);
      const text = await resolveFreeText(
        { file: opts.file, stdin: opts.stdin, inline: opts.text },
        "--text",
        false,
      );
      return {
        action: "bug.assign",
        entity_type: "bug",
        entity_id: entityId,
        assigned_to: assignedTo,
        ...(mailto ? { mailto } : {}),
        ...(text !== undefined ? { comment: text } : {}),
      };
    },
    runWrite,
  );

  // 3. bug create
  bindWriteCommand(
    bugGroup
      .command("create")
      .description("创建新缺陷（支持命令行参数或 --spec/--from-draft 规格文件）")
      .option("--product <id>", "所属产品编号（未指定且无 --from-task 时尝试读取仓库默认产品）")
      .option("--project <id>", "所属项目编号")
      .option("--branch <id>", "所属分支编号（非负整数）")
      .option("--module <id>", "所属模块编号")
      .option(
        "--opened-build <builds>",
        "影响版本（逗号分隔或重复传参，未指定时尝试读取仓库默认版本）",
        collectRepeatable,
      )
      .option("--title <text>", "缺陷标题")
      .option("--severity <1-4>", "严重程度（1 至 4）")
      .option("--pri <1-4>", "优先级（1 至 4）")
      .option("--type <value>", "缺陷类型（如 codeerror）")
      .option("--assigned-to <account>", "指派人账号")
      .option("--story <id>", "关联需求编号")
      .option("--task <id>", "关联任务编号")
      .option("--from-task <id>", "来源任务编号（自动继承产品、项目、模块与需求）")
      .option("--os <value>", "操作系统")
      .option("--browser <value>", "浏览器")
      .option("--deadline <YYYY-MM-DD>", "截止日期（YYYY-MM-DD）")
      .option("--keywords <text>", "关键词")
      .option("--steps <text>", "重现步骤正文（与 --file / --stdin 互斥）")
      .option("--file <path>", "从 UTF-8 文件读取重现步骤")
      .option("--upload-images", "上传 --file 所在目录内的 Markdown 正文图片")
      .option("--stdin", "从标准输入管道读取重现步骤")
      .option("--body-format <plain|md>", "正文格式：plain 或 md（默认 md）")
      .option("--mailto <accounts>", "抄送站内成员账号（逗号分隔或重复传参）", collectRepeatable)
      .option("--attach <path[:label]>", "随单上传的本地附件（可重复传参）", collectRepeatable)
      .option("--spec <path>", "从 JSON 或 YAML Frontmatter Markdown 文件读取缺陷规格")
      .option("--spec-stdin", "从标准输入读取缺陷规格")
      .option("--from-draft <path>", "从 ztcli draft 生成的草稿文件读取缺陷规格"),
    "bug create",
    async ({ opts }) => {
      const { loadOptionalSpec, pickSpecField, pickSpecString } = await import("../spec.js");
      const spec = await loadOptionalSpec(opts, "bug");
      const specFields = spec?.fields;
      const repoCfg = repoConfig();
      const rawBodyFormat =
        opts.bodyFormat ?? pickSpecField(specFields, "body_format", "bodyFormat");
      const bodyFormat = rawBodyFormat !== undefined ? parseBodyFormat(rawBodyFormat) : undefined;

      const fromTask = parseTargetId("--from-task", [
        opts.fromTask,
        specFields?.from_task,
        specFields?.fromTask,
      ]);
      const explicitProductId = parseTargetId("--product", [
        opts.product,
        specFields?.product,
        specFields?.product_id,
      ]);
      const productId =
        explicitProductId ?? (fromTask === undefined ? repoCfg.default_product : undefined);
      const fallbackProductId =
        fromTask !== undefined && explicitProductId === undefined
          ? repoCfg.default_product
          : undefined;
      const projectId =
        parseTargetId("--project", [opts.project, specFields?.project, specFields?.project_id]) ??
        (fromTask === undefined ? repoCfg.default_project : undefined);
      const branch = parseOptionalIdFlag(
        opts.branch ?? pickSpecField(specFields, "branch"),
        "--branch",
        true,
      );
      const moduleId =
        parseOptionalIdFlag(
          opts.module ?? pickSpecField(specFields, "module", "module_id"),
          "--module",
          true,
        ) ?? (fromTask === undefined ? repoCfg.default_module : undefined);
      const storyId = parseOptionalIdFlag(
        opts.story ?? pickSpecField(specFields, "story", "story_id"),
        "--story",
        true,
      );
      const taskId = parseOptionalIdFlag(
        opts.task ?? pickSpecField(specFields, "task", "task_id"),
        "--task",
        true,
      );

      const openedBuild =
        parseCsvList(
          opts.openedBuild ??
            pickSpecField(specFields, "opened_build", "openedBuild", "openedBuild[]", "build"),
        ) ?? (repoCfg.default_build ? [repoCfg.default_build] : undefined);

      const title =
        (opts.title !== undefined ? String(opts.title).trim() : undefined) ??
        pickSpecString(specFields, "title");
      if (!title) {
        throw new CliError("EMPTY_INPUT", "创建缺陷必须提供 --title 或在规格文件中指定 title");
      }

      const severity = parseIntRangeFlag(
        opts.severity ?? pickSpecField(specFields, "severity"),
        "--severity",
        1,
        4,
      );
      const pri = parseIntRangeFlag(
        opts.pri ?? pickSpecField(specFields, "pri", "priority"),
        "--pri",
        1,
        4,
      );
      const type =
        (opts.type !== undefined ? String(opts.type).trim() : undefined) ??
        pickSpecString(specFields, "type");
      const assignedTo = parseAccountFlag(
        opts.assignedTo ?? pickSpecField(specFields, "assigned_to", "assignedTo"),
        "--assigned-to",
      );
      const os =
        (opts.os !== undefined ? String(opts.os).trim() : undefined) ??
        pickSpecString(specFields, "os");
      const browser =
        (opts.browser !== undefined ? String(opts.browser).trim() : undefined) ??
        pickSpecString(specFields, "browser");
      const deadline = parseDateFlag(
        opts.deadline ?? pickSpecField(specFields, "deadline"),
        "--deadline",
      );
      const keywords =
        (opts.keywords !== undefined ? String(opts.keywords).trim() : undefined) ??
        pickSpecString(specFields, "keywords");

      const cliSteps = await resolveFreeText(
        { file: opts.file, stdin: opts.stdin, inline: opts.steps },
        "--steps",
        false,
      );
      const steps = cliSteps ?? pickSpecString(specFields, "steps") ?? spec?.body;
      const mailto = parseAccountListFlag(
        opts.mailto ?? pickSpecField(specFields, "mailto", "mailto[]"),
      );
      const attachments = parseAttachOption(opts.attach);

      return {
        action: "bug.create",
        image_source_file: parseImageSource(opts.uploadImages, opts.file, bodyFormat),
        entity_type: "bug",
        ...(productId !== undefined ? { product_id: productId } : {}),
        ...(fallbackProductId !== undefined ? { fallback_product_id: fallbackProductId } : {}),
        ...(projectId !== undefined ? { project_id: projectId } : {}),
        ...(moduleId !== undefined ? { module_id: moduleId } : {}),
        ...(branch !== undefined ? { branch } : {}),
        ...(storyId !== undefined ? { story_id: storyId } : {}),
        ...(taskId !== undefined ? { task_id: taskId } : {}),
        ...(fromTask !== undefined ? { from_task: fromTask } : {}),
        title,
        ...(openedBuild ? { opened_build: openedBuild } : {}),
        ...(steps !== undefined ? { steps } : {}),
        ...(bodyFormat !== undefined ? { body_format: bodyFormat } : {}),
        ...(severity !== undefined ? { severity } : {}),
        ...(pri !== undefined ? { pri } : {}),
        ...(type !== undefined ? { type } : {}),
        ...(assignedTo !== undefined ? { assigned_to: assignedTo } : {}),
        ...(deadline !== undefined ? { deadline } : {}),
        ...(os !== undefined ? { os } : {}),
        ...(browser !== undefined ? { browser } : {}),
        ...(keywords !== undefined ? { keywords } : {}),
        ...(mailto ? { mailto } : {}),
        ...(attachments ? { attachments } : {}),
      };
    },
    runWrite,
  );

  // 4. bug edit
  bindWriteCommand(
    bugGroup
      .command("edit [id...]")
      .description("增量编辑缺陷字段（自动保留未改动的表单基线与富文本）")
      .option("--id <id>", "目标缺陷单号（位置参数别名）")
      .option("--title <text>", "更新缺陷标题")
      .option("--severity <1-4>", "更新严重程度（1 至 4）")
      .option("--pri <1-4>", "更新优先级（1 至 4）")
      .option("--type <value>", "更新缺陷类型")
      .option("--module <id>", "更新所属模块编号")
      .option("--project <id>", "更新所属项目编号")
      .option("--story <id>", "更新关联需求编号")
      .option("--task <id>", "更新关联任务编号")
      .option("--opened-build <builds>", "更新影响版本（逗号分隔或重复传参）", collectRepeatable)
      .option("--assigned-to <account>", "更新指派人账号")
      .option("--deadline <YYYY-MM-DD>", "更新截止日期，传空字符串可清空")
      .option("--os <value>", "更新操作系统")
      .option("--browser <value>", "更新浏览器")
      .option("--keywords <text>", "更新关键词")
      .option("--steps-append <text>", "向原重现步骤末尾追加文本（推荐，不破坏原有富文本）")
      .option("--steps-replace <text>", "替换重现步骤正文")
      .option("--steps-file <path>", "从 UTF-8 文件读取重现步骤（默认追加，可配合 --steps-mode）")
      .option("--upload-images", "上传 --steps-file 所在目录内的 Markdown 正文图片")
      .option("--steps-mode <append|replace>", "重现步骤更新模式：append 或 replace（默认 append）")
      .option("--body-format <plain|md>", "正文格式：plain 或 md（默认 md）")
      .option("--mailto <accounts>", "抄送站内成员账号（逗号分隔或重复传参）", collectRepeatable)
      .option("--comment <text>", "本次编辑备注")
      .option("--attach <path[:label]>", "随单上传的本地附件（可重复传参）", collectRepeatable)
      .option("--spec <path>", "从 JSON 或 YAML Frontmatter Markdown 文件读取编辑字段")
      .option("--spec-stdin", "从标准输入读取编辑字段"),
    "bug edit",
    async ({ meta, args, opts }) => {
      const { loadOptionalSpec, pickSpecField, pickSpecString } = await import("../spec.js");
      const spec = await loadOptionalSpec(opts, "bug");
      const specFields = spec?.fields;
      const rawBodyFormat =
        opts.bodyFormat ?? pickSpecField(specFields, "body_format", "bodyFormat");
      const bodyFormat = rawBodyFormat !== undefined ? parseBodyFormat(rawBodyFormat) : undefined;

      const specId = pickSpecField(specFields, "id");
      if (args.length > 1 && specId !== undefined) {
        throw new CliError("INVALID_ARGUMENT", "批量编辑缺陷时规格文件不能指定 id");
      }
      const entityId = resolveEntityId("bug", args[0], opts.id, meta, specId);

      const hasAppend = opts.stepsAppend !== undefined;
      const hasReplace = opts.stepsReplace !== undefined;
      const hasStepsFile = opts.stepsFile !== undefined;
      if (Number(hasAppend) + Number(hasReplace) + Number(hasStepsFile) > 1) {
        throw new CliError(
          "INVALID_ARGUMENT",
          "参数 --steps-append、--steps-replace 与 --steps-file 互斥，仅允许指定其一",
        );
      }

      const explicitStepsMode = parseRichTextMode(
        opts.stepsMode ?? pickSpecField(specFields, "steps_mode"),
        "--steps-mode",
      );
      let steps: string | undefined;
      let stepsMode: RichTextMode | undefined = explicitStepsMode;

      if (hasAppend) {
        steps = String(opts.stepsAppend);
        stepsMode = "append";
      } else if (hasReplace) {
        steps = String(opts.stepsReplace);
        stepsMode = "replace";
      } else if (hasStepsFile) {
        steps = await readUtf8TextFile(String(opts.stepsFile).trim(), "--steps-file");
        stepsMode = explicitStepsMode ?? "append";
      } else if (spec) {
        const specSteps = pickSpecString(specFields, "steps") ?? spec.body;
        if (specSteps !== undefined) {
          steps = specSteps;
          stepsMode = explicitStepsMode ?? "append";
        }
      }

      const title =
        (opts.title !== undefined ? String(opts.title).trim() : undefined) ??
        pickSpecString(specFields, "title");
      const severity = parseIntRangeFlag(
        opts.severity ?? pickSpecField(specFields, "severity"),
        "--severity",
        1,
        4,
      );
      const pri = parseIntRangeFlag(
        opts.pri ?? pickSpecField(specFields, "pri", "priority"),
        "--pri",
        1,
        4,
      );
      const type =
        (opts.type !== undefined ? String(opts.type).trim() : undefined) ??
        pickSpecString(specFields, "type");
      const moduleId = parseOptionalIdFlag(
        opts.module ?? pickSpecField(specFields, "module", "module_id"),
        "--module",
        true,
      );
      const projectId = parseTargetId(
        "--project",
        [opts.project, specFields?.project, specFields?.project_id],
        true,
      );
      const storyId = parseOptionalIdFlag(
        opts.story ?? pickSpecField(specFields, "story", "story_id"),
        "--story",
        true,
      );
      const taskId = parseOptionalIdFlag(
        opts.task ?? pickSpecField(specFields, "task", "task_id"),
        "--task",
        true,
      );
      const openedBuild = parseCsvList(
        opts.openedBuild ??
          pickSpecField(specFields, "opened_build", "openedBuild", "openedBuild[]", "build"),
      );
      const assignedTo = parseAccountFlag(
        opts.assignedTo ?? pickSpecField(specFields, "assigned_to", "assignedTo"),
        "--assigned-to",
      );
      const deadline = parseEditDate(
        opts.deadline ?? pickSpecField(specFields, "deadline"),
        "--deadline",
      );
      const os =
        (opts.os !== undefined ? String(opts.os).trim() : undefined) ??
        pickSpecString(specFields, "os");
      const browser =
        (opts.browser !== undefined ? String(opts.browser).trim() : undefined) ??
        pickSpecString(specFields, "browser");
      const keywords =
        (opts.keywords !== undefined ? String(opts.keywords).trim() : undefined) ??
        pickSpecString(specFields, "keywords");
      const mailto = parseAccountListFlag(
        opts.mailto ?? pickSpecField(specFields, "mailto", "mailto[]"),
      );
      const comment =
        (opts.comment !== undefined ? String(opts.comment) : undefined) ??
        pickSpecString(specFields, "comment");
      const attachments = parseAttachOption(opts.attach);
      const extraFields = extractBugEditExtraFields(specFields);

      return {
        action: "bug.edit",
        image_source_file: parseImageSource(opts.uploadImages, opts.stepsFile, bodyFormat),
        entity_type: "bug",
        entity_id: entityId,
        ...(title !== undefined ? { title } : {}),
        ...(steps !== undefined ? { steps, steps_mode: stepsMode } : {}),
        ...(bodyFormat !== undefined ? { body_format: bodyFormat } : {}),
        ...(severity !== undefined ? { severity } : {}),
        ...(pri !== undefined ? { pri } : {}),
        ...(type !== undefined ? { type } : {}),
        ...(moduleId !== undefined ? { module_id: moduleId } : {}),
        ...(projectId !== undefined ? { project_id: projectId } : {}),
        ...(storyId !== undefined ? { story_id: storyId } : {}),
        ...(taskId !== undefined ? { task_id: taskId } : {}),
        ...(openedBuild ? { opened_build: openedBuild } : {}),
        ...(assignedTo !== undefined ? { assigned_to: assignedTo } : {}),
        ...(deadline !== undefined ? { deadline } : {}),
        ...(os !== undefined ? { os } : {}),
        ...(browser !== undefined ? { browser } : {}),
        ...(keywords !== undefined ? { keywords } : {}),
        ...(mailto ? { mailto } : {}),
        ...(comment !== undefined ? { comment } : {}),
        ...(attachments ? { attachments } : {}),
        ...(extraFields ? { extra_fields: extraFields } : {}),
      };
    },
    runWrite,
  );

  // 5. bug resolve
  bindWriteCommand(
    bugGroup
      .command("resolve [id]")
      .description("解决状态为 active 的缺陷")
      .option("--id <id>", "目标缺陷单号（位置参数别名）")
      .option("--resolution <enum>", "解决方案枚举（必填，如 fixed、duplicate）")
      .option(
        "--resolved-build <value>",
        "解决版本（resolution=fixed 时必填，如 trunk 或版本编号）",
      )
      .option("--duplicate-bug <id>", "重复缺陷单号（resolution=duplicate 时必填）")
      .option("--assigned-to <account>", "解决后指派人账号（可选）")
      .option("--mailto <accounts>", "抄送站内成员账号（逗号分隔或重复传参）", collectRepeatable)
      .option("--attach <path[:label]>", "随单上传的本地附件（可重复传参）", collectRepeatable)
      .option("--text <text>", "行内备注（与 --file / --stdin 互斥）")
      .option("--file <path>", "从 UTF-8 文件读取备注")
      .option("--stdin", "从标准输入管道读取 UTF-8 备注"),
    "bug resolve",
    async ({ meta, args, opts }) => {
      const entityId = resolveEntityId("bug", args[0], opts.id, meta);
      const resolution = opts.resolution === undefined ? "" : String(opts.resolution).trim();
      if (!resolution) {
        throw new CliError("INVALID_ARGUMENT", "缺少必填参数 --resolution");
      }
      const resolvedBuild =
        opts.resolvedBuild === undefined ? "" : String(opts.resolvedBuild).trim();
      if (resolution === "fixed" && !resolvedBuild) {
        throw new CliError(
          "INVALID_ARGUMENT",
          "当 --resolution 为 fixed 时缺少必填参数 --resolved-build",
        );
      }
      const duplicateBug = opts.duplicateBug === undefined ? undefined : checkId(opts.duplicateBug);
      const assignedTo = parseAccountFlag(opts.assignedTo, "--assigned-to");
      const mailto = parseAccountListFlag(opts.mailto);
      const attachments = parseAttachOption(opts.attach);
      const text = await resolveFreeText(
        { file: opts.file, stdin: opts.stdin, inline: opts.text },
        "--text",
        false,
      );
      return {
        action: "bug.resolve",
        entity_type: "bug",
        entity_id: entityId,
        resolution,
        resolved_build: resolvedBuild || undefined,
        duplicate_bug: duplicateBug,
        assigned_to: assignedTo,
        ...(mailto ? { mailto } : {}),
        comment: text,
        ...(attachments ? { attachments } : {}),
      };
    },
    runWrite,
  );

  // 6. bug close
  bindWriteCommand(
    bugGroup
      .command("close [id...]")
      .description("关闭已解决的缺陷")
      .option("--id <id>", "目标缺陷单号（位置参数别名）")
      .option("--text <text>", "行内备注（与 --file / --stdin 互斥）")
      .option("--file <path>", "从 UTF-8 文件读取备注")
      .option("--stdin", "从标准输入管道读取 UTF-8 备注"),
    "bug close",
    async ({ meta, args, opts }) => {
      const entityId = resolveEntityId("bug", args[0], opts.id, meta);
      const text = await resolveFreeText(
        { file: opts.file, stdin: opts.stdin, inline: opts.text },
        "--text",
        false,
      );
      return {
        action: "bug.close",
        entity_type: "bug",
        entity_id: entityId,
        ...(text !== undefined ? { comment: text } : {}),
      };
    },
    runWrite,
  );

  // 7. bug activate
  bindWriteCommand(
    bugGroup
      .command("activate [id]")
      .description("重新激活已解决或已关闭的缺陷（需填写重开说明）")
      .option("--id <id>", "目标缺陷单号（位置参数别名）")
      .option("--assigned-to <account>", "激活后指派人账号（可选）")
      .option("--opened-build <builds>", "影响版本（逗号分隔或重复传参）", collectRepeatable)
      .option("--attach <path[:label]>", "随单上传的本地附件（可重复传参）", collectRepeatable)
      .option("--text <text>", "重开说明（必填，与 --file / --stdin 互斥）")
      .option("--file <path>", "从 UTF-8 文件读取重开说明")
      .option("--stdin", "从标准输入管道读取 UTF-8 重开说明"),
    "bug activate",
    async ({ meta, args, opts }) => {
      const entityId = resolveEntityId("bug", args[0], opts.id, meta);
      const assignedTo = parseAccountFlag(opts.assignedTo, "--assigned-to");
      const openedBuild = parseCsvList(opts.openedBuild);
      const attachments = parseAttachOption(opts.attach);
      const text = await resolveFreeText(
        { file: opts.file, stdin: opts.stdin, inline: opts.text },
        "--text",
        true,
      );
      return {
        action: "bug.activate",
        entity_type: "bug",
        entity_id: entityId,
        ...(assignedTo ? { assigned_to: assignedTo } : {}),
        ...(openedBuild ? { opened_build: openedBuild } : {}),
        comment: text ?? "",
        ...(attachments ? { attachments } : {}),
      };
    },
    runWrite,
  );
}
