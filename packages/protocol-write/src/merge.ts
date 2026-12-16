import { CliError } from "@ztcli/domain";
import { extractFormBaseline, type FormProbe } from "@ztcli/protocol-read";
import { compileMarkdownToSafeHtml, compilePlainTextToSafeHtml } from "./markdown-to-html.js";
import type { WritePayloadMap } from "./transport.js";
import type { BodyFormat, FieldDiff, RichTextMode } from "./types.js";

export const TASK_EDIT_ALLOWED_FIELDS: ReadonlySet<string> = new Set([
  "name",
  "desc",
  "pri",
  "type",
  "module",
  "story",
  "estimate",
  "consumed",
  "left",
  "estStarted",
  "realStarted",
  "deadline",
  "assignedTo",
  "mailto",
  "mailto[]",
  "comment",
]);

export const TASK_EDIT_FORBIDDEN_FIELDS: ReadonlySet<string> = new Set([
  "project",
  "execution",
  "status",
  "parent",
  "openedBy",
  "openedDate",
  "finishedBy",
  "finishedDate",
  "canceledBy",
  "canceledDate",
  "closedBy",
  "closedDate",
  "closedReason",
  "mode",
  "fromBug",
]);

export const BUG_EDIT_ALLOWED_FIELDS: ReadonlySet<string> = new Set([
  "title",
  "steps",
  "severity",
  "pri",
  "type",
  "module",
  "project",
  "story",
  "task",
  "openedBuild",
  "openedBuild[]",
  "assignedTo",
  "deadline",
  "os",
  "browser",
  "keywords",
  "mailto",
  "mailto[]",
  "comment",
]);

export const BUG_EDIT_FORBIDDEN_FIELDS: ReadonlySet<string> = new Set([
  "product",
  "branch",
  "status",
  "confirmed",
  "openedBy",
  "openedDate",
  "resolvedBy",
  "resolution",
  "resolvedBuild",
  "resolvedDate",
  "duplicateBug",
  "closedBy",
  "closedDate",
]);

// 统一收口的扩展字段敏感名单：以下字段须经由结构化专用通道传入，禁止通过 extra_fields 绕过。
export const EXTRA_FIELDS_BLOCKED_SENSITIVE: ReadonlySet<string> = new Set([
  "desc",
  "steps",
  "mailto",
  "assignedto",
  "assigned_to",
  "project",
  "project_id",
  "openedbuild",
  "opened_build",
]);

export type RichTextMergeResult = {
  html: string;
  passthrough: boolean;
  warning?: string;
};

// 富文本字段局部合并：未改动时原样透传基线 HTML；append 仅编译新增段并追加；replace 显式替换。
export function mergeRichTextField(
  baselineHtml: string | string[] | undefined,
  incomingContent: string | undefined,
  mode: RichTextMode = "append",
  fieldLabel = "富文本字段",
  bodyFormat: BodyFormat = "md",
  images?: Map<string, string>,
): RichTextMergeResult | undefined {
  if (typeof baselineHtml !== "string") {
    if (incomingContent === undefined) return undefined;
    throw new CliError("VALIDATION_ERROR", `表单未提供可编辑的 ${fieldLabel} 字段，无法确认原文`, {
      field: fieldLabel,
    });
  }
  if (incomingContent === undefined) {
    return {
      html: baselineHtml,
      passthrough: true,
    };
  }
  const compiled =
    bodyFormat === "plain"
      ? compilePlainTextToSafeHtml(incomingContent)
      : compileMarkdownToSafeHtml(incomingContent, images);
  if (mode === "replace") {
    return {
      html: compiled,
      passthrough: false,
      warning: `字段 ${fieldLabel} 采用覆盖替换（replace）模式，将替换原有富文本内容`,
    };
  }
  const trimmedBase = baselineHtml.trim();
  const merged = trimmedBase.length > 0 ? `${trimmedBase}\n${compiled}` : compiled;
  return {
    html: merged,
    passthrough: false,
  };
}

export type MergeEditOptions = {
  markdownImages?: Map<string, string> | undefined;
  probe: FormProbe;
  allowedFields: ReadonlySet<string>;
  forbiddenFields: ReadonlySet<string>;
  richTextFields: ReadonlySet<string>;
  updates: Record<string, string | string[] | undefined>;
  richTextUpdates: Record<
    string,
    { markdown: string | undefined; mode: RichTextMode; format?: BodyFormat | undefined }
  >;
  extraFields?: Record<string, unknown> | undefined;
  optionValidator?: (fieldName: string, value: string | string[]) => void;
};

export type MergedEditResult = {
  baseline: Record<string, string | string[]>;
  payload: WritePayloadMap;
  fieldDiffs: FieldDiff[];
  warnings: string[];
};

function valuesEqual(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, idx) => item === b[idx]);
  }
  return a === b;
}

export function summarizeRichText(value: unknown): unknown {
  if (typeof value !== "string" || value.length <= 160) return value;
  return `${value.slice(0, 160)}... (共 ${Buffer.byteLength(value, "utf8")} 字节)`;
}

// 通用编辑合并引擎：以表单基线为基础，按字段名单校验后局部覆盖，防止全量 POST 误清空既有字段。
export function buildMergedEditPayload(options: MergeEditOptions): MergedEditResult {
  const { probe, allowedFields, forbiddenFields, richTextFields, updates, richTextUpdates } =
    options;

  const mergedUpdates: Record<string, string | string[] | undefined> = { ...updates };
  if (options.extraFields) {
    for (const [key, rawVal] of Object.entries(options.extraFields)) {
      const baseKey = key.replace(/\[\]$/, "");
      if (
        /\[.*\]/.test(key) ||
        EXTRA_FIELDS_BLOCKED_SENSITIVE.has(baseKey.toLowerCase()) ||
        richTextFields.has(key) ||
        richTextFields.has(baseKey)
      ) {
        throw new CliError(
          "POLICY_DENIED",
          `字段 "${key}" 必须通过结构化专用参数传入，禁止经由 extra_fields 提交`,
          { field: key, reason: "extra_fields_sensitive_forbidden" },
        );
      }
      if (forbiddenFields.has(key) || forbiddenFields.has(baseKey)) {
        throw new CliError(
          "POLICY_DENIED",
          `字段 "${key}" 属于受保护的系统或流程字段，禁止通过编辑接口直接修改`,
          { field: key, reason: "field_acl_forbidden" },
        );
      }
      if (!allowedFields.has(key) && !allowedFields.has(baseKey)) {
        throw new CliError("VALIDATION_ERROR", `字段 "${key}" 不在编辑允许字段白名单中`, {
          field: key,
        });
      }
      if (rawVal === undefined || rawVal === null) continue;
      if (mergedUpdates[key] === undefined) {
        mergedUpdates[key] = Array.isArray(rawVal)
          ? rawVal.map((item) => String(item))
          : String(rawVal);
      }
    }
  }

  const baseline = extractFormBaseline(probe);
  const payload: WritePayloadMap = { ...baseline };

  const fieldDiffs: FieldDiff[] = [];
  const warnings: string[] = [];

  // 1. 合并富文本字段
  for (const [fieldName, spec] of Object.entries(richTextUpdates)) {
    const baselineHtml = baseline[fieldName];
    const merged = mergeRichTextField(
      baselineHtml,
      spec.markdown,
      spec.mode,
      fieldName,
      spec.format ?? "md",
      options.markdownImages,
    );
    if (!merged) continue;
    payload[fieldName] = merged.html;

    if (!merged.passthrough) {
      if (merged.warning) warnings.push(merged.warning);
      if (!valuesEqual(baselineHtml, merged.html)) {
        let preview = merged.html;
        for (const token of options.markdownImages?.values() ?? []) {
          preview = preview.replaceAll(token, "[待上传图片]");
        }
        fieldDiffs.push({
          field: fieldName,
          before: summarizeRichText(baselineHtml),
          after: summarizeRichText(preview),
          ...(spec.mode === "replace" ? { risk_note: "覆写既有富文本内容" } : {}),
        });
      }
    }
  }

  // 2. 合并普通与多选字段
  for (const [fieldName, nextValue] of Object.entries(mergedUpdates)) {
    if (nextValue === undefined) continue;
    const baseKey = fieldName.replace(/\[\]$/, "");
    if (forbiddenFields.has(fieldName) || forbiddenFields.has(baseKey)) {
      throw new CliError(
        "POLICY_DENIED",
        `字段 "${fieldName}" 属于受保护的系统或流程字段，禁止通过编辑接口直接修改`,
        { field: fieldName, reason: "field_acl_forbidden" },
      );
    }
    if (richTextFields.has(fieldName) || richTextFields.has(baseKey)) {
      throw new CliError(
        "POLICY_DENIED",
        `字段 "${fieldName}" 为富文本字段，禁止通过普通更新通道直接写入`,
        { field: fieldName, reason: "rich_text_update_forbidden" },
      );
    }
    if (!allowedFields.has(fieldName) && !allowedFields.has(baseKey)) {
      throw new CliError("VALIDATION_ERROR", `字段 "${fieldName}" 不在编辑允许字段白名单中`, {
        field: fieldName,
      });
    }

    const targetKey = Object.hasOwn(baseline, fieldName)
      ? fieldName
      : Object.hasOwn(baseline, `${baseKey}[]`)
        ? `${baseKey}[]`
        : probe.fields.some((f) => f.name === `${baseKey}[]`)
          ? `${baseKey}[]`
          : fieldName;
    if (probe.fields.find((field) => field.name === targetKey)?.disabled) {
      throw new CliError("VALIDATION_ERROR", `编辑表单已禁用 ${targetKey} 字段`);
    }

    const normalizedNext: string | string[] = targetKey.endsWith("[]")
      ? Array.isArray(nextValue)
        ? nextValue
        : [nextValue]
      : Array.isArray(nextValue)
        ? nextValue.join(",")
        : nextValue;

    options.optionValidator?.(targetKey, normalizedNext);

    const prevValue = baseline[targetKey];
    payload[targetKey] = Array.isArray(normalizedNext) ? [...normalizedNext] : normalizedNext;

    if (!valuesEqual(prevValue, normalizedNext)) {
      fieldDiffs.push({
        field: targetKey,
        before: prevValue ?? null,
        after: normalizedNext,
      });
    }
  }

  return {
    baseline,
    payload,
    fieldDiffs,
    warnings,
  };
}
