import { randomBytes } from "node:crypto";
import {
  CliError,
  checkStateTransition,
  type Detail,
  type EntityKind,
  type WriteAction,
} from "@ztcli/domain";
import {
  type Field,
  type FormProbe,
  type ProbeOptions,
  type ProbeWithHtmlResult,
  parseDetail,
} from "@ztcli/protocol-read";
import { assertWriteEntityScope, hasConfiguredWriteScope } from "../guard.js";
import type { HandlerPrepareContext } from "../handler.js";

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

export function formatLocalDate(now: Date = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function assertValidNumber(
  value: number,
  name: string,
  min: number,
  exclusive = false,
): void {
  const invalid = !Number.isFinite(value) || (exclusive ? value <= min : value < min);
  if (invalid) {
    throw new CliError(
      "VALIDATION_ERROR",
      `参数 ${name} 必须为${exclusive ? `大于 ${min}` : `大于等于 ${min}`} 的有效数字`,
    );
  }
}

export function assertValidIntRange(value: number, name: string, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new CliError("VALIDATION_ERROR", `参数 ${name} 必须为 ${min} 到 ${max} 之间的整数`);
  }
}

export function assertValidCalendarDate(dateStr: string, fieldName = "日期"): void {
  const match = DATE_PATTERN.exec(dateStr);
  if (!match) {
    throw new CliError("VALIDATION_ERROR", `${fieldName}格式必须为 YYYY-MM-DD`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() + 1 !== month ||
    parsed.getUTCDate() !== day
  ) {
    throw new CliError("VALIDATION_ERROR", `${fieldName} ${dateStr} 不是有效的日历日期`);
  }
}

export function assertTaskDates(start?: string, end?: string, prefix = ""): void {
  const from = start?.trim();
  const to = end?.trim();
  if (from) assertValidCalendarDate(from, `${prefix}预计开始日期 est_started`);
  if (to) assertValidCalendarDate(to, `${prefix}截止日期 deadline`);
  if (from && to && from > to) {
    throw new CliError("VALIDATION_ERROR", `${prefix}截止日期不能早于预计开始日期`);
  }
}

export function findField(formProbe: FormProbe, fieldName: string): Field | undefined {
  return formProbe.fields.find((field) => field.name === fieldName);
}

export function assertOptionAllowed(
  formProbe: FormProbe,
  fieldName: string,
  value: string,
  label: string,
): void {
  const field = findField(formProbe, fieldName);
  if (!field) return;
  if (field.disabled) {
    throw new CliError("VALIDATION_ERROR", `表单已禁用 ${label} 字段`);
  }
  const nonEmptyValues = field.options
    .map((option) => option.value)
    .filter((optionValue) => optionValue !== "");
  if ((field.type === "select" || nonEmptyValues.length > 0) && !nonEmptyValues.includes(value)) {
    throw new CliError("VALIDATION_ERROR", `${label} "${value}" 不在表单允许的可选枚举内`, {
      field: fieldName,
      allowed: nonEmptyValues,
    });
  }
}

export function assertMultiOptionAllowed(
  formProbe: FormProbe,
  fieldName: string,
  values: readonly string[],
  label: string,
): void {
  for (const val of values) {
    assertOptionAllowed(formProbe, fieldName, val, label);
  }
}

export function resolveDefaultFieldString(formProbe: FormProbe, fieldName: string): string | null {
  const field = findField(formProbe, fieldName);
  if (!field || typeof field.default_value !== "string") return null;
  const trimmed = field.default_value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function resolveDefaultFieldArray(formProbe: FormProbe, fieldName: string): string[] {
  const field = findField(formProbe, fieldName);
  if (!field) return [];
  if (Array.isArray(field.selected_values) && field.selected_values.length > 0) {
    return field.selected_values.filter((v) => v.length > 0);
  }
  if (Array.isArray(field.default_value)) {
    return field.default_value.filter((v) => v.length > 0);
  }
  if (typeof field.default_value === "string" && field.default_value.trim().length > 0) {
    return [field.default_value.trim()];
  }
  return [];
}

export function resolveStableDateField(formProbe: FormProbe, fieldName: string): string {
  const raw = resolveDefaultFieldString(formProbe, fieldName);
  if (raw) {
    const datePrefix = /^(\d{4}-\d{2}-\d{2})/.exec(raw);
    if (datePrefix?.[1] && datePrefix[1] !== "0000-00-00") {
      return datePrefix[1];
    }
  }
  return formatLocalDate();
}

export function resolveUidValue(formProbe: FormProbe): string | undefined {
  const uidField = findField(formProbe, "uid");
  if (!uidField) {
    const hiddenUid = formProbe.hidden_fields.uid;
    return hiddenUid && hiddenUid.trim().length > 0 ? hiddenUid.trim() : undefined;
  }
  if (typeof uidField.default_value === "string" && uidField.default_value.trim().length > 0) {
    return uidField.default_value.trim();
  }
  return randomBytes(8).toString("hex");
}

// 企业版可自定义必填字段，是否接受提交由服务端判定。
export function collectUnknownRequiredWarnings(formProbe: FormProbe): string[] {
  if (!formProbe.unknown_required || formProbe.unknown_required.length === 0) {
    return [];
  }
  return [
    `表单包含未内置适配的必填字段（${formProbe.unknown_required.join(", ")}），如提交被服务端拒绝请改用网页表单`,
  ];
}

// 限制写入范围时先核对单据详情，其他情况下可以同时读取详情和表单。
export async function fetchDetailAndProbe(
  ctx: HandlerPrepareContext,
  entityKind: EntityKind,
  entityId: number,
  action: WriteAction,
  probeModule: string,
  probeAction: string,
  probeObjectTypeOrOptions?: "task" | "bug" | ProbeOptions,
  options?: {
    checkExtraScope?: (detail: Detail) => void;
    checkExtraState?: (detail: Detail) => void;
    mapProbeError?: (error: unknown) => never;
  },
): Promise<{ detail: Detail; probed: ProbeWithHtmlResult }> {
  const validateDetail = (rawDetail: unknown): Detail => {
    const detail = parseDetail(entityKind, rawDetail, entityId);
    assertWriteEntityScope(ctx.config, entityKind, detail);
    options?.checkExtraScope?.(detail);
    const transition = checkStateTransition(action, entityKind, detail);
    if (!transition.ok) {
      throw new CliError("STATE_CONFLICT", transition.reason, transition.details);
    }
    options?.checkExtraState?.(detail);
    return detail;
  };

  if (hasConfiguredWriteScope(ctx.config)) {
    const rawDetail = await ctx.reader.detail(entityKind, entityId);
    const detail = validateDetail(rawDetail);
    try {
      const probed = await ctx.reader.probeRawHtml(
        probeModule,
        probeAction,
        entityId,
        probeObjectTypeOrOptions,
      );
      return { detail, probed };
    } catch (error) {
      if (options?.mapProbeError) options.mapProbeError(error);
      throw error;
    }
  }

  const [detailRes, probeRes] = await Promise.allSettled([
    ctx.reader.detail(entityKind, entityId),
    ctx.reader.probeRawHtml(probeModule, probeAction, entityId, probeObjectTypeOrOptions),
  ]);
  if (detailRes.status === "rejected") {
    throw detailRes.reason;
  }
  const detail = validateDetail(detailRes.value);
  if (probeRes.status === "rejected") {
    if (options?.mapProbeError) options.mapProbeError(probeRes.reason);
    throw probeRes.reason;
  }
  return { detail, probed: probeRes.value };
}
