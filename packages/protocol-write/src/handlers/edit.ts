import { CliError } from "@ztcli/domain";
import { checkId, extractFormCsrfTokens } from "@ztcli/protocol-read";
import { prepareAttachments } from "../attachments.js";
import { assertWriteProjectScope, validateMailtoAccounts } from "../guard.js";
import type { WriteActionHandler } from "../handler.js";
import {
  BUG_EDIT_ALLOWED_FIELDS,
  BUG_EDIT_FORBIDDEN_FIELDS,
  buildMergedEditPayload,
  TASK_EDIT_ALLOWED_FIELDS,
  TASK_EDIT_FORBIDDEN_FIELDS,
} from "../merge.js";
import { resolveSafeEndpoint } from "../transport.js";
import type { BugEditWriteInput, TaskEditWriteInput } from "../types.js";
import {
  assertMultiOptionAllowed,
  assertOptionAllowed,
  assertTaskDates,
  assertValidCalendarDate,
  assertValidIntRange,
  assertValidNumber,
  collectUnknownRequiredWarnings,
  fetchDetailAndProbe,
} from "./helpers.js";

const TASK_RICH_FIELDS = new Set(["desc"]);
const BUG_RICH_FIELDS = new Set(["steps"]);

function hasAnyTaskEditChange(input: TaskEditWriteInput): boolean {
  return (
    input.name !== undefined ||
    input.desc !== undefined ||
    input.type !== undefined ||
    input.pri !== undefined ||
    input.estimate !== undefined ||
    input.consumed !== undefined ||
    input.left !== undefined ||
    input.est_started !== undefined ||
    input.real_started !== undefined ||
    input.deadline !== undefined ||
    input.module_id !== undefined ||
    input.story_id !== undefined ||
    input.assigned_to !== undefined ||
    input.mailto !== undefined ||
    (input.comment !== undefined && input.comment.trim().length > 0) ||
    (input.attachments !== undefined && input.attachments.length > 0) ||
    (input.extra_fields !== undefined && Object.keys(input.extra_fields).length > 0)
  );
}

function hasAnyBugEditChange(input: BugEditWriteInput): boolean {
  return (
    input.title !== undefined ||
    input.steps !== undefined ||
    input.severity !== undefined ||
    input.pri !== undefined ||
    input.type !== undefined ||
    input.module_id !== undefined ||
    input.project_id !== undefined ||
    input.story_id !== undefined ||
    input.task_id !== undefined ||
    input.opened_build !== undefined ||
    input.assigned_to !== undefined ||
    input.deadline !== undefined ||
    input.os !== undefined ||
    input.browser !== undefined ||
    input.keywords !== undefined ||
    input.mailto !== undefined ||
    (input.comment !== undefined && input.comment.trim().length > 0) ||
    (input.attachments !== undefined && input.attachments.length > 0) ||
    (input.extra_fields !== undefined && Object.keys(input.extra_fields).length > 0)
  );
}

export const taskEditHandler: WriteActionHandler<TaskEditWriteInput> = {
  action: "task.edit",
  validateInput(input) {
    checkId(input.entity_id);
    if (!hasAnyTaskEditChange(input)) {
      throw new CliError("EMPTY_INPUT", "编辑任务至少需要指定一个待修改字段或附件");
    }
    if (input.name !== undefined && input.name.trim().length === 0) {
      throw new CliError("VALIDATION_ERROR", "任务名称 name 不能为空");
    }
    if (input.pri !== undefined) assertValidIntRange(input.pri, "pri", 1, 4);
    if (input.estimate !== undefined) assertValidNumber(input.estimate, "estimate", 0);
    if (input.consumed !== undefined) assertValidNumber(input.consumed, "consumed", 0);
    if (input.left !== undefined) assertValidNumber(input.left, "left", 0);
    if (input.real_started !== undefined && input.real_started.trim().length > 0) {
      assertValidCalendarDate(input.real_started.trim(), "实际开始日期 real_started");
    }
    if (input.module_id !== undefined && input.module_id !== 0) checkId(input.module_id);
    if (input.story_id !== undefined && input.story_id !== 0) checkId(input.story_id);
  },
  async prepare(input, ctx) {
    const entityId = checkId(input.entity_id);
    const [{ detail, probed }, attachments] = await Promise.all([
      fetchDetailAndProbe(ctx, "task", entityId, "task.edit", "task", "edit"),
      prepareAttachments(input.attachments, { workspaceDir: ctx.workspaceDir }),
    ]);
    const csrfTokens = extractFormCsrfTokens(probed.html, { action: "edit" });

    const mailto = input.mailto !== undefined ? validateMailtoAccounts(input.mailto) : undefined;

    const merged = buildMergedEditPayload({
      probe: probed.probe,
      allowedFields: TASK_EDIT_ALLOWED_FIELDS,
      markdownImages: ctx.markdownImages,
      forbiddenFields: TASK_EDIT_FORBIDDEN_FIELDS,
      richTextFields: TASK_RICH_FIELDS,
      updates: {
        ...(input.name !== undefined ? { name: input.name.trim() } : {}),
        ...(input.type !== undefined ? { type: input.type.trim() } : {}),
        ...(input.pri !== undefined ? { pri: String(input.pri) } : {}),
        ...(input.estimate !== undefined ? { estimate: String(input.estimate) } : {}),
        ...(input.consumed !== undefined ? { consumed: String(input.consumed) } : {}),
        ...(input.left !== undefined ? { left: String(input.left) } : {}),
        ...(input.est_started !== undefined ? { estStarted: input.est_started.trim() } : {}),
        ...(input.real_started !== undefined ? { realStarted: input.real_started.trim() } : {}),
        ...(input.deadline !== undefined ? { deadline: input.deadline.trim() } : {}),
        ...(input.module_id !== undefined ? { module: String(input.module_id) } : {}),
        ...(input.story_id !== undefined ? { story: String(input.story_id) } : {}),
        ...(input.assigned_to !== undefined ? { assignedTo: input.assigned_to.trim() } : {}),
        ...(mailto !== undefined ? { "mailto[]": mailto } : {}),
        ...(input.comment !== undefined ? { comment: input.comment } : {}),
      },
      richTextUpdates: {
        desc: {
          markdown: input.desc,
          mode: input.desc_mode ?? "append",
          format: input.body_format ?? "md",
        },
      },
      extraFields: input.extra_fields,
      optionValidator: (fieldName, value) => {
        if (["type", "pri", "assignedTo", "module", "story"].includes(fieldName)) {
          if (Array.isArray(value)) {
            assertMultiOptionAllowed(probed.probe, fieldName, value, fieldName);
          } else if (value.length > 0) {
            assertOptionAllowed(probed.probe, fieldName, value, fieldName);
          }
        }
      },
    });

    if (
      input.est_started !== undefined ||
      input.deadline !== undefined ||
      merged.fieldDiffs.some(({ field }) => field === "estStarted" || field === "deadline")
    ) {
      const start = String(merged.payload.estStarted ?? detail.est_started ?? "");
      const end = String(merged.payload.deadline ?? detail.deadline ?? "");
      assertTaskDates(
        !input.est_started && start === "0000-00-00" && merged.baseline.estStarted === start
          ? ""
          : start,
        !input.deadline && end === "0000-00-00" && merged.baseline.deadline === end ? "" : end,
      );
    }

    const warnings = [...collectUnknownRequiredWarnings(probed.probe), ...merged.warnings];
    if (merged.fieldDiffs.length === 0 && attachments.items.length === 0) {
      warnings.push("未检测到任何与当前表单基线不同的字段变更");
    }

    return {
      entityId,
      title: input.name?.trim() || detail.title,
      detail,
      formProbe: probed.probe,
      csrfTokens,
      refererPath: probed.path,
      endpoint: resolveSafeEndpoint(
        probed.probe.form_action,
        `/task-edit-${entityId}.json`,
        ctx.config.base_url,
      ),
      payload: merged.payload,
      warnings,
      fieldDiffs: merged.fieldDiffs,
      attachments,
    };
  },
};

export const bugEditHandler: WriteActionHandler<BugEditWriteInput> = {
  action: "bug.edit",
  validateInput(input) {
    checkId(input.entity_id);
    if (!hasAnyBugEditChange(input)) {
      throw new CliError("EMPTY_INPUT", "编辑缺陷至少需要指定一个待修改字段或附件");
    }
    if (input.title !== undefined && input.title.trim().length === 0) {
      throw new CliError("VALIDATION_ERROR", "缺陷标题 title 不能为空");
    }
    if (input.severity !== undefined) assertValidIntRange(input.severity, "severity", 1, 4);
    if (input.pri !== undefined) assertValidIntRange(input.pri, "pri", 1, 4);
    if (input.deadline !== undefined && input.deadline.trim().length > 0) {
      assertValidCalendarDate(input.deadline.trim(), "截止日期 deadline");
    }
    if (input.module_id !== undefined && input.module_id !== 0) checkId(input.module_id);
    if (input.project_id !== undefined && input.project_id !== 0) checkId(input.project_id);
    if (input.story_id !== undefined && input.story_id !== 0) checkId(input.story_id);
    if (input.task_id !== undefined && input.task_id !== 0) checkId(input.task_id);
  },
  async prepare(input, ctx) {
    const entityId = checkId(input.entity_id);
    const [{ detail, probed }, attachments] = await Promise.all([
      fetchDetailAndProbe(ctx, "bug", entityId, "bug.edit", "bug", "edit", undefined, {
        checkExtraScope: () => {
          if (input.project_id !== undefined && input.project_id > 0) {
            assertWriteProjectScope(ctx.config, input.project_id);
          }
        },
      }),
      prepareAttachments(input.attachments, { workspaceDir: ctx.workspaceDir }),
    ]);
    const csrfTokens = extractFormCsrfTokens(probed.html, { action: "edit" });

    const mailto = input.mailto !== undefined ? validateMailtoAccounts(input.mailto) : undefined;
    const openedBuild =
      input.opened_build !== undefined
        ? input.opened_build.map((s) => s.trim()).filter(Boolean)
        : undefined;
    if (openedBuild !== undefined && openedBuild.length === 0) {
      throw new CliError("VALIDATION_ERROR", "影响版本 opened_build 不能为空列表");
    }

    const merged = buildMergedEditPayload({
      probe: probed.probe,
      allowedFields: BUG_EDIT_ALLOWED_FIELDS,
      markdownImages: ctx.markdownImages,
      forbiddenFields: BUG_EDIT_FORBIDDEN_FIELDS,
      richTextFields: BUG_RICH_FIELDS,
      updates: {
        ...(input.title !== undefined ? { title: input.title.trim() } : {}),
        ...(input.severity !== undefined ? { severity: String(input.severity) } : {}),
        ...(input.pri !== undefined ? { pri: String(input.pri) } : {}),
        ...(input.type !== undefined ? { type: input.type.trim() } : {}),
        ...(input.module_id !== undefined ? { module: String(input.module_id) } : {}),
        ...(input.project_id !== undefined ? { project: String(input.project_id) } : {}),
        ...(input.story_id !== undefined ? { story: String(input.story_id) } : {}),
        ...(input.task_id !== undefined ? { task: String(input.task_id) } : {}),
        ...(openedBuild !== undefined ? { "openedBuild[]": openedBuild } : {}),
        ...(input.assigned_to !== undefined ? { assignedTo: input.assigned_to.trim() } : {}),
        ...(input.deadline !== undefined ? { deadline: input.deadline.trim() } : {}),
        ...(input.os !== undefined ? { os: input.os.trim() } : {}),
        ...(input.browser !== undefined ? { browser: input.browser.trim() } : {}),
        ...(input.keywords !== undefined ? { keywords: input.keywords.trim() } : {}),
        ...(mailto !== undefined ? { "mailto[]": mailto } : {}),
        ...(input.comment !== undefined ? { comment: input.comment } : {}),
      },
      richTextUpdates: {
        steps: {
          markdown: input.steps,
          mode: input.steps_mode ?? "append",
          format: input.body_format ?? "md",
        },
      },
      extraFields: input.extra_fields,
      optionValidator: (fieldName, value) => {
        const base = fieldName.replace(/\[\]$/, "");
        if (
          ["type", "pri", "severity", "assignedTo", "os", "browser", "openedBuild"].includes(base)
        ) {
          if (Array.isArray(value)) {
            assertMultiOptionAllowed(probed.probe, fieldName, value, fieldName);
          } else if (value.length > 0) {
            assertOptionAllowed(probed.probe, fieldName, value, fieldName);
          }
        }
      },
    });

    const warnings = [...collectUnknownRequiredWarnings(probed.probe), ...merged.warnings];
    if (merged.fieldDiffs.length === 0 && attachments.items.length === 0) {
      warnings.push("未检测到任何与当前表单基线不同的字段变更");
    }

    return {
      entityId,
      title: input.title?.trim() || detail.title,
      detail,
      formProbe: probed.probe,
      csrfTokens,
      refererPath: probed.path,
      endpoint: resolveSafeEndpoint(
        probed.probe.form_action,
        `/bug-edit-${entityId}.json`,
        ctx.config.base_url,
      ),
      payload: merged.payload,
      warnings,
      fieldDiffs: merged.fieldDiffs,
      attachments,
    };
  },
};
