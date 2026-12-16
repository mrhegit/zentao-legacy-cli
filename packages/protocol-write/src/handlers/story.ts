import { CliError, resolveStoryReviewTargetStatus } from "@ztcli/domain";
import {
  checkId,
  extractFormBaseline,
  extractFormCsrfTokens,
  type Field,
} from "@ztcli/protocol-read";
import { prepareAttachments } from "../attachments.js";
import { assertContainerWriteScope, validateMailtoAccounts } from "../guard.js";
import type { HandlerPrepareContext, PreparedActionPlan, WriteActionHandler } from "../handler.js";
import { compileMarkdownToSafeHtml } from "../markdown-to-html.js";
import { buildMergedEditPayload, mergeRichTextField } from "../merge.js";
import { resolveSafeEndpoint, type WritePayloadMap } from "../transport.js";
import type {
  FieldDiff,
  StoryActivateWriteInput,
  StoryAssignWriteInput,
  StoryChangeWriteInput,
  StoryCloseWriteInput,
  StoryCreateWriteInput,
  StoryEditWriteInput,
  StoryReviewWriteInput,
} from "../types.js";
import {
  assertOptionAllowed,
  assertValidCalendarDate,
  assertValidIntRange,
  assertValidNumber,
  collectUnknownRequiredWarnings,
  fetchDetailAndProbe,
  findField,
  resolveDefaultFieldString,
  resolveStableDateField,
} from "./helpers.js";

export const storyCreateHandler: WriteActionHandler<StoryCreateWriteInput> = {
  action: "story.create",
  validateInput(input) {
    checkId(input.product_id);
    if (input.branch !== undefined && (!Number.isInteger(input.branch) || input.branch < 0)) {
      throw new CliError("VALIDATION_ERROR", "分支编号 branch 必须为非负整数");
    }
    if (input.module_id !== undefined && input.module_id !== 0) checkId(input.module_id);
    if (input.title.trim().length === 0) {
      throw new CliError("EMPTY_INPUT", "需求名称 title 不能为空");
    }
    if (input.spec.trim().length === 0) {
      throw new CliError("EMPTY_INPUT", "需求描述 spec 不能为空");
    }
    if (input.pri !== undefined) assertValidIntRange(input.pri, "pri", 1, 4);
    if (input.estimate !== undefined) assertValidNumber(input.estimate, "estimate", 0);
  },
  async prepare(input, ctx) {
    const productId = checkId(input.product_id);
    assertContainerWriteScope(ctx.config, { productId });

    const branch = input.branch ?? 0;
    const moduleId = input.module_id ?? 0;
    const [probed, attachments] = await Promise.all([
      ctx.reader.probeRawHtml("story", "create", productId, {
        productId,
        branch,
        moduleId: moduleId > 0 ? moduleId : undefined,
      }),
      prepareAttachments(input.attachments, { workspaceDir: ctx.workspaceDir }),
    ]);
    const csrfTokens = extractFormCsrfTokens(probed.html, { action: "create" });

    const source =
      input.source?.trim() || resolveDefaultFieldString(probed.probe, "source") || "po";
    if (source) {
      assertOptionAllowed(probed.probe, "source", source, "需求来源 source");
    }
    const pri =
      input.pri !== undefined
        ? String(input.pri)
        : (resolveDefaultFieldString(probed.probe, "pri") ?? "3");
    assertOptionAllowed(probed.probe, "pri", pri, "优先级 pri");

    const assignedTo =
      input.assigned_to?.trim() || resolveDefaultFieldString(probed.probe, "assignedTo") || "";
    if (assignedTo) {
      assertOptionAllowed(probed.probe, "assignedTo", assignedTo, "评审人 assignedTo");
    }

    const plan = input.plan?.trim() ?? "";
    if (plan) {
      assertOptionAllowed(probed.probe, "plan", plan, "所属计划 plan");
    }

    const mailto = validateMailtoAccounts(input.mailto);
    const specHtml = compileMarkdownToSafeHtml(input.spec, ctx.markdownImages);
    const verifyHtml = input.verify !== undefined ? compileMarkdownToSafeHtml(input.verify) : "";
    const title = input.title.trim();

    const payload: WritePayloadMap = {
      product: String(productId),
      ...(findField(probed.probe, "branch") ? { branch: String(branch) } : {}),
      module: String(moduleId),
      plan,
      source,
      sourceNote: input.source_note?.trim() ?? "",
      assignedTo,
      ...(input.need_not_review ? { needNotReview: "1" } : {}),
      title,
      pri,
      estimate: String(input.estimate ?? 0),
      spec: specHtml,
      verify: verifyHtml,
      ...(mailto.length > 0 ? { "mailto[]": mailto } : {}),
      keywords: input.keywords?.trim() ?? "",
    };

    return {
      entityId: null,
      title,
      containerId: productId,
      formProbe: probed.probe,
      csrfTokens,
      refererPath: probed.path,
      endpoint: resolveSafeEndpoint(
        probed.probe.form_action,
        `/story-create-${productId}-${branch}-${moduleId}.json`,
        ctx.config.base_url,
      ),
      payload,
      warnings: collectUnknownRequiredWarnings(probed.probe),
      attachments,
    };
  },
};

const STORY_EDIT_FIELDS = new Set([
  "module",
  "plan",
  "source",
  "sourceNote",
  "pri",
  "estimate",
  "keywords",
  "comment",
]);

function assertStoryChoice(field: Field, value: string): void {
  if (
    field.disabled ||
    field.type !== "select" ||
    !field.options.some((option) => option.value === value)
  ) {
    throw new CliError("VALIDATION_ERROR", `需求表单的 ${field.name} 未提供该可选值`);
  }
}

async function prepareStoryUpdate(
  input: StoryEditWriteInput | StoryAssignWriteInput | StoryActivateWriteInput,
  ctx: HandlerPrepareContext,
): Promise<PreparedActionPlan> {
  const entityId = input.entity_id;
  const method =
    input.action === "story.assign"
      ? "assignTo"
      : input.action === "story.edit"
        ? "edit"
        : "activate";
  const { detail, probed } = await fetchDetailAndProbe(
    ctx,
    "story",
    entityId,
    input.action,
    "story",
    method,
    method === "edit" ? { preserveHiddenFields: new Set(["color"]) } : undefined,
  );
  const form = probed.probe;
  const warnings = collectUnknownRequiredWarnings(form);
  let payload: WritePayloadMap;
  let fieldDiffs: FieldDiff[];
  if (input.action === "story.edit") {
    // 禅道按完整表单更新，缺失的计划和关联需求会被清空。
    const merged = buildMergedEditPayload({
      probe: form,
      allowedFields: STORY_EDIT_FIELDS,
      forbiddenFields: new Set(["title", "product", "status", "version"]),
      richTextFields: new Set(["spec", "verify"]),
      richTextUpdates: {},
      updates: {
        module: input.module_id?.toString(),
        plan: input.plan?.toString(),
        source: input.source?.trim(),
        sourceNote: input.source_note?.trim(),
        pri: input.pri?.toString(),
        estimate: input.estimate?.toString(),
        keywords: input.keywords?.trim(),
        comment: input.comment,
      },
      optionValidator(name, value) {
        const field = findField(form, name);
        if (!field || field.disabled) {
          throw new CliError("VALIDATION_ERROR", `需求编辑表单不允许修改 ${name}`);
        }
        if (field.type === "select") {
          for (const item of Array.isArray(value) ? value : [value]) {
            assertStoryChoice(field, item);
          }
        }
      },
    });
    // 旧版的标题控件可能禁用，仅核对表单是否有标题，提交时保留浏览器的禁用语义。
    if (!findField(form, "title")?.default_value || !merged.baseline.lastEditedDate) {
      throw new CliError("PROTOCOL_PARSE_ERROR", "需求编辑表单缺少标题或最后编辑时间");
    }
    if (String(merged.baseline.product) !== String(detail.product?.id)) {
      throw new CliError("PROTOCOL_INTEGRITY_ERROR", "需求编辑表单的产品与详情不一致");
    }
    payload = merged.payload;
    fieldDiffs = merged.fieldDiffs;
    if (!fieldDiffs.length) warnings.push("未检测到任何与当前表单基线不同的字段变更");
  } else {
    const assignee = findField(form, "assignedTo");
    const state = findField(form, "status");
    if (!assignee || !state) {
      throw new CliError("PROTOCOL_PARSE_ERROR", "需求表单缺少指派人或状态字段");
    }
    if (state.disabled || (input.comment && findField(form, "comment")?.disabled)) {
      throw new CliError("VALIDATION_ERROR", "需求表单的状态或备注字段不可用");
    }
    if (input.action === "story.assign" && state.default_value !== detail.status) {
      throw new CliError("STATE_CONFLICT", "需求状态与指派表单不一致，请重新查看需求");
    }
    const assignedTo =
      input.assigned_to?.trim() ?? resolveDefaultFieldString(form, "assignedTo") ?? "";
    const status = input.action === "story.activate" ? (input.status ?? "active") : detail.status;
    assertStoryChoice(assignee, assignedTo);
    if (input.action === "story.activate") assertStoryChoice(state, status);
    payload = { assignedTo, status, ...(input.comment ? { comment: input.comment } : {}) };
    fieldDiffs = [];
    if (status !== detail.status) {
      fieldDiffs.push({ field: "status", before: detail.status, after: status });
    }
    if (assignedTo !== detail.assigned_to?.account) {
      fieldDiffs.push({
        field: "assignedTo",
        before: detail.assigned_to?.account ?? null,
        after: assignedTo,
      });
    }
  }
  return {
    entityId,
    title: detail.title,
    detail,
    formProbe: form,
    csrfTokens: extractFormCsrfTokens(probed.html, { action: method }),
    refererPath: probed.path,
    endpoint: resolveSafeEndpoint(
      form.form_action,
      `/story-${method}-${entityId}.json`,
      ctx.config.base_url,
    ),
    payload,
    warnings,
    fieldDiffs,
    attachments: await prepareAttachments(undefined),
  };
}

export const storyEditHandler: WriteActionHandler<StoryEditWriteInput> = {
  action: "story.edit",
  validateInput(input) {
    checkId(input.entity_id);
    if (
      input.module_id === undefined &&
      input.plan === undefined &&
      input.source === undefined &&
      input.source_note === undefined &&
      input.pri === undefined &&
      input.estimate === undefined &&
      input.keywords === undefined
    ) {
      throw new CliError(
        "EMPTY_INPUT",
        "请指定需求属性，修改标题、描述或验收标准请用 story change",
      );
    }
    if (input.module_id !== undefined && input.module_id !== 0) checkId(input.module_id);
    if (input.plan !== undefined) checkId(input.plan);
    if (input.pri !== undefined) assertValidIntRange(input.pri, "pri", 1, 4);
    if (input.estimate !== undefined) assertValidNumber(input.estimate, "estimate", 0);
  },
  prepare: prepareStoryUpdate,
};

export const storyAssignHandler: WriteActionHandler<StoryAssignWriteInput> = {
  action: "story.assign",
  validateInput(input) {
    checkId(input.entity_id);
    if (!input.assigned_to.trim()) throw new CliError("VALIDATION_ERROR", "指派目标账号不能为空");
  },
  prepare: prepareStoryUpdate,
};

export const storyActivateHandler: WriteActionHandler<StoryActivateWriteInput> = {
  action: "story.activate",
  validateInput(input) {
    checkId(input.entity_id);
    if (input.status !== undefined && (!input.status.trim() || input.status === "closed")) {
      throw new CliError("VALIDATION_ERROR", "激活后的需求状态不能为空或 closed");
    }
  },
  prepare: prepareStoryUpdate,
};

export const storyChangeHandler: WriteActionHandler<StoryChangeWriteInput> = {
  action: "story.change",
  validateInput(input) {
    checkId(input.entity_id);
    if (
      input.title === undefined &&
      input.spec === undefined &&
      input.verify === undefined &&
      (input.attachments === undefined || input.attachments.length === 0)
    ) {
      throw new CliError("EMPTY_INPUT", "需求变更至少需要提供 title、spec、verify 或附件之一");
    }
    if (input.title !== undefined && input.title.trim().length === 0) {
      throw new CliError("VALIDATION_ERROR", "需求名称 title 不能为空");
    }
  },
  async prepare(input, ctx) {
    const entityId = checkId(input.entity_id);
    const [{ detail, probed }, attachments] = await Promise.all([
      fetchDetailAndProbe(ctx, "story", entityId, "story.change", "story", "change"),
      prepareAttachments(input.attachments, { workspaceDir: ctx.workspaceDir }),
    ]);
    const csrfTokens = extractFormCsrfTokens(probed.html, { action: "change" });

    const baseline = extractFormBaseline(probed.probe);
    const mergedSpec = mergeRichTextField(
      baseline.spec,
      input.spec,
      input.spec_mode ?? "append",
      "spec",
      "md",
      ctx.markdownImages,
    );
    const mergedVerify = mergeRichTextField(
      baseline.verify,
      input.verify,
      input.verify_mode ?? "append",
      "verify",
    );

    const assignedTo =
      input.assigned_to?.trim() ||
      resolveDefaultFieldString(probed.probe, "assignedTo") ||
      detail.assigned_to?.account ||
      "";
    if (assignedTo) {
      assertOptionAllowed(probed.probe, "assignedTo", assignedTo, "评审人 assignedTo");
    }

    const nextTitle =
      input.title?.trim() || (typeof baseline.title === "string" ? baseline.title : detail.title);
    const currentVersion = detail.version ?? 1;
    const warnings = [
      ...collectUnknownRequiredWarnings(probed.probe),
      ...(mergedSpec?.warning ? [mergedSpec.warning] : []),
      ...(mergedVerify?.warning ? [mergedVerify.warning] : []),
    ];

    const fieldDiffs: FieldDiff[] = [
      {
        field: "version",
        before: currentVersion,
        after: currentVersion + 1,
      },
    ];
    if (nextTitle !== detail.title) {
      fieldDiffs.push({ field: "title", before: detail.title, after: nextTitle });
    }
    if (mergedSpec && !mergedSpec.passthrough) {
      fieldDiffs.push({ field: "spec", before: "(原需求描述)", after: "(已更新需求描述)" });
    }
    if (mergedVerify && !mergedVerify.passthrough) {
      fieldDiffs.push({ field: "verify", before: "(原验收标准)", after: "(已更新验收标准)" });
    }

    const payload: WritePayloadMap = {
      ...(assignedTo ? { assignedTo } : {}),
      ...(input.need_not_review ? { needNotReview: "1" } : {}),
      title: nextTitle,
      ...(mergedSpec ? { spec: mergedSpec.html } : {}),
      ...(mergedVerify ? { verify: mergedVerify.html } : {}),
      comment: input.comment?.trim() ?? "",
      version: String(currentVersion),
      ...(detail.last_edited_date ? { lastEditedDate: detail.last_edited_date } : {}),
    };

    return {
      entityId,
      title: nextTitle,
      detail,
      formProbe: probed.probe,
      csrfTokens,
      refererPath: probed.path,
      endpoint: resolveSafeEndpoint(
        probed.probe.form_action,
        `/story-change-${entityId}.json`,
        ctx.config.base_url,
      ),
      payload,
      warnings,
      fieldDiffs,
      attachments,
    };
  },
};

export const storyReviewHandler: WriteActionHandler<StoryReviewWriteInput> = {
  action: "story.review",
  validateInput(input) {
    checkId(input.entity_id);
    if (!["pass", "revert", "clarify", "reject"].includes(input.result)) {
      throw new CliError(
        "VALIDATION_ERROR",
        "评审结果 result 必须为 pass、revert、clarify 或 reject 之一",
      );
    }
    if (input.result === "reject") {
      if (!input.closed_reason || input.closed_reason.trim().length === 0) {
        throw new CliError(
          "VALIDATION_ERROR",
          "评审结果为 reject 时必须指定关闭原因 closed_reason",
        );
      }
      if (input.closed_reason.trim() === "duplicate") {
        if (input.duplicate_story === undefined) {
          throw new CliError(
            "VALIDATION_ERROR",
            "关闭原因为 duplicate 时必须指定重复需求编号 duplicate_story",
          );
        }
        checkId(input.duplicate_story);
      }
    }
    if (input.result === "clarify" && (!input.comment || input.comment.trim().length === 0)) {
      throw new CliError("EMPTY_INPUT", "评审结果为 clarify 时必须在备注中说明待明确事项");
    }
    if (input.duplicate_story !== undefined) checkId(input.duplicate_story);
    if (input.reviewed_date !== undefined && input.reviewed_date.trim().length > 0) {
      assertValidCalendarDate(input.reviewed_date.trim(), "评审日期 reviewed_date");
    }
  },
  async prepare(input, ctx) {
    const entityId = checkId(input.entity_id);
    const { detail, probed } = await fetchDetailAndProbe(
      ctx,
      "story",
      entityId,
      "story.review",
      "story",
      "review",
      undefined,
      {
        checkExtraState: (d) => {
          if (d.status === "draft" && input.result === "revert") {
            throw new CliError(
              "STATE_CONFLICT",
              "草稿状态的需求不存在历史变更版本，不允许执行撤销变更（revert）评审结果",
              { current_status: d.status, result: input.result },
            );
          }
        },
      },
    );
    const csrfTokens = extractFormCsrfTokens(probed.html, { action: "review" });

    assertOptionAllowed(probed.probe, "result", input.result, "评审结果 result");
    const closedReason = input.closed_reason?.trim() ?? "";
    if (closedReason) {
      assertOptionAllowed(probed.probe, "closedReason", closedReason, "关闭原因 closedReason");
    }

    const assignedTo =
      input.assigned_to?.trim() ||
      resolveDefaultFieldString(probed.probe, "assignedTo") ||
      detail.assigned_to?.account ||
      "";
    if (assignedTo) {
      assertOptionAllowed(probed.probe, "assignedTo", assignedTo, "指派人 assignedTo");
    }

    const reviewedDate =
      input.reviewed_date?.trim() || resolveStableDateField(probed.probe, "reviewedDate");
    const targetStatus = resolveStoryReviewTargetStatus(input.result);

    const payload: WritePayloadMap = {
      reviewedDate,
      result: input.result,
      ...(closedReason ? { closedReason } : {}),
      ...(input.duplicate_story !== undefined
        ? { duplicateStory: String(checkId(input.duplicate_story)) }
        : {}),
      ...(assignedTo ? { assignedTo } : {}),
      ...(input.reviewed_by && input.reviewed_by.length > 0
        ? { "reviewedBy[]": input.reviewed_by.map((s) => s.trim()).filter(Boolean) }
        : {}),
      comment: input.comment?.trim() ?? "",
    };

    return {
      entityId,
      title: detail.title,
      detail,
      formProbe: probed.probe,
      csrfTokens,
      refererPath: probed.path,
      endpoint: resolveSafeEndpoint(
        probed.probe.form_action,
        `/story-review-${entityId}.json`,
        ctx.config.base_url,
      ),
      payload,
      warnings: collectUnknownRequiredWarnings(probed.probe),
      fieldDiffs: [{ field: "status", before: detail.status, after: targetStatus }],
      attachments: await prepareAttachments(undefined),
    };
  },
};

export const storyCloseHandler: WriteActionHandler<StoryCloseWriteInput> = {
  action: "story.close",
  validateInput(input) {
    checkId(input.entity_id);
    if (input.closed_reason.trim().length === 0) {
      throw new CliError("VALIDATION_ERROR", "关闭需求必须指定关闭原因 closed_reason");
    }
    if (input.closed_reason.trim() === "duplicate") {
      if (input.duplicate_story === undefined) {
        throw new CliError(
          "VALIDATION_ERROR",
          "关闭原因为 duplicate 时必须指定重复需求编号 duplicate_story",
        );
      }
      checkId(input.duplicate_story);
    } else if (input.duplicate_story !== undefined) {
      checkId(input.duplicate_story);
    }
  },
  async prepare(input, ctx) {
    const entityId = checkId(input.entity_id);
    const { detail, probed } = await fetchDetailAndProbe(
      ctx,
      "story",
      entityId,
      "story.close",
      "story",
      "close",
    );
    const csrfTokens = extractFormCsrfTokens(probed.html, { action: "close" });

    const closedReason = input.closed_reason.trim();
    assertOptionAllowed(probed.probe, "closedReason", closedReason, "关闭原因 closedReason");

    const payload: WritePayloadMap = {
      closedReason,
      ...(input.duplicate_story !== undefined
        ? { duplicateStory: String(checkId(input.duplicate_story)) }
        : {}),
      comment: input.comment?.trim() ?? "",
    };

    return {
      entityId,
      title: detail.title,
      detail,
      formProbe: probed.probe,
      csrfTokens,
      refererPath: probed.path,
      endpoint: resolveSafeEndpoint(
        probed.probe.form_action,
        `/story-close-${entityId}.json`,
        ctx.config.base_url,
      ),
      payload,
      warnings: collectUnknownRequiredWarnings(probed.probe),
      fieldDiffs: [{ field: "status", before: detail.status, after: "closed" }],
      attachments: await prepareAttachments(undefined),
    };
  },
};
