import { CliError } from "@ztcli/domain";
import {
  checkId,
  checkKind,
  extractFormCsrfTokens,
  type FormProbe,
  parseDetail,
} from "@ztcli/protocol-read";
import { getBaseUrlOrigin, normalizeBaseUrl, stripBasePath } from "@ztcli/security";
import { prepareAttachments } from "../attachments.js";
import {
  assertWriteEntityScope,
  hasConfiguredWriteScope,
  validateMailtoAccounts,
} from "../guard.js";
import type { WriteActionHandler } from "../handler.js";
import { resolveSafeEndpoint, type WritePayloadMap } from "../transport.js";
import type {
  BugResolveWriteInput,
  CommentWriteInput,
  EffortAddWriteInput,
  TaskEstimateWriteInput,
  TaskFinishWriteInput,
  TaskStartWriteInput,
} from "../types.js";
import {
  assertOptionAllowed,
  assertValidCalendarDate,
  assertValidNumber,
  collectUnknownRequiredWarnings,
  fetchDetailAndProbe,
  findField,
  resolveDefaultFieldString,
  resolveStableDateField,
} from "./helpers.js";

function resolveEffortArraySuffix(formProbe: FormProbe): string {
  for (const field of formProbe.fields) {
    const indexed = /^(?:id|dates|consumed|work)\[(\d+)\]$/.exec(field.name);
    if (indexed?.[1]) return `[${indexed[1]}]`;
  }
  return "[]";
}

function hasEffortField(formProbe: FormProbe, baseName: string): boolean {
  return formProbe.fields.some(
    (field) => field.name === baseName || field.name.startsWith(`${baseName}[`),
  );
}

export const commentHandler: WriteActionHandler<CommentWriteInput> = {
  action: "comment",
  validateInput(input) {
    if ("attachments" in input) {
      throw new CliError(
        "CAPABILITY_UNSUPPORTED",
        "评论不支持附件，任务或缺陷请另用 file upload 上传",
      );
    }
    checkKind(input.entity_type);
    checkId(input.entity_id);
    if (input.comment.trim().length === 0) {
      throw new CliError("EMPTY_INPUT", "评论内容不能为空");
    }
  },
  async prepare(input, ctx) {
    const entityId = checkId(input.entity_id);
    let title = `${input.entity_type} #${entityId}`;
    let detail: ReturnType<typeof parseDetail> | undefined;

    if (hasConfiguredWriteScope(ctx.config)) {
      const rawDetail = await ctx.reader.detail(input.entity_type, entityId);
      detail = parseDetail(input.entity_type, rawDetail, entityId);
      assertWriteEntityScope(ctx.config, input.entity_type, detail);
      title = detail.title;
    }

    const probed = await ctx.reader.probeRawHtml(input.entity_type, "view", entityId);
    const formProbe = probed.probe;
    const comment = findField(formProbe, "comment");
    if (!comment || comment.disabled || comment.type === "hidden") {
      throw new CliError(
        "CAPABILITY_UNSUPPORTED",
        "详情页未提供可用的评论表单，请在网页确认评论权限",
      );
    }
    const origin = getBaseUrlOrigin(ctx.config.base_url);
    const action = URL.parse(
      formProbe.form_action ?? "",
      `${normalizeBaseUrl(ctx.config.base_url)}/`,
    );
    const target = `/action-comment-${input.entity_type}-${entityId}`;
    const actionRelPath = action ? stripBasePath(action.pathname, ctx.config.base_url) : "";
    if (
      !action ||
      action.origin !== origin ||
      action.username ||
      action.password ||
      (actionRelPath !== `${target}.html` && actionRelPath !== `${target}.json`)
    ) {
      throw new CliError("PROTOCOL_PARSE_ERROR", "评论表单与当前单据不匹配");
    }

    const mailto = validateMailtoAccounts(input.mailto);
    const payload: WritePayloadMap = {
      comment: input.comment,
      ...(mailto.length > 0 ? { "mailto[]": mailto } : {}),
    };

    return {
      entityId,
      title,
      detail,
      formProbe,
      csrfTokens: extractFormCsrfTokens(probed.html, { action: "view" }),
      refererPath: probed.path,
      endpoint: `${target}.json`,
      payload,
      warnings: collectUnknownRequiredWarnings(formProbe),
      attachments: await prepareAttachments(undefined),
    };
  },
};

export const taskStartHandler: WriteActionHandler<TaskStartWriteInput> = {
  action: "task.start",
  validateInput(input) {
    checkId(input.entity_id);
    if (input.consumed !== undefined) assertValidNumber(input.consumed, "consumed", 0);
    assertValidNumber(input.left, "left", 0);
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
      "task.start",
      "task",
      "start",
    );
    const csrfTokens = extractFormCsrfTokens(probed.html, { action: "start" });

    const consumed = input.consumed ?? detail.consumed;
    const realStarted =
      input.real_started?.trim() || resolveStableDateField(probed.probe, "realStarted");
    const warnings = [...collectUnknownRequiredWarnings(probed.probe)];
    if (input.left === 0) {
      warnings.push("开始任务时剩余工时 left=0，请确认是否符合预期");
    }
    const payload: WritePayloadMap = {
      realStarted,
      consumed: String(consumed),
      left: String(input.left),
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
        `/task-start-${entityId}.json`,
        ctx.config.base_url,
      ),
      payload,
      warnings,
      attachments: await prepareAttachments(undefined),
    };
  },
};

export const effortAddHandler: WriteActionHandler<EffortAddWriteInput> = {
  action: "effort.add",
  validateInput(input) {
    if (input.entity_type !== "task" && input.entity_type !== "bug") {
      throw new CliError("INVALID_ARGUMENT", "effort.add 仅支持 task 或 bug");
    }
    checkId(input.entity_id);
    assertValidNumber(input.hours, "hours", 0, true);
    if (input.entity_type === "task") {
      if (input.left === undefined) {
        throw new CliError("VALIDATION_ERROR", "任务登记工时必须提供剩余工时 left");
      }
      assertValidNumber(input.left, "left", 0);
    } else if (input.left !== undefined) {
      assertValidNumber(input.left, "left", 0);
    }
    assertValidCalendarDate(input.date);
    if (input.work.trim().length === 0) {
      throw new CliError("EMPTY_INPUT", "工时工作内容不能为空");
    }
  },
  async prepare(input, ctx) {
    const entityId = checkId(input.entity_id);
    const { detail, probed } = await fetchDetailAndProbe(
      ctx,
      input.entity_type,
      entityId,
      "effort.add",
      "effort",
      "createForObject",
      input.entity_type,
      {
        mapProbeError: (error) => {
          if (
            error instanceof CliError &&
            (error.code === "NOT_FOUND" || error.code === "CAPABILITY_UNSUPPORTED")
          ) {
            if (input.entity_type === "task") {
              throw new CliError(
                "CAPABILITY_UNSUPPORTED",
                "当前禅道实例未提供企业版日志工时表单，任务工时登记请改用 task estimate 命令",
                {
                  entity_type: input.entity_type,
                  suggested_action: "task.estimate",
                  remediation: `请改用 ztcli task estimate ${entityId} --hours <小时> --left <剩余> --work "<内容>"`,
                },
              );
            }
            throw new CliError(
              "CAPABILITY_UNSUPPORTED",
              "当前禅道实例未提供企业版日志工时表单，不支持为缺陷登记日志工时",
              {
                entity_type: input.entity_type,
                remediation: `开源版禅道不支持缺陷日志工时，可改用 ztcli comment bug ${entityId} 添加工作记录`,
              },
            );
          }
          throw error;
        },
      },
    );

    const csrfTokens = extractFormCsrfTokens(probed.html, { action: "createForObject" });
    const suffix = resolveEffortArraySuffix(probed.probe);
    const idKey = `id${suffix}`;
    const datesKey = `dates${suffix}`;
    const consumedKey = `consumed${suffix}`;
    const leftKey = `left${suffix}`;
    const workKey = `work${suffix}`;
    const objectTypeKey = `objectType${suffix}`;
    const objectIdKey = `objectID${suffix}`;

    const formHasLeft = hasEffortField(probed.probe, "left");
    const shouldIncludeLeft =
      input.entity_type === "task" || (formHasLeft && input.left !== undefined);

    const warnings = [...collectUnknownRequiredWarnings(probed.probe)];
    if (input.entity_type === "task" && input.left === 0) {
      warnings.push("剩余工时 left=0 可能触发禅道自动将任务流转为已完成状态");
    }

    const idDefault = resolveDefaultFieldString(probed.probe, idKey) ?? "";
    const payload: WritePayloadMap = {
      [idKey]: [idDefault],
      [datesKey]: [input.date],
      [consumedKey]: [String(input.hours)],
      ...(shouldIncludeLeft && input.left !== undefined ? { [leftKey]: [String(input.left)] } : {}),
      [workKey]: [input.work],
      [objectTypeKey]: [input.entity_type],
      [objectIdKey]: [String(entityId)],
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
        `/effort-createForObject-${input.entity_type}-${entityId}.json`,
        ctx.config.base_url,
      ),
      payload,
      warnings,
      attachments: await prepareAttachments(undefined),
    };
  },
};

export const taskEstimateHandler: WriteActionHandler<TaskEstimateWriteInput> = {
  action: "task.estimate",
  validateInput(input) {
    checkId(input.entity_id);
    assertValidNumber(input.hours, "hours", 0, true);
    assertValidNumber(input.left, "left", 0);
    assertValidCalendarDate(input.date);
    if (input.work.trim().length === 0) {
      throw new CliError("EMPTY_INPUT", "工时工作内容不能为空");
    }
  },
  async prepare(input, ctx) {
    const entityId = checkId(input.entity_id);
    const { detail, probed } = await fetchDetailAndProbe(
      ctx,
      "task",
      entityId,
      "task.estimate",
      "task",
      "recordEstimate",
    );
    const csrfTokens = extractFormCsrfTokens(probed.html, { action: "recordEstimate" });

    const suffix = resolveEffortArraySuffix(probed.probe);
    const idKey = `id${suffix}`;
    const datesKey = `dates${suffix}`;
    const consumedKey = `consumed${suffix}`;
    const leftKey = `left${suffix}`;
    const workKey = `work${suffix}`;
    const idDefault = resolveDefaultFieldString(probed.probe, idKey) ?? "1";

    const warnings = [...collectUnknownRequiredWarnings(probed.probe)];
    if (input.left === 0) {
      warnings.push("剩余工时 left=0 可能触发禅道自动将任务流转为已完成状态");
    }

    const payload: WritePayloadMap = {
      [idKey]: [idDefault],
      [datesKey]: [input.date],
      [consumedKey]: [String(input.hours)],
      [leftKey]: [String(input.left)],
      [workKey]: [input.work],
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
        `/task-recordEstimate-${entityId}.json`,
        ctx.config.base_url,
      ),
      payload,
      warnings,
      attachments: await prepareAttachments(undefined),
    };
  },
};

export const taskFinishHandler: WriteActionHandler<TaskFinishWriteInput> = {
  action: "task.finish",
  validateInput(input) {
    checkId(input.entity_id);
    assertValidNumber(input.current_consumed, "current_consumed", 0);
  },
  async prepare(input, ctx) {
    const entityId = checkId(input.entity_id);
    const [{ detail, probed }, attachments] = await Promise.all([
      fetchDetailAndProbe(ctx, "task", entityId, "task.finish", "task", "finish"),
      prepareAttachments(input.attachments, { workspaceDir: ctx.workspaceDir }),
    ]);
    const csrfTokens = extractFormCsrfTokens(probed.html, { action: "finish" });

    const totalConsumed = Number((detail.consumed + input.current_consumed).toFixed(4));
    const assignedTo =
      input.assigned_to?.trim() ||
      resolveDefaultFieldString(probed.probe, "assignedTo") ||
      detail.opened_by?.account ||
      ctx.account;
    if (input.assigned_to !== undefined)
      assertOptionAllowed(probed.probe, "assignedTo", assignedTo, "指派人 assignedTo");
    const finishedDate = resolveStableDateField(probed.probe, "finishedDate");
    const mailto = validateMailtoAccounts(input.mailto);
    const hasMailtoField =
      findField(probed.probe, "mailto[]") !== undefined ||
      findField(probed.probe, "mailto") !== undefined;
    const warnings = [...collectUnknownRequiredWarnings(probed.probe)];
    if (mailto.length > 0 && !hasMailtoField) {
      warnings.push("当前任务完成表单未检测到抄送控件（mailto），服务端可能忽略抄送参数");
    }

    const hasCurrentConsumedField = findField(probed.probe, "currentConsumed") !== undefined;
    const hasConsumedField = findField(probed.probe, "consumed") !== undefined;
    const payload: WritePayloadMap = {
      ...(hasCurrentConsumedField || !hasConsumedField
        ? { currentConsumed: String(input.current_consumed) }
        : {}),
      consumed: String(totalConsumed),
      assignedTo,
      finishedDate,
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
        `/task-finish-${entityId}.json`,
        ctx.config.base_url,
      ),
      payload,
      warnings,
      attachments,
    };
  },
};

export const bugResolveHandler: WriteActionHandler<BugResolveWriteInput> = {
  action: "bug.resolve",
  validateInput(input) {
    checkId(input.entity_id);
    if (input.resolution.trim().length === 0) {
      throw new CliError("VALIDATION_ERROR", "解决方案 resolution 不能为空");
    }
    if (
      input.resolution === "fixed" &&
      (!input.resolved_build || input.resolved_build.trim().length === 0)
    ) {
      throw new CliError("VALIDATION_ERROR", "解决方案为 fixed 时必须指定解决版本 resolved_build");
    }
    if (input.resolution === "duplicate") {
      if (input.duplicate_bug === undefined) {
        throw new CliError("VALIDATION_ERROR", "解决方案为 duplicate 时必须指定 duplicate_bug");
      }
      checkId(input.duplicate_bug);
    } else if (input.duplicate_bug !== undefined) {
      checkId(input.duplicate_bug);
    }
  },
  async prepare(input, ctx) {
    const entityId = checkId(input.entity_id);
    const [{ detail, probed }, attachments] = await Promise.all([
      fetchDetailAndProbe(ctx, "bug", entityId, "bug.resolve", "bug", "resolve"),
      prepareAttachments(input.attachments, { workspaceDir: ctx.workspaceDir }),
    ]);
    const csrfTokens = extractFormCsrfTokens(probed.html, { action: "resolve" });

    assertOptionAllowed(probed.probe, "resolution", input.resolution, "解决方案 resolution");
    const resolvedBuildField = findField(probed.probe, "resolvedBuild");
    const resolvedBuildRequired =
      input.resolution === "fixed" || resolvedBuildField?.required === true;
    const resolvedBuild =
      input.resolved_build?.trim() ||
      resolveDefaultFieldString(probed.probe, "resolvedBuild") ||
      "";
    if (resolvedBuildRequired && resolvedBuild.length === 0) {
      throw new CliError(
        "VALIDATION_ERROR",
        "当前解决方案或表单配置要求必须指定解决版本 resolved_build",
      );
    }
    if (resolvedBuild.length > 0) {
      assertOptionAllowed(probed.probe, "resolvedBuild", resolvedBuild, "解决版本 resolvedBuild");
    }

    const assignedTo =
      input.assigned_to?.trim() ||
      resolveDefaultFieldString(probed.probe, "assignedTo") ||
      detail.opened_by?.account ||
      "";
    if (input.assigned_to !== undefined)
      assertOptionAllowed(probed.probe, "assignedTo", assignedTo, "指派人 assignedTo");
    const resolvedDate = resolveStableDateField(probed.probe, "resolvedDate");
    const mailto = validateMailtoAccounts(input.mailto);
    const hasMailtoField =
      findField(probed.probe, "mailto[]") !== undefined ||
      findField(probed.probe, "mailto") !== undefined;
    const warnings = [...collectUnknownRequiredWarnings(probed.probe)];
    if (mailto.length > 0 && !hasMailtoField) {
      warnings.push("当前缺陷解决表单未检测到抄送控件（mailto），服务端可能忽略抄送参数");
    }

    const payload: WritePayloadMap = {
      resolution: input.resolution,
      ...(resolvedBuild.length > 0 ? { resolvedBuild } : {}),
      resolvedDate,
      ...(input.duplicate_bug !== undefined
        ? { duplicateBug: String(checkId(input.duplicate_bug)) }
        : {}),
      ...(assignedTo.length > 0 ? { assignedTo } : {}),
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
        `/bug-resolve-${entityId}.json`,
        ctx.config.base_url,
      ),
      payload,
      warnings,
      attachments,
    };
  },
};
