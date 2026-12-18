import { randomBytes } from "node:crypto";
import { realpath } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { CliError, type Summary, WRITE_ACTION_META } from "@ztcli/domain";
import { checkId, parseList, type Reader } from "@ztcli/protocol-read";
import { type Config, getBasePath } from "@ztcli/security";
import { loadPreparedAttachments, prepareAttachments } from "./attachments.js";
import { assertContainerWriteScope, assertWriteEnabled } from "./guard.js";
import type { PreparedActionPlan, WriteActionHandler } from "./handler.js";
import { resolveUidValue } from "./handlers/helpers.js";
import { getWriteActionHandler } from "./handlers/registry.js";
import { summarizeRichText } from "./merge.js";
import { sendWritePost, type WriteResponseInspection } from "./transport.js";
import type { ExecuteWriteOptions, WriteCommandInput, WriteResult } from "./types.js";

function unknownCreation(reason: string): never {
  throw new CliError(
    "WRITE_RESULT_UNKNOWN",
    "无法确认本次创建的编号，可能已有部分或全部记录保存，请先核对本人创建列表，勿重复提交",
    { reason, retryable: false, requires_human: true },
  );
}

async function resolveCreatedIds(
  reader: Reader,
  account: string,
  kind: WriteCommandInput["entity_type"],
  plan: PreparedActionPlan,
  beforeId: number,
  responseIds: number[],
): Promise<number[]> {
  const parentId = plan.parentDetail?.id ?? null;
  const expected = plan.batchSummary ?? [
    {
      title: plan.title,
      assigned_to: String(plan.payload.assignedTo ?? plan.payload["assignedTo[]"] ?? ""),
      estimate: Number(plan.payload.estimate),
    },
  ];
  const titles = new Set(expected.map((item) => item.title));
  const byTitle = new Map<string, Summary[]>();
  const seen = new Set<number>();
  // 首次拆分已有消耗的父任务时，禅道可能额外克隆一个继承原工时的子任务。
  const limit = Math.min(100, Math.max(20, expected.length + 1));
  try {
    for (let page = 1; ; page++) {
      const { items, total, pageSize, pageCount } = parseList(
        kind,
        await reader.list(kind, limit, page, "openedBy"),
        page,
      );
      if (!items.length) {
        if (
          (total !== null && seen.size < total) ||
          (pageCount !== undefined && page <= pageCount)
        ) {
          unknownCreation("readback_failed");
        }
        break;
      }
      const previous = seen.size;
      for (const row of items) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        if (row.id <= beforeId || row.deleted || row.opened_by?.account !== account) continue;
        const container = kind === "task" ? row.project : row.product;
        if (container?.id !== plan.containerId || !titles.has(row.title)) continue;
        if (kind === "task" && ((row.parent_id ?? null) !== parentId || row.consumed > 0)) continue;
        const matches = byTitle.get(row.title) ?? [];
        matches.push(row);
        byTitle.set(row.title, matches);
      }
      // 同账号可能同时新建其他单据，不能用本次提交的条数推断分页终点。
      if (seen.size === previous) unknownCreation("readback_failed");
      if (
        items.some((row) => row.id <= beforeId) ||
        (pageCount !== undefined && page >= pageCount) ||
        (total !== null && seen.size >= total) ||
        (pageCount === undefined && total === null && items.length < (pageSize ?? limit))
      )
        break;
    }
  } catch (error) {
    if (error instanceof CliError && error.code === "WRITE_RESULT_UNKNOWN") throw error;
    unknownCreation("readback_failed");
  }

  const ids = expected.map(({ title, assigned_to, estimate }, i) => {
    const story = Number(plan.batchSummary ? plan.payload[`story[${i}]`] : plan.payload.story);
    const matches = byTitle
      .get(title)
      ?.filter(
        (row) =>
          (row.assigned_to?.account ?? "") === assigned_to &&
          (kind !== "task" || (row.estimate === estimate && (row.story_id ?? 0) === story)),
      );
    if (matches?.length !== 1) unknownCreation("candidate_count");
    return matches[0].id;
  });
  const verified = new Set(ids);
  if (
    verified.size !== ids.length ||
    responseIds.some((id) => id !== parentId && !verified.has(id))
  ) {
    unknownCreation("conflicting_ids");
  }
  return ids;
}

// 统一写入执行入口：默认单步直写；传入 dryRun=true 时仅返回预检结果，不发写 POST、不落盘。
export async function executeWrite(
  config: Config,
  account: string,
  getSid: () => string,
  reader: Reader,
  input: WriteCommandInput,
  options?: ExecuteWriteOptions,
): Promise<WriteResult> {
  const handler = getWriteActionHandler(input.action) as WriteActionHandler;
  handler.validateInput(input);
  assertWriteEnabled(config);

  const imageSource = "image_source_file" in input ? input.image_source_file : undefined;
  const markdownImages = imageSource ? new Map<string, string>() : undefined;
  const plan = await handler.prepare(input, {
    config,
    account,
    reader,
    workspaceDir: options?.workspaceDir,
    markdownImages,
  });
  // 表单的隐藏字段可能与详情不同，按合并后的实际提交值核对范围。
  const { project, product } = plan.payload;
  assertContainerWriteScope(config, {
    projectId: project && project !== "0" ? checkId(project) : null,
    productId: product && product !== "0" ? checkId(product) : null,
  });
  const images =
    imageSource && markdownImages?.size
      ? await prepareAttachments(
          Array.from(markdownImages.keys(), (path) => ({ path })),
          {
            imageRoot: await realpath(
              dirname(resolve(options?.workspaceDir ?? process.cwd(), imageSource)),
            ),
            readContent: !options?.dryRun,
          },
        )
      : undefined;

  if (options?.dryRun) {
    return {
      dry_run: true,
      action: input.action,
      entity_type: input.entity_type,
      entity_id: plan.entityId,
      title: plan.title,
      endpoint: plan.endpoint,
      http_status: null,
      warnings: plan.warnings,
      payload: plan.payload,
      ...(images ? { inline_images: images.summaries } : {}),
      ...(plan.fieldDiffs && plan.fieldDiffs.length > 0 ? { field_diffs: plan.fieldDiffs } : {}),
      ...(plan.inferredFields ? { inferred_fields: plan.inferredFields } : {}),
      ...(plan.attachments.summaries.length > 0 ? { attachments: plan.attachments.summaries } : {}),
      ...(plan.batchSummary ? { batch_summary: plan.batchSummary } : {}),
    };
  }

  const loadedAttachments = await loadPreparedAttachments(plan.attachments.items);
  const attachmentSummaries = loadedAttachments.map(({ name, mime, bytes }) => ({
    name,
    mime,
    bytes: bytes.length,
  }));

  const lifecycleMode = WRITE_ACTION_META[input.action].mode;
  const creating = lifecycleMode === "create" || lifecycleMode === "batch_create";
  let beforeId = 0;
  if (creating) {
    // 创建成功的跳转也可能指向去重后的旧单。仅对创建操作读取提交前的最新编号。
    const kind = input.entity_type;
    const { items, page, total, pageCount } = parseList(
      kind,
      await reader.list(kind, 1, 1, "openedBy"),
    );
    if (
      (page !== undefined && page !== 1) ||
      (!items.length && ((total ?? 0) > 0 || (pageCount ?? 0) > 1))
    ) {
      throw new CliError(
        "PROTOCOL_INTEGRITY_ERROR",
        "本人创建列表首页异常，无法核实创建前的最新编号",
      );
    }
    beforeId = items.reduce((highest, item) => Math.max(highest, item.id), 0);
  }
  const uidValue = images ? randomBytes(8).toString("hex") : resolveUidValue(plan.formProbe);
  const sharedDispatcher =
    typeof reader.getSharedDispatcher === "function"
      ? await reader.getSharedDispatcher()
      : undefined;
  const post = {
    config,
    refererPath: plan.refererPath,
    getSid,
    ...(sharedDispatcher ? { dispatcher: sharedDispatcher } : {}),
  };
  let inspection: WriteResponseInspection;
  let createdIds: number[] = [];
  const uploaded: string[] = [];
  try {
    if (images && markdownImages && uidValue) {
      // 旧版按 uid 在主表单保存时绑定图片。编辑表单的原始隐藏值也必须一并替换。
      plan.payload.uid = uidValue;
      const field = { task: "desc", bug: "steps", story: "spec" }[input.entity_type];
      const tokens = Array.from(markdownImages.values());
      const files = await loadPreparedAttachments(images.items);
      for (const [index, file] of files.entries()) {
        const response = await sendWritePost({
          ...post,
          endpoint: `/file-ajaxUpload-${uidValue}.html?dir=image`,
          payload: {},
          fileFieldName: "imgFile",
          attachments: [file],
        });
        if (!response.uploadedUrl)
          throw new CliError("WRITE_RESULT_UNKNOWN", "无法确认图片上传结果");
        const src = getBasePath(config.base_url) + response.uploadedUrl;
        uploaded.push(src);
        plan.payload[field] = String(plan.payload[field]).replaceAll(tokens[index], src);
      }
      // 先替换完整正文再截取摘要，避免图片标记被截断且字节数与实际提交不符。
      if (input.action === "task.edit" || input.action === "bug.edit") {
        const diff = plan.fieldDiffs?.find((item) => item.field === field);
        if (diff) diff.after = summarizeRichText(plan.payload[field]);
      }
    }
    inspection = await sendWritePost({
      ...post,
      endpoint: plan.endpoint,
      payload: plan.payload,
      uidValue,
      csrfTokens: plan.csrfTokens,
      attachments: loadedAttachments,
      forceMultipart: plan.forceMultipart,
      fileFieldName: plan.fileFieldName,
      expectedEntityType: input.entity_type,
      expectedEntityId: creating ? undefined : (plan.entityId ?? undefined),
    });
    if (creating) {
      createdIds = await resolveCreatedIds(
        reader,
        account,
        input.entity_type,
        plan,
        beforeId,
        inspection.createdIds,
      );
    }
  } catch (error) {
    if (!images || !(error instanceof CliError)) throw error;
    if (
      !uploaded.length &&
      error.code !== "WRITE_RESULT_UNKNOWN" &&
      error.code !== "SECURITY_CROSS_ORIGIN_REDIRECT"
    )
      throw error;
    throw new CliError(
      error.code,
      `${error.message}。可能遗留未绑定的正文图片，请先核查，勿自动重试。`,
      {
        ...error.details,
        uploaded_images: uploaded,
        orphan_images_possible: true,
      },
    );
  }

  const createdId = lifecycleMode === "create" ? createdIds[0] : undefined;

  return {
    dry_run: false,
    action: input.action,
    entity_type: input.entity_type,
    entity_id: createdId ?? plan.entityId,
    title: plan.title,
    endpoint: plan.endpoint,
    http_status: inspection.httpStatus,
    ...(images ? { inline_images: images.summaries } : {}),
    warnings: plan.warnings,
    ...(plan.fieldDiffs && plan.fieldDiffs.length > 0 ? { field_diffs: plan.fieldDiffs } : {}),
    ...(plan.inferredFields ? { inferred_fields: plan.inferredFields } : {}),
    ...(attachmentSummaries.length > 0 ? { attachments: attachmentSummaries } : {}),
    ...(plan.batchSummary ? { batch_summary: plan.batchSummary } : {}),
    ...(createdId !== undefined ? { created_id: createdId } : {}),
    ...(lifecycleMode === "batch_create" ? { created_ids: createdIds } : {}),
    ...(lifecycleMode === "upload" && inspection.uploadedUrl
      ? { uploaded_url: inspection.uploadedUrl }
      : {}),
  };
}
