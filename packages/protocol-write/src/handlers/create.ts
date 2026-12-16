import { CliError, checkSubtaskSplit, type Detail } from "@ztcli/domain";
import { checkId, extractFormCsrfTokens, parseDetail } from "@ztcli/protocol-read";
import { prepareAttachments } from "../attachments.js";
import {
  assertContainerWriteScope,
  assertWriteEntityScope,
  validateMailtoAccounts,
} from "../guard.js";
import type { WriteActionHandler } from "../handler.js";
import { compileMarkdownToSafeHtml, compilePlainTextToSafeHtml } from "../markdown-to-html.js";
import { resolveSafeEndpoint, type WritePayloadMap } from "../transport.js";
import type {
  BatchSummaryItem,
  BugCreateWriteInput,
  TaskBatchCreateWriteInput,
  TaskCreateWriteInput,
} from "../types.js";
import {
  assertMultiOptionAllowed,
  assertOptionAllowed,
  assertTaskDates,
  assertValidCalendarDate,
  assertValidIntRange,
  assertValidNumber,
  collectUnknownRequiredWarnings,
  findField,
  resolveDefaultFieldArray,
  resolveDefaultFieldString,
} from "./helpers.js";

function compileBodyText(
  text: string,
  format: "plain" | "md" = "md",
  images?: Map<string, string>,
): string {
  return format === "plain"
    ? compilePlainTextToSafeHtml(text)
    : compileMarkdownToSafeHtml(text, images);
}

function findBatchFieldName(
  fields: ReadonlyArray<{ name: string }>,
  baseName: string,
): string | null {
  const exactBracket = fields.find((f) => f.name === `${baseName}[]`);
  if (exactBracket) return exactBracket.name;
  const indexedPattern = new RegExp(`^${baseName}\\[\\d+\\]$`);
  const indexed = fields.find((f) => indexedPattern.test(f.name));
  if (indexed) return indexed.name;
  const exact = fields.find((f) => f.name === baseName);
  return exact ? exact.name : null;
}

export const bugCreateHandler: WriteActionHandler<BugCreateWriteInput> = {
  action: "bug.create",
  validateInput(input) {
    if (
      input.product_id === undefined &&
      input.from_task === undefined &&
      input.fallback_product_id === undefined
    ) {
      throw new CliError(
        "VALIDATION_ERROR",
        "创建缺陷必须指定 product_id 或通过 from_task 继承上下文",
      );
    }
    if (input.product_id !== undefined) checkId(input.product_id);
    if (input.fallback_product_id !== undefined) checkId(input.fallback_product_id);
    if (input.project_id !== undefined) checkId(input.project_id);
    if (input.module_id !== undefined && input.module_id !== 0) checkId(input.module_id);
    if (input.story_id !== undefined && input.story_id !== 0) checkId(input.story_id);
    if (input.task_id !== undefined && input.task_id !== 0) checkId(input.task_id);
    if (input.from_task !== undefined) checkId(input.from_task);
    if (input.branch !== undefined && (!Number.isInteger(input.branch) || input.branch < 0)) {
      throw new CliError("VALIDATION_ERROR", "分支编号 branch 必须为非负整数");
    }
    if (input.title.trim().length === 0) {
      throw new CliError("EMPTY_INPUT", "缺陷标题 title 不能为空");
    }
    if (input.severity !== undefined) assertValidIntRange(input.severity, "severity", 1, 4);
    if (input.pri !== undefined) assertValidIntRange(input.pri, "pri", 1, 4);
    if (input.deadline !== undefined && input.deadline.trim().length > 0) {
      assertValidCalendarDate(input.deadline.trim(), "截止日期 deadline");
    }
  },
  async prepare(input, ctx) {
    const inferredFields: Record<string, string> = {};
    let productId = input.product_id;
    let projectId = input.project_id;
    let moduleId = input.module_id;
    let storyId = input.story_id;
    let taskId = input.task_id;

    if (input.from_task !== undefined) {
      const fromTaskId = checkId(input.from_task);
      const rawTask = await ctx.reader.detail("task", fromTaskId);
      const taskDetail = parseDetail("task", rawTask, fromTaskId);
      if (productId === undefined && taskDetail.product?.id) {
        productId = taskDetail.product.id;
        inferredFields.product_id = `继承自任务 #${fromTaskId}（${productId}）`;
      }
      if (projectId === undefined && taskDetail.project?.id) {
        projectId = taskDetail.project.id;
        inferredFields.project_id = `继承自任务 #${fromTaskId}（${projectId}）`;
      }
      if (moduleId === undefined && taskDetail.module?.id) {
        moduleId = taskDetail.module.id;
        inferredFields.module_id = `继承自任务 #${fromTaskId}（${moduleId}）`;
      }
      if (storyId === undefined && taskDetail.story_id) {
        storyId = taskDetail.story_id;
        inferredFields.story_id = `继承自任务 #${fromTaskId}（${storyId}）`;
      }
      if (taskId === undefined) {
        taskId = fromTaskId;
        inferredFields.task_id = `关联来源任务 #${fromTaskId}`;
      }
    }

    if (productId === undefined && input.fallback_product_id !== undefined) {
      productId = checkId(input.fallback_product_id);
      inferredFields.product_id = `回退自配置默认产品（${productId}）`;
    }

    if (productId === undefined) {
      throw new CliError("VALIDATION_ERROR", "未能确定所属产品 product_id，请显式传入 --product");
    }

    assertContainerWriteScope(ctx.config, { productId, projectId: projectId ?? null });

    const branch = input.branch ?? 0;
    const [probed, attachments] = await Promise.all([
      ctx.reader.probeRawHtml("bug", "create", productId, {
        productId,
        branch,
        moduleId: moduleId && moduleId > 0 ? moduleId : undefined,
        projectId: projectId && projectId > 0 ? projectId : undefined,
        storyId: storyId && storyId > 0 ? storyId : undefined,
      }),
      prepareAttachments(input.attachments, { workspaceDir: ctx.workspaceDir }),
    ]);
    const csrfTokens = extractFormCsrfTokens(probed.html, { action: "create" });

    const openedBuild =
      input.opened_build && input.opened_build.length > 0
        ? input.opened_build.map((s) => s.trim()).filter(Boolean)
        : resolveDefaultFieldArray(probed.probe, "openedBuild[]");
    if (openedBuild.length === 0) {
      throw new CliError("VALIDATION_ERROR", "影响版本 opened_build 不能为空");
    }
    assertMultiOptionAllowed(probed.probe, "openedBuild[]", openedBuild, "影响版本 openedBuild");

    const bugType =
      input.type?.trim() || resolveDefaultFieldString(probed.probe, "type") || "codeerror";
    assertOptionAllowed(probed.probe, "type", bugType, "缺陷类型 type");

    const severity =
      input.severity !== undefined
        ? String(input.severity)
        : (resolveDefaultFieldString(probed.probe, "severity") ?? "3");
    assertOptionAllowed(probed.probe, "severity", severity, "严重程度 severity");

    const pri =
      input.pri !== undefined
        ? String(input.pri)
        : (resolveDefaultFieldString(probed.probe, "pri") ?? "3");
    assertOptionAllowed(probed.probe, "pri", pri, "优先级 pri");

    const assignedTo = input.assigned_to?.trim() ?? "";
    if (assignedTo) {
      assertOptionAllowed(probed.probe, "assignedTo", assignedTo, "指派人 assignedTo");
    }
    if (input.os?.trim()) {
      assertOptionAllowed(probed.probe, "os", input.os.trim(), "操作系统 os");
    }
    if (input.browser?.trim()) {
      assertOptionAllowed(probed.probe, "browser", input.browser.trim(), "浏览器 browser");
    }

    const mailto = validateMailtoAccounts(input.mailto);
    const stepsHtml =
      input.steps !== undefined
        ? compileBodyText(input.steps, input.body_format, ctx.markdownImages)
        : (resolveDefaultFieldString(probed.probe, "steps") ?? "");

    const title = input.title.trim();
    const resolvedModule =
      moduleId ?? Number(resolveDefaultFieldString(probed.probe, "module") ?? "0");
    const resolvedProject =
      projectId ?? Number(resolveDefaultFieldString(probed.probe, "project") ?? "0");

    if (projectId === undefined && Number.isFinite(resolvedProject) && resolvedProject > 0) {
      assertContainerWriteScope(ctx.config, { productId, projectId: resolvedProject });
    }

    const payload: WritePayloadMap = {
      product: String(productId),
      ...(findField(probed.probe, "branch") ? { branch: String(branch) } : {}),
      module: String(Number.isFinite(resolvedModule) ? resolvedModule : 0),
      ...(resolvedProject > 0 ? { project: String(resolvedProject) } : { project: "0" }),
      "openedBuild[]": openedBuild,
      assignedTo,
      deadline: input.deadline?.trim() ?? "",
      type: bugType,
      os: input.os?.trim() ?? "",
      browser: input.browser?.trim() ?? "",
      title,
      severity,
      pri,
      steps: stepsHtml,
      story: String(storyId ?? 0),
      task: String(taskId ?? 0),
      ...(mailto.length > 0 ? { "mailto[]": mailto } : {}),
      keywords: input.keywords?.trim() ?? "",
    };

    const fallbackEndpoint = `/bug-create-${productId}-${branch}-moduleID=${Number.isFinite(resolvedModule) ? resolvedModule : 0}.json`;
    return {
      entityId: null,
      title,
      containerId: productId,
      formProbe: probed.probe,
      csrfTokens,
      refererPath: probed.path,
      endpoint: resolveSafeEndpoint(
        probed.probe.form_action,
        fallbackEndpoint,
        ctx.config.base_url,
        String(payload.project),
      ),
      payload,
      warnings: collectUnknownRequiredWarnings(probed.probe),
      inferredFields: Object.keys(inferredFields).length > 0 ? inferredFields : undefined,
      attachments,
    };
  },
};

export const taskCreateHandler: WriteActionHandler<TaskCreateWriteInput> = {
  action: "task.create",
  validateInput(input) {
    if (
      input.project_id === undefined &&
      input.from_bug === undefined &&
      input.fallback_project_id === undefined
    ) {
      throw new CliError(
        "VALIDATION_ERROR",
        "创建任务必须指定 project_id 或通过 from_bug 继承上下文",
      );
    }
    if (input.project_id !== undefined) checkId(input.project_id);
    if (input.fallback_project_id !== undefined) checkId(input.fallback_project_id);
    if (input.story_id !== undefined && input.story_id !== 0) checkId(input.story_id);
    if (input.module_id !== undefined && input.module_id !== 0) checkId(input.module_id);
    if (input.from_bug !== undefined) checkId(input.from_bug);
    if (input.name.trim().length === 0) {
      throw new CliError("EMPTY_INPUT", "任务名称 name 不能为空");
    }
    if (input.pri !== undefined) assertValidIntRange(input.pri, "pri", 1, 4);
    if (input.estimate !== undefined) assertValidNumber(input.estimate, "estimate", 0);
    assertTaskDates(input.est_started, input.deadline);
  },
  async prepare(input, ctx) {
    const inferredFields: Record<string, string> = {};
    let projectId = input.project_id;
    let storyId = input.story_id;
    let moduleId = input.module_id;

    if (input.from_bug !== undefined) {
      const fromBugId = checkId(input.from_bug);
      const rawBug = await ctx.reader.detail("bug", fromBugId);
      const bugDetail = parseDetail("bug", rawBug, fromBugId);
      if (projectId === undefined && bugDetail.project?.id) {
        projectId = bugDetail.project.id;
        inferredFields.project_id = `继承自缺陷 #${fromBugId}（${projectId}）`;
      }
      if (storyId === undefined && bugDetail.story_id) {
        storyId = bugDetail.story_id;
        inferredFields.story_id = `继承自缺陷 #${fromBugId}（${storyId}）`;
      }
      if (moduleId === undefined && bugDetail.module?.id) {
        moduleId = bugDetail.module.id;
        inferredFields.module_id = `继承自缺陷 #${fromBugId}（${moduleId}）`;
      }
    }

    if (projectId === undefined && input.fallback_project_id !== undefined) {
      projectId = checkId(input.fallback_project_id);
      inferredFields.project_id = `回退自配置默认项目（${projectId}）`;
    }

    if (projectId === undefined) {
      throw new CliError("VALIDATION_ERROR", "未能确定所属项目 project_id，请显式传入 --project");
    }

    assertContainerWriteScope(ctx.config, { projectId });

    const [probed, attachments] = await Promise.all([
      ctx.reader.probeRawHtml("task", "create", projectId, {
        projectId,
        storyId: storyId && storyId > 0 ? storyId : undefined,
        moduleId: moduleId && moduleId > 0 ? moduleId : undefined,
      }),
      prepareAttachments(input.attachments, { workspaceDir: ctx.workspaceDir }),
    ]);
    const csrfTokens = extractFormCsrfTokens(probed.html, { action: "create" });

    const taskType =
      input.type?.trim() || resolveDefaultFieldString(probed.probe, "type") || "devel";
    assertOptionAllowed(probed.probe, "type", taskType, "任务类型 type");

    const pri =
      input.pri !== undefined
        ? String(input.pri)
        : (resolveDefaultFieldString(probed.probe, "pri") ?? "3");
    assertOptionAllowed(probed.probe, "pri", pri, "优先级 pri");

    const assignedTo = input.assigned_to?.trim() ?? "";
    const assignedFieldIsArray = findField(probed.probe, "assignedTo[]") !== undefined;
    if (assignedTo) {
      assertOptionAllowed(
        probed.probe,
        assignedFieldIsArray ? "assignedTo[]" : "assignedTo",
        assignedTo,
        "指派人 assignedTo",
      );
    }

    const mailto = validateMailtoAccounts(input.mailto);
    const descHtml =
      input.desc !== undefined
        ? compileBodyText(input.desc, input.body_format, ctx.markdownImages)
        : "";
    const name = input.name.trim();

    const resolvedModule =
      moduleId ?? Number(resolveDefaultFieldString(probed.probe, "module") ?? "0");
    const resolvedStory =
      storyId ?? Number(resolveDefaultFieldString(probed.probe, "story") ?? "0");

    const payload: WritePayloadMap = {
      project: String(projectId),
      module: String(Number.isFinite(resolvedModule) ? resolvedModule : 0),
      type: taskType,
      ...(assignedTo
        ? assignedFieldIsArray
          ? { "assignedTo[]": [assignedTo] }
          : { assignedTo }
        : assignedFieldIsArray
          ? { "assignedTo[]": [""] }
          : { assignedTo: "" }),
      story: String(Number.isFinite(resolvedStory) ? resolvedStory : 0),
      name,
      pri,
      estimate: String(input.estimate ?? 0),
      estStarted: input.est_started?.trim() ?? "",
      deadline: input.deadline?.trim() ?? "",
      desc: descHtml,
      ...(input.from_bug !== undefined ? { fromBug: String(input.from_bug) } : {}),
      ...(mailto.length > 0 ? { "mailto[]": mailto } : {}),
      after: "toTaskList",
    };

    const fallbackEndpoint = `/task-create-${projectId}-${Number.isFinite(resolvedStory) ? resolvedStory : 0}-${Number.isFinite(resolvedModule) ? resolvedModule : 0}.json`;
    return {
      entityId: null,
      title: name,
      containerId: projectId,
      formProbe: probed.probe,
      csrfTokens,
      refererPath: probed.path,
      endpoint: resolveSafeEndpoint(
        probed.probe.form_action,
        fallbackEndpoint,
        ctx.config.base_url,
      ),
      payload,
      warnings: collectUnknownRequiredWarnings(probed.probe),
      inferredFields: Object.keys(inferredFields).length > 0 ? inferredFields : undefined,
      attachments,
    };
  },
};

export const taskBatchCreateHandler: WriteActionHandler<TaskBatchCreateWriteInput> = {
  action: "task.batchCreate",
  validateInput(input) {
    if (input.project_id === undefined && input.parent_id === undefined) {
      throw new CliError("VALIDATION_ERROR", "批量创建任务必须提供 project_id 或 parent_id");
    }
    if (input.project_id !== undefined) checkId(input.project_id);
    if (input.parent_id !== undefined) checkId(input.parent_id);
    if (input.story_id !== undefined && input.story_id !== 0) checkId(input.story_id);
    if (input.module_id !== undefined && input.module_id !== 0) checkId(input.module_id);
    if (!Array.isArray(input.items) || input.items.length === 0) {
      throw new CliError("EMPTY_INPUT", "批量创建至少需要提供 1 条子任务定义");
    }
    for (let i = 0; i < input.items.length; i++) {
      const item = input.items[i];
      if (!item || item.name.trim().length === 0) {
        throw new CliError("VALIDATION_ERROR", `第 ${i + 1} 条任务名称不能为空`);
      }
      if (item.estimate !== undefined) assertValidNumber(item.estimate, `items[${i}].estimate`, 0);
      if (item.pri !== undefined) assertValidIntRange(item.pri, `items[${i}].pri`, 1, 4);
      assertTaskDates(item.est_started, item.deadline, `第 ${i + 1} 条任务的`);
    }
  },
  async prepare(input, ctx) {
    const inferredFields: Record<string, string> = {};
    let parentDetail: Detail | undefined;
    let projectId = input.project_id;
    let storyId = input.story_id;
    let moduleId = input.module_id;
    const warnings: string[] = [];

    if (input.parent_id !== undefined) {
      const parentId = checkId(input.parent_id);
      const rawParent = await ctx.reader.detail("task", parentId);
      parentDetail = parseDetail("task", rawParent, parentId);
      assertWriteEntityScope(ctx.config, "task", parentDetail);
      if (!parentDetail.project) {
        throw new CliError("PROTOCOL_PARSE_ERROR", "无法核实父任务所属项目");
      }
      if (projectId !== undefined && projectId !== parentDetail.project.id) {
        throw new CliError("VALIDATION_ERROR", "指定项目与父任务所属项目不一致");
      }

      const splitCheck = checkSubtaskSplit(parentDetail);
      if (!splitCheck.ok) {
        throw new CliError("STATE_CONFLICT", splitCheck.reason, splitCheck.details);
      }

      if (splitCheck.isFirstSplit) {
        warnings.push(
          `首次对普通任务 #${parentId} 拆分子任务，提交后禅道将把该任务转为父任务并按子任务汇总工时与状态`,
        );
      }

      if (projectId === undefined) {
        projectId = parentDetail.project.id;
        inferredFields.project_id = `继承自父任务 #${parentId}（${projectId}）`;
      }
      if (storyId === undefined && parentDetail.story_id) {
        storyId = parentDetail.story_id;
        inferredFields.story_id = `继承自父任务 #${parentId}（${storyId}）`;
      }
      if (moduleId === undefined && parentDetail.module?.id) {
        moduleId = parentDetail.module.id;
        inferredFields.module_id = `继承自父任务 #${parentId}（${moduleId}）`;
      }

      const subtaskTotalEstimate = input.items.reduce((sum, item) => sum + (item.estimate ?? 0), 0);
      if (
        parentDetail.estimate > 0 &&
        Math.abs(subtaskTotalEstimate - parentDetail.estimate) > 0.001
      ) {
        warnings.push(
          `子任务预计工时合计（${subtaskTotalEstimate}h）与原父任务预计工时（${parentDetail.estimate}h）不一致`,
        );
      }
    }

    if (projectId === undefined) {
      throw new CliError("VALIDATION_ERROR", "未能确定所属项目 project_id，请显式传入 --project");
    }

    assertContainerWriteScope(ctx.config, {
      productId: parentDetail?.product?.id ?? null,
      projectId,
    });

    let probed: Awaited<ReturnType<typeof ctx.reader.probeRawHtml>>;
    try {
      probed = await ctx.reader.probeRawHtml("task", "batchCreate", projectId, {
        projectId,
        storyId: storyId && storyId > 0 ? storyId : undefined,
        moduleId: moduleId && moduleId > 0 ? moduleId : undefined,
        parentId: input.parent_id,
      });
    } catch (error) {
      if (error instanceof CliError && error.code === "NOT_FOUND") {
        throw new CliError(
          "CAPABILITY_UNSUPPORTED",
          "当前禅道实例不支持批量创建子任务接口（task-batchCreate 返回 404），请改用 task create 平级创建任务",
          { suggested_action: "task.create" },
        );
      }
      throw error;
    }

    warnings.push(...collectUnknownRequiredWarnings(probed.probe));
    const csrfTokens = extractFormCsrfTokens(probed.html, { action: "batchCreate" });

    const payload: WritePayloadMap = {};
    const batchSummary: BatchSummaryItem[] = [];
    const taskNames = new Set<string>();
    const typeFieldName = findBatchFieldName(probed.probe.fields, "type");
    const assignedFieldName = findBatchFieldName(probed.probe.fields, "assignedTo");
    const defaultType =
      (typeFieldName ? resolveDefaultFieldString(probed.probe, typeFieldName) : null) ?? "devel";

    for (let i = 0; i < input.items.length; i++) {
      const item = input.items[i];
      if (!item) continue;
      const itemName = item.name.trim();
      const itemType = item.type?.trim() || defaultType;
      if (typeFieldName) {
        assertOptionAllowed(probed.probe, typeFieldName, itemType, `第 ${i + 1} 条任务类型`);
      }
      const itemAssignee = item.assigned_to?.trim() ?? "";
      if (itemAssignee && assignedFieldName) {
        assertOptionAllowed(probed.probe, assignedFieldName, itemAssignee, `第 ${i + 1} 条指派人`);
      }
      const itemEstimate = item.estimate ?? 0;
      const itemPri = item.pri ?? 3;
      const itemModule = item.module_id ?? moduleId ?? 0;
      const itemStory = item.story_id ?? storyId ?? 0;
      if (itemType !== "affair") {
        const key = `${itemStory}:${itemName}`;
        if (taskNames.has(key)) {
          warnings.push(
            `第 ${i + 1} 条任务与前面的任务同名，且${itemStory ? "关联同一需求" : "均未关联需求"}。开源版 12.5.3 会拒绝提交，请修改名称。`,
          );
        }
        taskNames.add(key);
      }
      const itemDescHtml = item.desc !== undefined ? compileMarkdownToSafeHtml(item.desc) : "";

      payload[`module[${i}]`] = String(itemModule);
      payload[`story[${i}]`] = String(itemStory);
      payload[`name[${i}]`] = itemName;
      payload[`type[${i}]`] = itemType;
      payload[`assignedTo[${i}]`] = itemAssignee;
      payload[`estimate[${i}]`] = String(itemEstimate);
      payload[`estStarted[${i}]`] = item.est_started?.trim() ?? "";
      payload[`deadline[${i}]`] = item.deadline?.trim() ?? "";
      payload[`desc[${i}]`] = itemDescHtml;
      payload[`pri[${i}]`] = String(itemPri);
      if (input.parent_id !== undefined) {
        payload[`parent[${i}]`] = String(input.parent_id);
      }

      batchSummary.push({
        index: i + 1,
        title: itemName,
        type: itemType,
        estimate: itemEstimate,
        assigned_to: itemAssignee,
      });
    }

    const batchTitle =
      parentDetail !== undefined
        ? `拆分父任务 #${parentDetail.id}（${batchSummary.length} 条子任务）`
        : `批量创建任务（${batchSummary.length} 条）`;

    const fallbackEndpoint =
      input.parent_id !== undefined
        ? `/task-batchCreate-${projectId}-${storyId ?? 0}-${moduleId ?? 0}-${input.parent_id}.json`
        : `/task-batchCreate-${projectId}-${storyId ?? 0}.json`;

    return {
      entityId: input.parent_id ?? null,
      title: batchTitle,
      parentDetail,
      containerId: projectId,
      formProbe: probed.probe,
      csrfTokens,
      refererPath: probed.path,
      endpoint: resolveSafeEndpoint(
        probed.probe.form_action,
        fallbackEndpoint,
        ctx.config.base_url,
      ),
      payload,
      warnings,
      inferredFields: Object.keys(inferredFields).length > 0 ? inferredFields : undefined,
      batchSummary,
      attachments: await prepareAttachments(undefined),
    };
  },
};
