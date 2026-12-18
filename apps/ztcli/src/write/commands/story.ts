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
  parseDateFlag,
  parseImageSource,
  parseIntRangeFlag,
  parseOptionalIdFlag,
  parseOptionalNumberFlag,
  parseRichTextMode,
  parseTargetId,
  readUtf8TextFile,
  resolveEntityId,
  resolveFreeText,
} from "../parse.js";
import type { WriteRunner } from "../types.js";

const VALID_REVIEW_RESULTS = new Set(["pass", "revert", "clarify", "reject"]);

export function registerStoryWriteCommands(storyGroup: Command, runWrite: WriteRunner): void {
  // 1. story create
  bindWriteCommand(
    storyGroup
      .command("create")
      .description("创建研发需求")
      .option("--product <id>", "所属产品编号（未指定时尝试读取仓库默认产品）")
      .option("--branch <id>", "所属分支编号（非负整数）")
      .option("--module <id>", "所属模块编号（未指定时尝试读取仓库默认模块）")
      .option("--plan <value>", "所属计划编号")
      .option("--source <value>", "需求来源枚举（如 po、customer）")
      .option("--source-note <text>", "需求来源备注")
      .option("--title <text>", "需求名称")
      .option("--spec-text <text>", "需求描述正文（与 --file / --stdin 互斥）")
      .option("--file <path>", "从 UTF-8 文件读取需求描述")
      .option("--upload-images", "上传 --file 所在目录内的 Markdown 正文图片")
      .option("--stdin", "从标准输入管道读取需求描述")
      .option("--verify <text>", "验收标准文本")
      .option("--assigned-to <account>", "评审人账号")
      .option("--pri <1-4>", "优先级（1 至 4）")
      .option("--estimate <hours>", "预计工时（非负数）")
      .option("--keywords <text>", "关键词")
      .option("--mailto <accounts>", "抄送站内成员账号（逗号分隔或重复传参）", collectRepeatable)
      .option("--no-review", "不需要评审（提交 needNotReview=1）")
      .option("--attach <path[:label]>", "随单上传的本地附件（可重复传参）", collectRepeatable)
      .option("--spec <path>", "从 JSON 或 YAML Frontmatter Markdown 文件读取需求规格")
      .option("--spec-stdin", "从标准输入读取需求规格")
      .option("--from-draft <path>", "从 ztcli draft story 生成的草稿文件读取"),
    "story create",
    async ({ opts }) => {
      const { extractStorySectionsFromMarkdown, loadOptionalSpec, pickSpecField, pickSpecString } =
        await import("../spec.js");
      const spec = await loadOptionalSpec(opts, "story");
      const specFields = spec?.fields;
      const repoCfg = repoConfig();

      const productId =
        parseTargetId("--product", [opts.product, specFields?.product, specFields?.product_id]) ??
        repoCfg.default_product;
      if (productId === undefined) {
        throw new CliError(
          "INVALID_ARGUMENT",
          "创建需求必须提供 --product <id> 或配置仓库默认产品",
        );
      }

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
        ) ?? repoCfg.default_module;
      const plan =
        (opts.plan !== undefined ? String(opts.plan).trim() : undefined) ??
        pickSpecString(specFields, "plan");
      const source =
        (opts.source !== undefined ? String(opts.source).trim() : undefined) ??
        pickSpecString(specFields, "source");
      const sourceNote =
        (opts.sourceNote !== undefined ? String(opts.sourceNote).trim() : undefined) ??
        pickSpecString(specFields, "source_note", "sourceNote");

      const title =
        (opts.title !== undefined ? String(opts.title).trim() : undefined) ??
        pickSpecString(specFields, "title");
      if (!title) {
        throw new CliError("EMPTY_INPUT", "创建需求必须提供 --title 或在规格文件中指定 title");
      }

      const cliSpecText = await resolveFreeText(
        { file: opts.file, stdin: opts.stdin, inline: opts.specText },
        "--spec-text",
        false,
      );
      const parsedBody = spec?.body ? extractStorySectionsFromMarkdown(spec.body) : undefined;
      const specBody = cliSpecText ?? pickSpecString(specFields, "spec") ?? parsedBody?.spec;
      if (!specBody || specBody.trim().length === 0) {
        throw new CliError(
          "EMPTY_INPUT",
          "创建需求必须通过 --spec-text、--file、--stdin 或规格文件提供需求描述",
        );
      }
      const verify =
        (opts.verify !== undefined ? String(opts.verify) : undefined) ??
        pickSpecString(specFields, "verify") ??
        parsedBody?.verify;

      const assignedTo = parseAccountFlag(
        opts.assignedTo ?? pickSpecField(specFields, "assigned_to", "assignedTo"),
        "--assigned-to",
      );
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
      const keywords =
        (opts.keywords !== undefined ? String(opts.keywords).trim() : undefined) ??
        pickSpecString(specFields, "keywords");
      const mailto = parseAccountListFlag(opts.mailto ?? pickSpecField(specFields, "mailto"));
      const needNotReview =
        opts.review === false ||
        pickSpecField(specFields, "need_not_review", "needNotReview") === true;
      const attachments = parseAttachOption(opts.attach);

      return {
        action: "story.create",
        image_source_file: parseImageSource(opts.uploadImages, opts.file),
        entity_type: "story",
        product_id: productId,
        ...(branch !== undefined ? { branch } : {}),
        ...(moduleId !== undefined ? { module_id: moduleId } : {}),
        ...(plan !== undefined ? { plan } : {}),
        ...(source !== undefined ? { source } : {}),
        ...(sourceNote !== undefined ? { source_note: sourceNote } : {}),
        title,
        spec: specBody,
        ...(verify !== undefined ? { verify } : {}),
        ...(assignedTo !== undefined ? { assigned_to: assignedTo } : {}),
        ...(pri !== undefined ? { pri } : {}),
        ...(estimate !== undefined ? { estimate } : {}),
        ...(keywords !== undefined ? { keywords } : {}),
        ...(mailto ? { mailto } : {}),
        ...(needNotReview ? { need_not_review: true } : {}),
        ...(attachments ? { attachments } : {}),
      };
    },
    runWrite,
  );

  // 2. story change
  bindWriteCommand(
    storyGroup
      .command("change [id]")
      .description("变更研发需求（递增版本号）")
      .option("--id <id>", "目标需求编号（位置参数别名）")
      .option("--title <text>", "变更后的需求名称")
      .option("--spec-append <text>", "向原需求描述末尾追加内容")
      .option("--spec-replace <text>", "替换需求描述内容")
      .option("--spec-file <path>", "从 UTF-8 文件读取需求描述（默认追加，可配合 --spec-mode）")
      .option("--upload-images", "上传 --spec-file 所在目录内的 Markdown 正文图片")
      .option("--spec-mode <append|replace>", "需求描述更新模式：append 或 replace")
      .option("--verify-append <text>", "向原验收标准末尾追加内容")
      .option("--verify-replace <text>", "替换验收标准内容")
      .option("--verify-file <path>", "从 UTF-8 文件读取验收标准（默认追加，可配合 --verify-mode）")
      .option("--verify-mode <append|replace>", "验收标准更新模式：append 或 replace")
      .option("--assigned-to <account>", "变更后评审人账号")
      .option("--comment <text>", "变更说明备注")
      .option("--no-review", "不需要评审（提交 needNotReview=1）")
      .option("--attach <path[:label]>", "随单上传的本地附件（可重复传参）", collectRepeatable)
      .option("--spec <path>", "从 JSON 或 YAML Frontmatter Markdown 文件读取需求变更规格")
      .option("--spec-stdin", "从标准输入读取需求变更规格")
      .option("--from-draft <path>", "从 ztcli draft story --id 生成的草稿文件读取"),
    "story change",
    async ({ meta, args, opts }) => {
      const { extractStorySectionsFromMarkdown, loadOptionalSpec, pickSpecField, pickSpecString } =
        await import("../spec.js");
      const spec = await loadOptionalSpec(opts, "story_change");
      const specFields = spec?.fields;
      const entityId = resolveEntityId("story", args[0], opts.id, meta, specFields?.id);

      if (
        Number(opts.specAppend !== undefined) +
          Number(opts.specReplace !== undefined) +
          Number(opts.specFile !== undefined) >
        1
      ) {
        throw new CliError(
          "INVALID_ARGUMENT",
          "参数 --spec-append、--spec-replace 与 --spec-file 互斥，仅允许指定其一",
        );
      }
      if (
        Number(opts.verifyAppend !== undefined) +
          Number(opts.verifyReplace !== undefined) +
          Number(opts.verifyFile !== undefined) >
        1
      ) {
        throw new CliError(
          "INVALID_ARGUMENT",
          "参数 --verify-append、--verify-replace 与 --verify-file 互斥，仅允许指定其一",
        );
      }

      const parsedBody = spec?.body ? extractStorySectionsFromMarkdown(spec.body) : undefined;
      const explicitSpecMode = parseRichTextMode(
        opts.specMode ?? pickSpecField(specFields, "spec_mode"),
        "--spec-mode",
      );
      const explicitVerifyMode = parseRichTextMode(
        opts.verifyMode ?? pickSpecField(specFields, "verify_mode"),
        "--verify-mode",
      );

      let specText: string | undefined;
      let specMode: RichTextMode | undefined = explicitSpecMode;
      if (opts.specAppend !== undefined) {
        specText = String(opts.specAppend);
        specMode = "append";
      } else if (opts.specReplace !== undefined) {
        specText = String(opts.specReplace);
        specMode = "replace";
      } else if (opts.specFile !== undefined) {
        specText = await readUtf8TextFile(String(opts.specFile).trim(), "--spec-file");
        specMode = explicitSpecMode ?? "append";
      } else if (spec) {
        const fromSpec = pickSpecString(specFields, "spec") ?? parsedBody?.spec;
        if (fromSpec) {
          specText = fromSpec;
          specMode = explicitSpecMode ?? "append";
        }
      }

      let verifyText: string | undefined;
      let verifyMode: RichTextMode | undefined = explicitVerifyMode;
      if (opts.verifyAppend !== undefined) {
        verifyText = String(opts.verifyAppend);
        verifyMode = "append";
      } else if (opts.verifyReplace !== undefined) {
        verifyText = String(opts.verifyReplace);
        verifyMode = "replace";
      } else if (opts.verifyFile !== undefined) {
        verifyText = await readUtf8TextFile(String(opts.verifyFile).trim(), "--verify-file");
        verifyMode = explicitVerifyMode ?? "append";
      } else if (spec) {
        const fromSpec = pickSpecString(specFields, "verify") ?? parsedBody?.verify;
        if (fromSpec) {
          verifyText = fromSpec;
          verifyMode = explicitVerifyMode ?? "append";
        }
      }

      const title =
        (opts.title !== undefined ? String(opts.title).trim() : undefined) ??
        pickSpecString(specFields, "title");
      const assignedTo = parseAccountFlag(
        opts.assignedTo ?? pickSpecField(specFields, "assigned_to", "assignedTo"),
        "--assigned-to",
      );
      const comment =
        (opts.comment !== undefined ? String(opts.comment) : undefined) ??
        pickSpecString(specFields, "comment");
      const needNotReview =
        opts.review === false ||
        pickSpecField(specFields, "need_not_review", "needNotReview") === true;
      const attachments = parseAttachOption(opts.attach);

      return {
        action: "story.change",
        image_source_file: parseImageSource(opts.uploadImages, opts.specFile),
        entity_type: "story",
        entity_id: entityId,
        ...(title !== undefined ? { title } : {}),
        ...(specText !== undefined ? { spec: specText, spec_mode: specMode } : {}),
        ...(verifyText !== undefined ? { verify: verifyText, verify_mode: verifyMode } : {}),
        ...(assignedTo !== undefined ? { assigned_to: assignedTo } : {}),
        ...(comment !== undefined ? { comment } : {}),
        ...(needNotReview ? { need_not_review: true } : {}),
        ...(attachments ? { attachments } : {}),
      };
    },
    runWrite,
  );

  // 3. story review
  bindWriteCommand(
    storyGroup
      .command("review [id]")
      .description("评审研发需求")
      .option("--id <id>", "目标需求编号（位置参数别名）")
      .option("--result <result>", "评审结果：pass、revert、clarify 或 reject（必填）")
      .option("--closed-reason <reason>", "关闭原因（result=reject 时必填）")
      .option("--duplicate-story <id>", "重复需求编号（closed-reason=duplicate 时必填）")
      .option("--assigned-to <account>", "指派人账号")
      .option("--reviewed-by <accounts>", "参与评审人账号（逗号分隔或重复传参）", collectRepeatable)
      .option("--reviewed-date <YYYY-MM-DD>", "评审日期（YYYY-MM-DD）")
      .option("--text <text>", "评审意见说明（与 --file / --stdin 互斥）")
      .option("--file <path>", "从 UTF-8 文件读取评审意见")
      .option("--stdin", "从标准输入管道读取评审意见")
      .option("--spec <path>", "从 JSON 或 YAML Frontmatter Markdown 文件读取评审规格")
      .option("--spec-stdin", "从标准输入读取评审规格")
      .option("--from-draft <path>", "从 ztcli draft story --review 生成的草稿文件读取"),
    "story review",
    async ({ meta, args, opts }) => {
      const { loadOptionalSpec, pickSpecField, pickSpecString } = await import("../spec.js");
      const spec = await loadOptionalSpec(opts, "story_review");
      const specFields = spec?.fields;
      const entityId = resolveEntityId("story", args[0], opts.id, meta, specFields?.id);

      const rawResult =
        (opts.result !== undefined ? String(opts.result).trim() : undefined) ??
        pickSpecString(specFields, "result");
      if (!rawResult || !VALID_REVIEW_RESULTS.has(rawResult)) {
        throw new CliError(
          "INVALID_ARGUMENT",
          "参数 --result 必填且必须为 pass、revert、clarify 或 reject 之一",
        );
      }
      const result = rawResult as "pass" | "revert" | "clarify" | "reject";
      const closedReason =
        (opts.closedReason !== undefined ? String(opts.closedReason).trim() : undefined) ??
        pickSpecString(specFields, "closed_reason", "closedReason");
      const duplicateStory = parseOptionalIdFlag(
        opts.duplicateStory ?? pickSpecField(specFields, "duplicate_story", "duplicateStory"),
        "--duplicate-story",
      );
      const assignedTo = parseAccountFlag(
        opts.assignedTo ?? pickSpecField(specFields, "assigned_to", "assignedTo"),
        "--assigned-to",
      );
      const reviewedBy = parseAccountListFlag(
        opts.reviewedBy ?? pickSpecField(specFields, "reviewed_by", "reviewedBy"),
      );
      const reviewedDate = parseDateFlag(
        opts.reviewedDate ?? pickSpecField(specFields, "reviewed_date", "reviewedDate"),
        "--reviewed-date",
      );
      const cliText = await resolveFreeText(
        { file: opts.file, stdin: opts.stdin, inline: opts.text },
        "--text",
        false,
      );
      const comment = cliText ?? pickSpecString(specFields, "comment") ?? spec?.body;

      return {
        action: "story.review",
        entity_type: "story",
        entity_id: entityId,
        result,
        ...(closedReason ? { closed_reason: closedReason } : {}),
        ...(duplicateStory !== undefined ? { duplicate_story: duplicateStory } : {}),
        ...(assignedTo ? { assigned_to: assignedTo } : {}),
        ...(reviewedBy ? { reviewed_by: reviewedBy } : {}),
        ...(reviewedDate ? { reviewed_date: reviewedDate } : {}),
        ...(comment !== undefined ? { comment } : {}),
      };
    },
    runWrite,
  );

  // 4. story close
  bindWriteCommand(
    storyGroup
      .command("close [id]")
      .description("关闭研发需求")
      .option("--id <id>", "目标需求编号（位置参数别名）")
      .option("--closed-reason <reason>", "关闭原因（必填，如 done、cancel、duplicate）")
      .option("--duplicate-story <id>", "重复需求编号（closed-reason=duplicate 时必填）")
      .option("--text <text>", "关闭备注（与 --file / --stdin 互斥）")
      .option("--file <path>", "从 UTF-8 文件读取备注")
      .option("--stdin", "从标准输入管道读取 UTF-8 备注"),
    "story close",
    async ({ meta, args, opts }) => {
      const entityId = resolveEntityId("story", args[0], opts.id, meta);
      const closedReason = opts.closedReason === undefined ? "" : String(opts.closedReason).trim();
      if (!closedReason) {
        throw new CliError("INVALID_ARGUMENT", "缺少必填参数 --closed-reason <reason>");
      }
      const duplicateStory = parseOptionalIdFlag(opts.duplicateStory, "--duplicate-story");
      const text = await resolveFreeText(
        { file: opts.file, stdin: opts.stdin, inline: opts.text },
        "--text",
        false,
      );
      return {
        action: "story.close",
        entity_type: "story",
        entity_id: entityId,
        closed_reason: closedReason,
        ...(duplicateStory !== undefined ? { duplicate_story: duplicateStory } : {}),
        ...(text !== undefined ? { comment: text } : {}),
      };
    },
    runWrite,
  );

  // 5. story edit
  bindWriteCommand(
    storyGroup
      .command("edit [id]")
      .description("编辑需求属性，修改标题、描述或验收标准请用 story change")
      .option("--id <id>", "目标需求编号（位置参数别名）")
      .option("--module <id>", "所属模块编号")
      .option("--plan <id>", "用一个计划编号替换原有计划")
      .option("--source <value>", "需求来源")
      .option("--source-note <text>", "需求来源备注")
      .option("--pri <1-4>", "优先级（1 至 4）")
      .option("--estimate <hours>", "预计工时（非负数）")
      .option("--keywords <text>", "关键词")
      .option("--comment <text>", "编辑备注"),
    "story edit",
    ({ meta, args, opts }) => ({
      action: "story.edit",
      entity_type: "story",
      entity_id: resolveEntityId("story", args[0], opts.id, meta),
      module_id: parseOptionalIdFlag(opts.module, "--module", true),
      plan: parseOptionalIdFlag(opts.plan, "--plan"),
      source: opts.source === undefined ? undefined : String(opts.source).trim(),
      source_note: opts.sourceNote === undefined ? undefined : String(opts.sourceNote).trim(),
      pri: parseIntRangeFlag(opts.pri, "--pri", 1, 4),
      estimate: parseOptionalNumberFlag(opts.estimate, "--estimate", { min: 0 }),
      keywords: opts.keywords === undefined ? undefined : String(opts.keywords).trim(),
      comment: opts.comment === undefined ? undefined : String(opts.comment).trim(),
    }),
    runWrite,
  );

  // 6. story assign
  bindWriteCommand(
    storyGroup
      .command("assign [id]")
      .description("指派研发需求")
      .option("--id <id>", "目标需求编号（位置参数别名）")
      .option("--assigned-to <account>", "目标指派人账号（必填）")
      .option("--text <text>", "指派备注（与 --file / --stdin 互斥）")
      .option("--file <path>", "从 UTF-8 文件读取备注")
      .option("--stdin", "从标准输入管道读取 UTF-8 备注"),
    "story assign",
    async ({ meta, args, opts }) => {
      const assignedTo = parseAccountFlag(opts.assignedTo, "--assigned-to");
      if (!assignedTo) {
        throw new CliError("INVALID_ARGUMENT", "缺少必填参数 --assigned-to <account>");
      }
      return {
        action: "story.assign",
        entity_type: "story",
        entity_id: resolveEntityId("story", args[0], opts.id, meta),
        assigned_to: assignedTo,
        comment: await resolveFreeText(
          { file: opts.file, stdin: opts.stdin, inline: opts.text },
          "--text",
          false,
        ),
      };
    },
    runWrite,
  );

  // 7. story activate
  bindWriteCommand(
    storyGroup
      .command("activate [id]")
      .description("激活已关闭的研发需求")
      .option("--id <id>", "目标需求编号（位置参数别名）")
      .option("--assigned-to <account>", "激活后指派人账号，默认使用表单选中项")
      .option("--status <value>", "激活后状态，默认为 active")
      .option("--text <text>", "激活备注（与 --file / --stdin 互斥）")
      .option("--file <path>", "从 UTF-8 文件读取备注")
      .option("--stdin", "从标准输入管道读取 UTF-8 备注"),
    "story activate",
    async ({ meta, args, opts }) => ({
      action: "story.activate",
      entity_type: "story",
      entity_id: resolveEntityId("story", args[0], opts.id, meta),
      assigned_to: parseAccountFlag(opts.assignedTo, "--assigned-to"),
      status: opts.status === undefined ? undefined : String(opts.status).trim(),
      comment: await resolveFreeText(
        { file: opts.file, stdin: opts.stdin, inline: opts.text },
        "--text",
        false,
      ),
    }),
    runWrite,
  );
}
