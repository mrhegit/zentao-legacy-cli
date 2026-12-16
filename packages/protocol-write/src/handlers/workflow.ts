import { CliError, checkStateTransition } from "@ztcli/domain";
import { checkId, extractFormCsrfTokens, parseDetail } from "@ztcli/protocol-read";
import { prepareAttachments } from "../attachments.js";
import { assertWriteEntityScope, validateMailtoAccounts } from "../guard.js";
import type { WriteActionHandler } from "../handler.js";
import { resolveSafeEndpoint, type WritePayloadMap } from "../transport.js";
import type {
  BugAssignWriteInput,
  BugConfirmWriteInput,
  TaskAssignWriteInput,
  TaskPauseWriteInput,
  TaskRestartWriteInput,
} from "../types.js";
import {
  assertOptionAllowed,
  assertValidCalendarDate,
  assertValidIntRange,
  assertValidNumber,
  collectUnknownRequiredWarnings,
  fetchDetailAndProbe,
  resolveDefaultFieldString,
  resolveStableDateField,
} from "./helpers.js";

export const taskAssignHandler: WriteActionHandler<TaskAssignWriteInput> = {
  action: "task.assign",
  validateInput(input) {
    checkId(input.entity_id);
    if (input.assigned_to.trim().length === 0) {
      throw new CliError("VALIDATION_ERROR", "指派目标账号 assigned_to 不能为空");
    }
    if (input.left !== undefined) {
      assertValidNumber(input.left, "left", 0);
    }
  },
  async prepare(input, ctx) {
    const entityId = checkId(input.entity_id);
    const rawDetail = await ctx.reader.detail("task", entityId);
    const detail = parseDetail("task", rawDetail, entityId);
    assertWriteEntityScope(ctx.config, "task", detail);

    const transition = checkStateTransition("task.assign", "task", detail);
    if (!transition.ok) {
      throw new CliError("STATE_CONFLICT", transition.reason, transition.details);
    }

    const projectId = detail.project?.id ?? 0;
    const probed = await ctx.reader.probeRawHtml("task", "assignTo", entityId, {
      projectId: projectId > 0 ? projectId : undefined,
    });
    const csrfTokens = extractFormCsrfTokens(probed.html, { action: "assignTo" });

    const assignedTo = input.assigned_to.trim();
    assertOptionAllowed(probed.probe, "assignedTo", assignedTo, "指派人 assignedTo");
    const mailto = validateMailtoAccounts(input.mailto);

    const formLeftRaw = resolveDefaultFieldString(probed.probe, "left");
    const formLeftNum = formLeftRaw !== null ? Number(formLeftRaw) : Number.NaN;
    const resolvedLeft =
      input.left ?? (Number.isFinite(formLeftNum) && formLeftNum >= 0 ? formLeftNum : detail.left);

    const warnings = [...collectUnknownRequiredWarnings(probed.probe)];
    if (resolvedLeft === 0) {
      warnings.push("指派任务时剩余工时 left=0，请确认是否符合预期");
    }

    const payload: WritePayloadMap = {
      assignedTo,
      left: String(resolvedLeft),
      ...(mailto.length > 0 ? { "mailto[]": mailto } : {}),
      ...(input.comment && input.comment.trim().length > 0 ? { comment: input.comment } : {}),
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
        `/task-assignTo-${projectId}-${entityId}.json`,
        ctx.config.base_url,
      ),
      payload,
      warnings,
      fieldDiffs: [
        {
          field: "assignedTo",
          before: detail.assigned_to?.account ?? null,
          after: assignedTo,
        },
        ...(resolvedLeft !== detail.left
          ? [{ field: "left", before: detail.left, after: resolvedLeft }]
          : []),
      ],
      attachments: await prepareAttachments(undefined),
    };
  },
};

export const bugAssignHandler: WriteActionHandler<BugAssignWriteInput> = {
  action: "bug.assign",
  validateInput(input) {
    checkId(input.entity_id);
    if (input.assigned_to.trim().length === 0) {
      throw new CliError("VALIDATION_ERROR", "指派目标账号 assigned_to 不能为空");
    }
  },
  async prepare(input, ctx) {
    const entityId = checkId(input.entity_id);
    const { detail, probed } = await fetchDetailAndProbe(
      ctx,
      "bug",
      entityId,
      "bug.assign",
      "bug",
      "assignTo",
    );
    const csrfTokens = extractFormCsrfTokens(probed.html, { action: "assignTo" });

    const assignedTo = input.assigned_to.trim();
    assertOptionAllowed(probed.probe, "assignedTo", assignedTo, "指派人 assignedTo");
    const mailto = validateMailtoAccounts(input.mailto);

    const payload: WritePayloadMap = {
      assignedTo,
      ...(mailto.length > 0 ? { "mailto[]": mailto } : {}),
      ...(input.comment && input.comment.trim().length > 0 ? { comment: input.comment } : {}),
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
        `/bug-assignTo-${entityId}.json`,
        ctx.config.base_url,
      ),
      payload,
      warnings: collectUnknownRequiredWarnings(probed.probe),
      fieldDiffs: [
        {
          field: "assignedTo",
          before: detail.assigned_to?.account ?? null,
          after: assignedTo,
        },
      ],
      attachments: await prepareAttachments(undefined),
    };
  },
};

export const bugConfirmHandler: WriteActionHandler<BugConfirmWriteInput> = {
  action: "bug.confirm",
  validateInput(input) {
    checkId(input.entity_id);
    if (input.pri !== undefined) assertValidIntRange(input.pri, "pri", 1, 4);
    if (input.deadline !== undefined && input.deadline.trim().length > 0) {
      assertValidCalendarDate(input.deadline.trim(), "截止日期 deadline");
    }
  },
  async prepare(input, ctx) {
    const entityId = checkId(input.entity_id);
    const { detail, probed } = await fetchDetailAndProbe(
      ctx,
      "bug",
      entityId,
      "bug.confirm",
      "bug",
      "confirmBug",
    );
    const csrfTokens = extractFormCsrfTokens(probed.html, { action: "confirmBug" });

    const assignedTo =
      input.assigned_to?.trim() ||
      resolveDefaultFieldString(probed.probe, "assignedTo") ||
      detail.assigned_to?.account ||
      ctx.account;
    if (assignedTo) {
      assertOptionAllowed(probed.probe, "assignedTo", assignedTo, "指派人 assignedTo");
    }
    const bugType = input.type?.trim() || resolveDefaultFieldString(probed.probe, "type") || "";
    if (bugType) {
      assertOptionAllowed(probed.probe, "type", bugType, "缺陷类型 type");
    }
    const pri =
      input.pri !== undefined
        ? String(input.pri)
        : (resolveDefaultFieldString(probed.probe, "pri") ??
          (detail.priority ? String(detail.priority) : ""));
    if (pri) {
      assertOptionAllowed(probed.probe, "pri", pri, "优先级 pri");
    }
    const mailto = validateMailtoAccounts(input.mailto);

    const payload: WritePayloadMap = {
      ...(assignedTo ? { assignedTo } : {}),
      ...(bugType ? { type: bugType } : {}),
      ...(pri ? { pri } : {}),
      ...(input.deadline?.trim() ? { deadline: input.deadline.trim() } : {}),
      ...(mailto.length > 0 ? { "mailto[]": mailto } : {}),
      ...(input.comment && input.comment.trim().length > 0 ? { comment: input.comment } : {}),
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
        `/bug-confirmBug-${entityId}.json`,
        ctx.config.base_url,
      ),
      payload,
      warnings: collectUnknownRequiredWarnings(probed.probe),
      fieldDiffs: [{ field: "confirmed", before: Boolean(detail.confirmed), after: true }],
      attachments: await prepareAttachments(undefined),
    };
  },
};

export const taskPauseHandler: WriteActionHandler<TaskPauseWriteInput> = {
  action: "task.pause",
  validateInput(input) {
    checkId(input.entity_id);
  },
  async prepare(input, ctx) {
    const entityId = checkId(input.entity_id);
    const { detail, probed } = await fetchDetailAndProbe(
      ctx,
      "task",
      entityId,
      "task.pause",
      "task",
      "pause",
    );
    const csrfTokens = extractFormCsrfTokens(probed.html, { action: "pause" });

    const payload: WritePayloadMap = {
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
        `/task-pause-${entityId}.json`,
        ctx.config.base_url,
      ),
      payload,
      warnings: collectUnknownRequiredWarnings(probed.probe),
      fieldDiffs: [{ field: "status", before: detail.status, after: "pause" }],
      attachments: await prepareAttachments(undefined),
    };
  },
};

export const taskRestartHandler: WriteActionHandler<TaskRestartWriteInput> = {
  action: "task.restart",
  validateInput(input) {
    checkId(input.entity_id);
    if (input.consumed !== undefined) assertValidNumber(input.consumed, "consumed", 0);
    if (input.left !== undefined) assertValidNumber(input.left, "left", 0);
    if (input.real_started !== undefined && input.real_started.trim().length > 0) {
      assertValidCalendarDate(input.real_started.trim(), "实际开始日期 real_started");
    }
  },
  async prepare(input, ctx) {
    const entityId = checkId(input.entity_id);
    const { detail, probed } = await fetchDetailAndProbe(
      ctx,
      "task",
      entityId,
      "task.restart",
      "task",
      "restart",
    );
    const csrfTokens = extractFormCsrfTokens(probed.html, { action: "restart" });

    const realStarted =
      input.real_started?.trim() || resolveStableDateField(probed.probe, "realStarted");
    const consumed = input.consumed ?? detail.consumed;
    const formLeftRaw = resolveDefaultFieldString(probed.probe, "left");
    const formLeftNum = formLeftRaw !== null ? Number(formLeftRaw) : Number.NaN;
    const left =
      input.left ?? (Number.isFinite(formLeftNum) && formLeftNum >= 0 ? formLeftNum : detail.left);

    const warnings = [...collectUnknownRequiredWarnings(probed.probe)];
    if (left === 0) {
      warnings.push("继续任务时剩余工时 left=0，请确认是否符合预期");
    }

    const payload: WritePayloadMap = {
      realStarted,
      consumed: String(consumed),
      left: String(left),
      ...(input.comment && input.comment.trim().length > 0 ? { comment: input.comment } : {}),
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
        `/task-restart-${entityId}.json`,
        ctx.config.base_url,
      ),
      payload,
      warnings,
      fieldDiffs: [{ field: "status", before: detail.status, after: "doing" }],
      attachments: await prepareAttachments(undefined),
    };
  },
};
