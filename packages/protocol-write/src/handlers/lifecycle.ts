import { CliError } from "@ztcli/domain";
import {
  checkId,
  checkKind,
  extractFormBaseline,
  extractFormCsrfTokens,
  parseDetail,
} from "@ztcli/protocol-read";
import { prepareAttachments } from "../attachments.js";
import { assertWriteEntityScope, hasConfiguredWriteScope } from "../guard.js";
import type { WriteActionHandler } from "../handler.js";
import { resolveSafeEndpoint, type WritePayloadMap } from "../transport.js";
import type {
  BugActivateWriteInput,
  BugCloseWriteInput,
  FileUploadWriteInput,
  TaskActivateWriteInput,
  TaskCancelWriteInput,
  TaskCloseWriteInput,
} from "../types.js";
import {
  assertMultiOptionAllowed,
  assertOptionAllowed,
  assertValidNumber,
  collectUnknownRequiredWarnings,
  fetchDetailAndProbe,
  resolveDefaultFieldArray,
  resolveDefaultFieldString,
} from "./helpers.js";

export const taskActivateHandler: WriteActionHandler<TaskActivateWriteInput> = {
  action: "task.activate",
  validateInput(input) {
    checkId(input.entity_id);
    if (input.comment.trim().length === 0) {
      throw new CliError("EMPTY_INPUT", "激活任务必须填写原因说明（comment）");
    }
    if (input.left !== undefined) {
      assertValidNumber(input.left, "left", 0);
    }
  },
  async prepare(input, ctx) {
    const entityId = checkId(input.entity_id);
    const { detail, probed } = await fetchDetailAndProbe(
      ctx,
      "task",
      entityId,
      "task.activate",
      "task",
      "activate",
    );
    const csrfTokens = extractFormCsrfTokens(probed.html, { action: "activate" });

    const assignedTo =
      input.assigned_to?.trim() ||
      resolveDefaultFieldString(probed.probe, "assignedTo") ||
      detail.assigned_to?.account ||
      ctx.account;
    if (assignedTo) {
      assertOptionAllowed(probed.probe, "assignedTo", assignedTo, "指派人 assignedTo");
    }

    const formLeftRaw = resolveDefaultFieldString(probed.probe, "left");
    const formLeftNum = formLeftRaw !== null ? Number(formLeftRaw) : Number.NaN;
    const left = input.left ?? (Number.isFinite(formLeftNum) && formLeftNum >= 0 ? formLeftNum : 1);

    const payload: WritePayloadMap = {
      assignedTo,
      left: String(left),
      comment: input.comment.trim(),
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
        `/task-activate-${entityId}.json`,
        ctx.config.base_url,
      ),
      payload,
      warnings: collectUnknownRequiredWarnings(probed.probe),
      fieldDiffs: [
        { field: "status", before: detail.status, after: "doing" },
        { field: "left", before: detail.left, after: left },
      ],
      attachments: await prepareAttachments(undefined),
    };
  },
};

export const taskCloseHandler: WriteActionHandler<TaskCloseWriteInput> = {
  action: "task.close",
  validateInput(input) {
    checkId(input.entity_id);
  },
  async prepare(input, ctx) {
    const entityId = checkId(input.entity_id);
    const { detail, probed } = await fetchDetailAndProbe(
      ctx,
      "task",
      entityId,
      "task.close",
      "task",
      "close",
    );
    const csrfTokens = extractFormCsrfTokens(probed.html, { action: "close" });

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
        `/task-close-${entityId}.json`,
        ctx.config.base_url,
      ),
      payload,
      warnings: collectUnknownRequiredWarnings(probed.probe),
      fieldDiffs: [{ field: "status", before: detail.status, after: "closed" }],
      attachments: await prepareAttachments(undefined),
    };
  },
};

export const taskCancelHandler: WriteActionHandler<TaskCancelWriteInput> = {
  action: "task.cancel",
  validateInput(input) {
    checkId(input.entity_id);
    if (input.comment.trim().length === 0) {
      throw new CliError("EMPTY_INPUT", "取消任务必须填写原因说明（comment）");
    }
  },
  async prepare(input, ctx) {
    const entityId = checkId(input.entity_id);
    const { detail, probed } = await fetchDetailAndProbe(
      ctx,
      "task",
      entityId,
      "task.cancel",
      "task",
      "cancel",
    );
    const csrfTokens = extractFormCsrfTokens(probed.html, { action: "cancel" });

    const payload: WritePayloadMap = {
      comment: input.comment.trim(),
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
        `/task-cancel-${entityId}.json`,
        ctx.config.base_url,
      ),
      payload,
      warnings: collectUnknownRequiredWarnings(probed.probe),
      fieldDiffs: [{ field: "status", before: detail.status, after: "cancel" }],
      attachments: await prepareAttachments(undefined),
    };
  },
};

export const bugCloseHandler: WriteActionHandler<BugCloseWriteInput> = {
  action: "bug.close",
  validateInput(input) {
    checkId(input.entity_id);
  },
  async prepare(input, ctx) {
    const entityId = checkId(input.entity_id);
    const { detail, probed } = await fetchDetailAndProbe(
      ctx,
      "bug",
      entityId,
      "bug.close",
      "bug",
      "close",
    );
    const csrfTokens = extractFormCsrfTokens(probed.html, { action: "close" });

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
        `/bug-close-${entityId}.json`,
        ctx.config.base_url,
      ),
      payload,
      warnings: collectUnknownRequiredWarnings(probed.probe),
      fieldDiffs: [{ field: "status", before: detail.status, after: "closed" }],
      attachments: await prepareAttachments(undefined),
    };
  },
};

export const bugActivateHandler: WriteActionHandler<BugActivateWriteInput> = {
  action: "bug.activate",
  validateInput(input) {
    checkId(input.entity_id);
    if (input.comment.trim().length === 0) {
      throw new CliError("EMPTY_INPUT", "激活缺陷必须填写原因说明（comment）");
    }
  },
  async prepare(input, ctx) {
    const entityId = checkId(input.entity_id);
    const [{ detail, probed }, attachments] = await Promise.all([
      fetchDetailAndProbe(ctx, "bug", entityId, "bug.activate", "bug", "activate"),
      prepareAttachments(input.attachments, { workspaceDir: ctx.workspaceDir }),
    ]);
    const csrfTokens = extractFormCsrfTokens(probed.html, { action: "activate" });

    const assignedTo =
      input.assigned_to?.trim() ||
      resolveDefaultFieldString(probed.probe, "assignedTo") ||
      detail.assigned_to?.account ||
      ctx.account;
    if (assignedTo) {
      assertOptionAllowed(probed.probe, "assignedTo", assignedTo, "指派人 assignedTo");
    }

    const openedBuild =
      input.opened_build && input.opened_build.length > 0
        ? input.opened_build.map((s) => s.trim()).filter(Boolean)
        : resolveDefaultFieldArray(probed.probe, "openedBuild[]");
    if (openedBuild.length > 0) {
      assertMultiOptionAllowed(probed.probe, "openedBuild[]", openedBuild, "影响版本 openedBuild");
    }

    const payload: WritePayloadMap = {
      assignedTo,
      ...(openedBuild.length > 0 ? { "openedBuild[]": openedBuild } : {}),
      comment: input.comment.trim(),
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
        `/bug-activate-${entityId}.json`,
        ctx.config.base_url,
      ),
      payload,
      warnings: collectUnknownRequiredWarnings(probed.probe),
      fieldDiffs: [{ field: "status", before: detail.status, after: "active" }],
      attachments,
    };
  },
};

export const fileUploadHandler: WriteActionHandler<FileUploadWriteInput> = {
  action: "file.upload",
  validateInput(input) {
    checkKind(input.entity_type);
    if ((input.entity_type as string) !== "task" && (input.entity_type as string) !== "bug") {
      throw new CliError(
        "CAPABILITY_UNSUPPORTED",
        "独立附件上传仅支持挂载到已有任务（task）或缺陷（bug）单据；需求或新建条目请使用对应写命令的 --attach 参数",
        { entity_type: input.entity_type },
      );
    }
    checkId(input.entity_id);
    if (!Array.isArray(input.files) || input.files.length === 0) {
      throw new CliError("EMPTY_INPUT", "请至少指定一个待上传的本地文件");
    }
  },
  async prepare(input, ctx) {
    if ((input.entity_type as string) !== "task" && (input.entity_type as string) !== "bug") {
      throw new CliError(
        "CAPABILITY_UNSUPPORTED",
        "独立附件上传仅支持挂载到已有任务（task）或缺陷（bug）单据；需求或新建条目请使用对应写命令的 --attach 参数",
      );
    }
    const entityId = checkId(input.entity_id);
    let title = `${input.entity_type} #${entityId}`;
    let detail: ReturnType<typeof parseDetail> | undefined;

    if (hasConfiguredWriteScope(ctx.config)) {
      const rawDetail = await ctx.reader.detail(input.entity_type, entityId);
      detail = parseDetail(input.entity_type, rawDetail, entityId);
      assertWriteEntityScope(ctx.config, input.entity_type, detail);
      title = detail.title;
    }

    const [probed, attachments] = await Promise.all([
      ctx.reader.probeRawHtml(input.entity_type, "edit", entityId),
      prepareAttachments(input.files, { workspaceDir: ctx.workspaceDir }),
    ]);
    const csrfTokens = extractFormCsrfTokens(probed.html, { action: "edit" });

    const baseline = extractFormBaseline(probed.probe);
    const payload: WritePayloadMap = {};
    for (const [k, v] of Object.entries(baseline)) {
      payload[k] = Array.isArray(v) ? [...v] : v;
    }
    if (!detail) {
      const formTitle = baseline.name ?? baseline.title;
      if (typeof formTitle === "string" && formTitle.trim()) {
        title = formTitle.trim();
      }
    }
    if (input.comment?.trim()) {
      payload.comment = input.comment.trim();
    }

    return {
      entityId,
      title,
      detail,
      formProbe: probed.probe,
      csrfTokens,
      refererPath: probed.path,
      endpoint: resolveSafeEndpoint(
        probed.probe.form_action,
        `/${input.entity_type}-edit-${entityId}.json`,
        ctx.config.base_url,
      ),
      payload,
      warnings: collectUnknownRequiredWarnings(probed.probe),
      attachments,
      forceMultipart: true,
      fileFieldName: "files[]",
    };
  },
};
