import { DEFAULT_MIN_VERSION } from "node:tls";
import { CliError, type Detail } from "@ztcli/domain";
import {
  assertKnownFields,
  checkId,
  createSafeDispatcher,
  type FormProbe,
  normalizeResponse,
  parseDetail,
  type Reader,
} from "@ztcli/protocol-read";
import { afterRequest, beforeRequest, type Policy, withSessionLock } from "@ztcli/security";
import { appendAuditLog, buildRedactedPreview, type WriteAction } from "./audit.js";
import { scanOutboundDlp } from "./dlp.js";
import {
  assertWriteEntityScope,
  assertWritePolicyEnabled,
  checkWriteRateLimitUnlocked,
  commitWriteRateLimitUnlocked,
  denyRateLimitedWithAudit,
  type GuardAuditContext,
} from "./guard.js";
import {
  computePlanDigest,
  computeStateHash,
  consumePlanStubUnlocked,
  extractStateAnchor,
  parsePlanDigestHex,
  type StateAnchor,
  savePlanStub,
  verifyPlanStub,
} from "./plans.js";

export type { WriteAction } from "./audit.js";

export type CommentWriteInput = {
  action: "comment";
  entity_type: "task" | "bug";
  entity_id: number;
  comment: string;
};

export type TaskStartWriteInput = {
  action: "task.start";
  entity_type: "task";
  entity_id: number;
  consumed?: number | undefined;
  left: number;
  comment?: string | undefined;
};

export type EffortAddWriteInput = {
  action: "effort.add";
  entity_type: "task" | "bug";
  entity_id: number;
  hours: number;
  left?: number | undefined;
  date: string;
  work: string;
};

export type TaskFinishWriteInput = {
  action: "task.finish";
  entity_type: "task";
  entity_id: number;
  current_consumed: number;
  assigned_to?: string | undefined;
  comment?: string | undefined;
};

export type BugResolveWriteInput = {
  action: "bug.resolve";
  entity_type: "bug";
  entity_id: number;
  resolution: string;
  resolved_build?: string | undefined;
  duplicate_bug?: number | undefined;
  assigned_to?: string | undefined;
  comment?: string | undefined;
};

export type WriteCommandInput =
  | CommentWriteInput
  | TaskStartWriteInput
  | EffortAddWriteInput
  | TaskFinishWriteInput
  | BugResolveWriteInput;

export type WritePayloadMap = Record<string, string | number | string[] | null>;

export type WritePreviewResult = {
  action: WriteAction;
  entity_type: "task" | "bug";
  entity_id: number;
  title: string;
  plan_digest: string;
  expires_at: string;
  state_anchor: StateAnchor;
  endpoint: string;
  payload: WritePayloadMap;
  form_probe: {
    fields_count: number;
    unknown_required: string[];
  };
  side_effect_warnings: string[];
  apply_command: string;
};

export type WriteApplyResult = {
  action: WriteAction;
  entity_type: "task" | "bug";
  entity_id: number;
  title: string;
  plan_digest: string;
  endpoint: string;
  http_status: number;
  readback_verified: boolean;
  pre_state: StateAnchor;
  post_state: StateAnchor;
  side_effect_warnings: string[];
  audit_event_id: string;
};

type PreparedWrite = {
  entityId: number;
  detail: Detail;
  stateAnchor: StateAnchor;
  preStateHash: string;
  formProbe: FormProbe;
  endpoint: string;
  payload: WritePayloadMap;
  sideEffectWarnings: string[];
  planDigest: string;
  payloadSummary: {
    bytes: number;
    fields: string[];
    redacted_preview: string;
  };
};

const WRITE_POST_TIMEOUT_MS = 15_000;
const MAX_WRITE_RESPONSE_BYTES = 2 * 1024 * 1024;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const DENY_URL_PATTERN = /(?:\/user-deny\b|[?&]m=user&f=deny\b)/i;

function formatLocalDate(now: Date = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function assertValidNumber(value: number, name: string, min: number, exclusive = false): void {
  const invalid = !Number.isFinite(value) || (exclusive ? value <= min : value < min);
  if (invalid) {
    throw new CliError(
      "VALIDATION_ERROR",
      `参数 ${name} 必须为${exclusive ? `大于 ${min}` : `大于等于 ${min}`} 的有效数字`,
    );
  }
}

function assertValidCalendarDate(dateStr: string): void {
  const match = DATE_PATTERN.exec(dateStr);
  if (!match) {
    throw new CliError("VALIDATION_ERROR", "日期格式必须为 YYYY-MM-DD");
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
    throw new CliError("VALIDATION_ERROR", `日期 ${dateStr} 不是有效的日历日期`);
  }
}

function assertEntityKind(kind: string): "task" | "bug" {
  if (kind !== "task" && kind !== "bug") {
    throw new CliError("INVALID_ARGUMENT", "受限写操作仅支持 task 或 bug");
  }
  return kind;
}

function collectDlpTexts(input: WriteCommandInput): string[] {
  switch (input.action) {
    case "comment":
      return [input.comment];
    case "task.start":
      return input.comment ? [input.comment] : [];
    case "effort.add":
      return [input.work];
    case "task.finish":
      return [input.comment ?? "", input.assigned_to ?? ""].filter((item) => item.length > 0);
    case "bug.resolve":
      return [input.comment ?? "", input.resolved_build ?? "", input.assigned_to ?? ""].filter(
        (item) => item.length > 0,
      );
  }
}

function buildInitialPayloadSummary(input: WriteCommandInput): {
  bytes: number;
  fields: string[];
  redacted_preview: string;
} {
  const texts = collectDlpTexts(input);
  const joined = texts.join(" ");
  return {
    bytes: Buffer.byteLength(joined, "utf8"),
    fields: Object.keys(input).filter(
      (k) => k !== "action" && k !== "entity_type" && k !== "entity_id",
    ),
    redacted_preview: buildRedactedPreview(joined || input.action),
  };
}

function validateInputBasics(input: WriteCommandInput): number {
  assertEntityKind(input.entity_type);
  const entityId = checkId(input.entity_id);
  switch (input.action) {
    case "comment":
      if (input.comment.trim().length === 0) {
        throw new CliError("EMPTY_INPUT", "评论内容不能为空");
      }
      break;
    case "task.start":
      if (input.consumed !== undefined) assertValidNumber(input.consumed, "consumed", 0);
      assertValidNumber(input.left, "left", 0);
      break;
    case "effort.add":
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
      break;
    case "task.finish":
      assertValidNumber(input.current_consumed, "current_consumed", 0);
      break;
    case "bug.resolve":
      if (input.resolution.trim().length === 0) {
        throw new CliError("VALIDATION_ERROR", "解决方案 resolution 不能为空");
      }
      if (
        input.resolution === "fixed" &&
        (!input.resolved_build || input.resolved_build.trim().length === 0)
      ) {
        throw new CliError(
          "VALIDATION_ERROR",
          "解决方案为 fixed 时必须指定解决版本 resolved_build",
        );
      }
      if (input.resolution === "duplicate") {
        if (input.duplicate_bug === undefined) {
          throw new CliError("VALIDATION_ERROR", "解决方案为 duplicate 时必须指定 duplicate_bug");
        }
        checkId(input.duplicate_bug);
      } else if (input.duplicate_bug !== undefined) {
        checkId(input.duplicate_bug);
      }
      break;
  }
  return entityId;
}

async function probeActionForm(
  reader: Reader,
  input: WriteCommandInput,
  entityId: number,
): Promise<FormProbe> {
  switch (input.action) {
    case "comment": {
      try {
        return await reader.probe(input.entity_type, "view", entityId);
      } catch (error) {
        // 详情页在精简视图下可能不包含评论表单，仅在未识别到表单时降级跳过自定义字段强依赖。
        if (error instanceof CliError && error.code === "PROTOCOL_PARSE_ERROR") {
          return { fields: [], unknown_required: [] };
        }
        throw error;
      }
    }
    case "task.start":
      return reader.probe("task", "start", entityId);
    case "effort.add":
      return reader.probe("effort", "createForObject", entityId, input.entity_type);
    case "task.finish":
      return reader.probe("task", "finish", entityId);
    case "bug.resolve":
      return reader.probe("bug", "resolve", entityId);
  }
}

function findField(formProbe: FormProbe, fieldName: string) {
  return formProbe.fields.find((field) => field.name === fieldName);
}

function assertOptionAllowed(
  formProbe: FormProbe,
  fieldName: string,
  value: string,
  label: string,
): void {
  const field = findField(formProbe, fieldName);
  if (!field) return;
  const nonEmptyValues = field.options
    .map((option) => option.value)
    .filter((optionValue) => optionValue !== "");
  if (nonEmptyValues.length > 0 && !nonEmptyValues.includes(value)) {
    throw new CliError("VALIDATION_ERROR", `${label} "${value}" 不在表单允许的可选枚举内`, {
      field: fieldName,
      allowed: nonEmptyValues,
    });
  }
}

function resolveDefaultFieldString(formProbe: FormProbe, fieldName: string): string | null {
  const field = findField(formProbe, fieldName);
  if (!field || typeof field.default_value !== "string") return null;
  const trimmed = field.default_value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

// 优先取表单默认日期的 YYYY-MM-DD 部分，避免服务端按秒变化的默认时间破坏预演与提交之间的 plan_digest 一致性。
function resolveStableDateField(formProbe: FormProbe, fieldName: string): string {
  const raw = resolveDefaultFieldString(formProbe, fieldName);
  if (raw) {
    const datePrefix = /^(\d{4}-\d{2}-\d{2})/.exec(raw);
    if (datePrefix?.[1] && datePrefix[1] !== "0000-00-00") {
      return datePrefix[1];
    }
  }
  return formatLocalDate();
}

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

function buildActionPayloadAndWarnings(
  input: WriteCommandInput,
  entityId: number,
  detail: Detail,
  formProbe: FormProbe,
  account: string,
): {
  endpoint: string;
  payload: WritePayloadMap;
  warnings: string[];
  previewText: string;
} {
  const warnings: string[] = [];

  switch (input.action) {
    case "comment": {
      return {
        endpoint: `/action-comment-${input.entity_type}-${entityId}.json`,
        payload: { comment: input.comment },
        warnings,
        previewText: input.comment,
      };
    }
    case "task.start": {
      if (detail.status !== "wait") {
        throw new CliError(
          "STATE_CONFLICT",
          `仅允许开始状态为 wait 的任务，当前任务状态为 ${detail.status}`,
          { current_status: detail.status, expected_status: "wait" },
        );
      }
      const consumed = input.consumed ?? detail.consumed;
      const realStarted = resolveStableDateField(formProbe, "realStarted");
      if (input.left === 0) {
        warnings.push("开始任务时剩余工时 left=0，请确认是否符合预期");
      }
      const payload: WritePayloadMap = {
        realStarted,
        consumed: String(consumed),
        left: String(input.left),
      };
      if (input.comment && input.comment.trim().length > 0) {
        payload.comment = input.comment;
      }
      return {
        endpoint: `/task-start-${entityId}.json`,
        payload,
        warnings,
        previewText: input.comment || `task.start consumed=${consumed} left=${input.left}`,
      };
    }
    case "effort.add": {
      const suffix = resolveEffortArraySuffix(formProbe);
      const idKey = `id${suffix}`;
      const datesKey = `dates${suffix}`;
      const consumedKey = `consumed${suffix}`;
      const leftKey = `left${suffix}`;
      const workKey = `work${suffix}`;
      const objectTypeKey = `objectType${suffix}`;
      const objectIdKey = `objectID${suffix}`;

      const formHasLeft = hasEffortField(formProbe, "left");
      const shouldIncludeLeft =
        input.entity_type === "task" || (formHasLeft && input.left !== undefined);

      if (input.entity_type === "task" && input.left === 0) {
        warnings.push("剩余工时 left=0 可能触发禅道自动将任务流转为已完成状态，请确认预期");
      }

      const idDefault = resolveDefaultFieldString(formProbe, idKey) ?? "";
      const payload: WritePayloadMap = {
        [idKey]: [idDefault],
        [datesKey]: [input.date],
        [consumedKey]: [String(input.hours)],
        ...(shouldIncludeLeft && input.left !== undefined
          ? { [leftKey]: [String(input.left)] }
          : {}),
        [workKey]: [input.work],
        [objectTypeKey]: [input.entity_type],
        [objectIdKey]: [String(entityId)],
      };
      return {
        endpoint: `/effort-createForObject-${input.entity_type}-${entityId}.json`,
        payload,
        warnings,
        previewText: input.work,
      };
    }
    case "task.finish": {
      if (["done", "closed", "cancel"].includes(detail.status)) {
        throw new CliError(
          "STATE_CONFLICT",
          `任务当前状态为 ${detail.status}，不允许重复执行完成操作`,
          { current_status: detail.status },
        );
      }
      const totalConsumed = Number((detail.consumed + input.current_consumed).toFixed(4));
      const assignedTo =
        input.assigned_to?.trim() ||
        resolveDefaultFieldString(formProbe, "assignedTo") ||
        detail.opened_by?.account ||
        account;
      const finishedDate = resolveStableDateField(formProbe, "finishedDate");
      warnings.push("完成任务将把剩余工时归零，并将任务状态流转为 done");

      const hasCurrentConsumedField = findField(formProbe, "currentConsumed") !== undefined;
      const hasConsumedField = findField(formProbe, "consumed") !== undefined;
      const payload: WritePayloadMap = {
        ...(hasCurrentConsumedField || !hasConsumedField
          ? { currentConsumed: String(input.current_consumed) }
          : {}),
        consumed: String(totalConsumed),
        assignedTo,
        finishedDate,
      };
      if (input.comment && input.comment.trim().length > 0) {
        payload.comment = input.comment;
      }
      return {
        endpoint: `/task-finish-${entityId}.json`,
        payload,
        warnings,
        previewText:
          input.comment ||
          `task.finish currentConsumed=${input.current_consumed} consumed=${totalConsumed}`,
      };
    }
    case "bug.resolve": {
      if (detail.status !== "active") {
        throw new CliError(
          "STATE_CONFLICT",
          `仅允许解决状态为 active 的 Bug，当前 Bug 状态为 ${detail.status}`,
          { current_status: detail.status, expected_status: "active" },
        );
      }
      assertOptionAllowed(formProbe, "resolution", input.resolution, "解决方案 resolution");
      const resolvedBuildField = findField(formProbe, "resolvedBuild");
      const resolvedBuildRequired =
        input.resolution === "fixed" || resolvedBuildField?.required === true;
      const resolvedBuild =
        input.resolved_build?.trim() || resolveDefaultFieldString(formProbe, "resolvedBuild") || "";
      if (resolvedBuildRequired && resolvedBuild.length === 0) {
        throw new CliError(
          "VALIDATION_ERROR",
          "当前解决方案或表单配置要求必须指定解决版本 resolved_build",
        );
      }
      if (resolvedBuild.length > 0) {
        assertOptionAllowed(formProbe, "resolvedBuild", resolvedBuild, "解决版本 resolvedBuild");
      }

      const assignedTo =
        input.assigned_to?.trim() ||
        resolveDefaultFieldString(formProbe, "assignedTo") ||
        detail.opened_by?.account ||
        "";
      const resolvedDate = resolveStableDateField(formProbe, "resolvedDate");
      const payload: WritePayloadMap = {
        resolution: input.resolution,
        ...(resolvedBuild.length > 0 ? { resolvedBuild } : {}),
        resolvedDate,
      };
      if (input.duplicate_bug !== undefined) {
        payload.duplicateBug = String(checkId(input.duplicate_bug));
      }
      if (assignedTo.length > 0) {
        payload.assignedTo = assignedTo;
      }
      if (input.comment && input.comment.trim().length > 0) {
        payload.comment = input.comment;
      }
      return {
        endpoint: `/bug-resolve-${entityId}.json`,
        payload,
        warnings,
        previewText:
          input.comment ||
          `bug.resolve resolution=${input.resolution}${resolvedBuild ? ` build=${resolvedBuild}` : ""}`,
      };
    }
  }
}

function buildApplyCommand(template: string, planDigest: string): string {
  const trimmed = template.trim();
  if (trimmed.includes("{plan_digest}")) {
    return trimmed.replaceAll("{plan_digest}", planDigest);
  }
  if (trimmed.includes("{digest}")) {
    return trimmed.replaceAll("{digest}", planDigest);
  }
  if (trimmed.includes("--if-match")) {
    return trimmed;
  }
  if (trimmed.includes("--apply")) {
    return `${trimmed} --if-match ${planDigest}`;
  }
  return `${trimmed} --apply --if-match ${planDigest}`;
}

function serializeFormBody(
  input: WriteCommandInput,
  payload: WritePayloadMap,
  formProbe: FormProbe,
  planDigest: string,
): URLSearchParams {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(payload)) {
    if (value === null) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        params.append(key, item);
      }
    } else {
      params.set(key, String(value));
    }
  }
  // 禅道部分写表单包含非敏感隐藏批次号 uid，存在时使用由 planDigest 派生的确定性 16 位标识。
  if (
    input.action === "task.start" ||
    input.action === "task.finish" ||
    input.action === "bug.resolve"
  ) {
    const uidField = findField(formProbe, "uid");
    if (uidField) {
      const uidValue =
        typeof uidField.default_value === "string" && uidField.default_value.trim().length > 0
          ? uidField.default_value.trim()
          : planDigest.slice(7, 23);
      params.set("uid", uidValue);
    }
  }
  return params;
}

function assertTlsStrict(): void {
  if (
    process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0" ||
    !["TLSv1.2", "TLSv1.3"].includes(DEFAULT_MIN_VERSION)
  ) {
    throw new CliError("POLICY_DENIED", "必须启用证书验证与 TLS 1.2 以上协议");
  }
}

async function readResponseBounded(response: Response, maxBytes: number): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (response.body) {
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > maxBytes) {
        throw new CliError("POLICY_DENIED", "写响应体超过限定大小");
      }
      chunks.push(chunk);
    }
  }
  return Buffer.concat(chunks, size).toString("utf8");
}

function extractScriptBlocks(text: string): string {
  if (!text.startsWith("<")) return text;
  const scripts: string[] = [];
  for (const match of text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
    if (match[1]) scripts.push(match[1]);
  }
  return scripts.join("\n");
}

// 仅解析 <script> 标签内容（不扫描整页 HTML 正文），识别 /user-deny 权限拒绝、登录跳转与同源刷新。
function tryAcceptSuccessScript(body: string, origin: string): boolean {
  const text = body.trim();
  const isHtmlOrScript =
    text.startsWith("<") || /^(?:window\.|self\.|parent\.|location\.)/.test(text);
  if (!isHtmlOrScript) {
    return false;
  }
  if (
    text.startsWith("<") &&
    /<form\b[^>]*(?:id=["']login["']|action=["'][^"']*user-login)/i.test(text)
  ) {
    return false;
  }
  const script = extractScriptBlocks(text).trim();
  if (script.length === 0) {
    return false;
  }
  if (DENY_URL_PATTERN.test(script)) {
    throw new CliError("FORBIDDEN", "当前账号没有执行该写操作的权限");
  }
  if (/user-login|[?&]f=login\b/i.test(script)) {
    return false;
  }
  if (/(?:alert|js::error)\s*\(/i.test(script)) {
    return false;
  }
  const locationMatch = /location(?:\.href)?\s*=\s*['"]([^'"]+)['"]/i.exec(script);
  if (locationMatch?.[1]) {
    const target = new URL(locationMatch[1], origin);
    if (target.origin !== origin || target.username || target.password) {
      throw new CliError("SECURITY_CROSS_ORIGIN_REDIRECT", "拒绝写响应中的跨站脚本跳转");
    }
    if (DENY_URL_PATTERN.test(`${target.pathname}${target.search}`)) {
      throw new CliError("FORBIDDEN", "当前账号没有执行该写操作的权限");
    }
    if (target.pathname.startsWith("/user-login")) {
      throw new CliError("SESSION_EXPIRED", undefined, { login_redirect: true });
    }
    return true;
  }
  if (/\b(?:parent|self|window)?\.?location\.reload\s*\(/i.test(script)) {
    return true;
  }
  return false;
}

function inspectWriteResponse(response: Response, body: string, origin: string): void {
  const status = response.status;
  if (status >= 300 && status < 400) {
    const location = response.headers.get("location");
    if (!location) {
      throw new CliError("PROTOCOL_PARSE_ERROR", "写响应返回重定向但缺少 Location 头");
    }
    const target = new URL(location, origin);
    if (target.origin !== origin || target.username || target.password) {
      throw new CliError("SECURITY_CROSS_ORIGIN_REDIRECT", "拒绝写响应跨站跳转");
    }
    if (DENY_URL_PATTERN.test(`${target.pathname}${target.search}`)) {
      throw new CliError("FORBIDDEN", "当前账号没有执行该写操作的权限");
    }
    if (target.pathname.startsWith("/user-login")) {
      throw new CliError("SESSION_EXPIRED", undefined, { login_redirect: true });
    }
    // 旧版禅道表单提交成功后常见同源 302 跳转至详情页，交由后续写后回读核实结果。
    return;
  }
  if (status === 401) throw new CliError("SESSION_EXPIRED");
  if (status === 403) throw new CliError("FORBIDDEN");
  if (status === 404) throw new CliError("NOT_FOUND");
  if (status === 429) throw new CliError("RATE_LIMITED");
  if (status >= 500) throw new CliError("SERVER_ERROR");
  if (!response.ok) throw new CliError("VALIDATION_ERROR");

  const trimmed = body.trim();
  if (trimmed.length === 0) return;
  if (tryAcceptSuccessScript(trimmed, origin)) return;

  // 若 JSON 响应信封的 locate/load 指向 /user-deny，同样立即判定为权限拒绝。
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      for (const candidate of [rec.locate, rec.load]) {
        if (typeof candidate === "string" && DENY_URL_PATTERN.test(candidate)) {
          throw new CliError("FORBIDDEN", "当前账号没有执行该写操作的权限");
        }
      }
    }
  } catch (error) {
    if (error instanceof CliError) throw error;
  }

  normalizeResponse(trimmed, "json");
}

function verifyReadbackChanged(
  input: WriteCommandInput,
  preDetail: Detail,
  postDetail: Detail,
): boolean {
  const editedChanged = postDetail.last_edited_date !== preDetail.last_edited_date;
  switch (input.action) {
    case "comment": {
      const preLatestId = preDetail.history.reduce((max, item) => Math.max(max, item.id), 0);
      const postLatestId = postDetail.history.reduce((max, item) => Math.max(max, item.id), 0);
      if (postLatestId > preLatestId) return true;
      if (postDetail.history.length > preDetail.history.length) return true;
      return editedChanged;
    }
    case "task.start":
      return (
        postDetail.status === "doing" ||
        postDetail.status !== preDetail.status ||
        postDetail.left !== preDetail.left ||
        editedChanged
      );
    case "effort.add":
      return (
        postDetail.efforts.length > preDetail.efforts.length ||
        postDetail.consumed !== preDetail.consumed ||
        postDetail.left !== preDetail.left ||
        editedChanged
      );
    case "task.finish":
      return (
        postDetail.status === "done" || postDetail.consumed !== preDetail.consumed || editedChanged
      );
    case "bug.resolve":
      return (
        postDetail.status === "resolved" || postDetail.status !== preDetail.status || editedChanged
      );
  }
}

async function prepareWrite(
  policy: Policy,
  account: string,
  reader: Reader,
  input: WriteCommandInput,
): Promise<PreparedWrite> {
  const entityId = validateInputBasics(input);
  const initialSummary = buildInitialPayloadSummary(input);
  const prePolicyAuditCtx: GuardAuditContext = {
    account,
    target: {
      origin: policy.allowed_host,
      entity_type: input.entity_type,
      entity_id: entityId,
      action: input.action,
    },
    plan_digest: null,
    pre_state_hash: null,
    payload_summary: {
      bytes: initialSummary.bytes,
      fields: initialSummary.fields,
      redacted_preview: "[策略拒绝，原文未记录]",
    },
  };

  await assertWritePolicyEnabled(policy, prePolicyAuditCtx);

  const dlpResult = scanOutboundDlp(policy, collectDlpTexts(input));
  if (!dlpResult.passed) {
    const err = new CliError("DLP_BLOCKED", "出站文本命中敏感信息防泄露规则，已阻止提交", {
      rules: dlpResult.rules,
    });
    // DLP 阻断时审计摘要严禁记录原始密文片段
    await appendAuditLog({
      phase: "denied",
      account,
      target: prePolicyAuditCtx.target,
      plan_digest: null,
      pre_state_hash: null,
      payload_summary: {
        bytes: initialSummary.bytes,
        fields: initialSummary.fields,
        redacted_preview: "[已由 DLP 阻断，原文未记录]",
      },
      result: {
        ok: false,
        exit_code: err.exitCode,
        http_status: null,
        readback_verified: false,
        error_code: err.code,
      },
    });
    throw err;
  }

  const rawDetail = await reader.detail(input.entity_type, entityId);
  const detail = parseDetail(input.entity_type, rawDetail, entityId);
  const stateAnchor = extractStateAnchor(detail);
  const preStateHash = computeStateHash(stateAnchor);

  await assertWriteEntityScope(policy, detail, {
    ...prePolicyAuditCtx,
    pre_state_hash: preStateHash,
    payload_summary: initialSummary,
  });

  const formProbe = await probeActionForm(reader, input, entityId);
  assertKnownFields(formProbe);

  const built = buildActionPayloadAndWarnings(input, entityId, detail, formProbe, account);
  const planDigest = computePlanDigest({
    origin: policy.allowed_host,
    account,
    action: input.action,
    entity_type: input.entity_type,
    entity_id: entityId,
    state_anchor: stateAnchor,
    payload: built.payload,
  });

  const payloadBytes = Buffer.byteLength(JSON.stringify(built.payload), "utf8");
  return {
    entityId,
    detail,
    stateAnchor,
    preStateHash,
    formProbe,
    endpoint: built.endpoint,
    payload: built.payload,
    sideEffectWarnings: built.warnings,
    planDigest,
    payloadSummary: {
      bytes: payloadBytes,
      fields: Object.keys(built.payload),
      redacted_preview: buildRedactedPreview(built.previewText),
    },
  };
}

export async function executeWritePreview(
  policy: Policy,
  account: string,
  reader: Reader,
  input: WriteCommandInput,
  applyCommandTemplate: string,
): Promise<WritePreviewResult> {
  const prepared = await prepareWrite(policy, account, reader, input);
  const stub = await savePlanStub(prepared.planDigest, policy.plan_ttl_seconds);

  return {
    action: input.action,
    entity_type: input.entity_type,
    entity_id: prepared.entityId,
    title: prepared.detail.title,
    plan_digest: prepared.planDigest,
    expires_at: stub.expires_at,
    state_anchor: prepared.stateAnchor,
    endpoint: prepared.endpoint,
    payload: prepared.payload,
    form_probe: {
      fields_count: prepared.formProbe.fields.length,
      unknown_required: prepared.formProbe.unknown_required,
    },
    side_effect_warnings: prepared.sideEffectWarnings,
    apply_command: buildApplyCommand(applyCommandTemplate, prepared.planDigest),
  };
}

export async function executeWriteApply(
  policy: Policy,
  account: string,
  getSid: () => string,
  reader: Reader,
  input: WriteCommandInput,
  ifMatchDigest: string,
): Promise<WriteApplyResult> {
  parsePlanDigestHex(ifMatchDigest);
  const prepared = await prepareWrite(policy, account, reader, input);

  await verifyPlanStub(ifMatchDigest, prepared.planDigest);
  assertTlsStrict();

  const auditTarget = {
    origin: policy.allowed_host,
    entity_type: input.entity_type,
    entity_id: prepared.entityId,
    action: input.action,
  };
  const guardCtx: GuardAuditContext = {
    account,
    target: auditTarget,
    plan_digest: prepared.planDigest,
    pre_state_hash: prepared.preStateHash,
    payload_summary: prepared.payloadSummary,
  };

  // 在单次会话锁内原子完成：先校验频控（不写盘）-> 消费计划存根 -> 写入频控记录，杜绝并发误扣额度或双花提交。
  const rateViolation = await withSessionLock(async () => {
    const rateCheck = await checkWriteRateLimitUnlocked(policy);
    if (!rateCheck.ok) return rateCheck;
    await consumePlanStubUnlocked(ifMatchDigest, prepared.planDigest);
    await commitWriteRateLimitUnlocked(rateCheck.ratePath, rateCheck.nextState);
    return null;
  });
  if (rateViolation) {
    await denyRateLimitedWithAudit(guardCtx, rateViolation.message, rateViolation.details);
  }

  await appendAuditLog({
    phase: "pre_commit",
    account,
    target: auditTarget,
    plan_digest: prepared.planDigest,
    pre_state_hash: prepared.preStateHash,
    payload_summary: prepared.payloadSummary,
    result: {
      ok: true,
      exit_code: 0,
      http_status: null,
      readback_verified: false,
      error_code: null,
    },
  });

  const formBody = serializeFormBody(
    input,
    prepared.payload,
    prepared.formProbe,
    prepared.planDigest,
  );
  await beforeRequest();
  const dispatcher = await createSafeDispatcher(policy);

  let httpStatus: number | null = null;
  let requestFailed = false;
  try {
    // 非幂等写请求严禁自动重试：在构造 Cookie 时惰性获取最新 sid，遇超时或断连立即转为 WRITE_RESULT_UNKNOWN。
    const fetchInit: RequestInit & { dispatcher?: unknown } = {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(WRITE_POST_TIMEOUT_MS),
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        Cookie: `zentaosid=${getSid()}`,
        "X-Requested-With": "XMLHttpRequest",
      },
      body: formBody.toString(),
      ...(dispatcher ? { dispatcher } : {}),
    };
    const response = await fetch(`${policy.allowed_host}${prepared.endpoint}`, fetchInit);
    httpStatus = response.status;
    requestFailed = response.status === 429 || response.status >= 500 || response.status === 403;
    const responseText = await readResponseBounded(response, MAX_WRITE_RESPONSE_BYTES);
    inspectWriteResponse(response, responseText, policy.allowed_host);
  } catch (error) {
    if (error instanceof CliError) {
      await appendAuditLog({
        phase: "post_commit",
        account,
        target: auditTarget,
        plan_digest: prepared.planDigest,
        pre_state_hash: prepared.preStateHash,
        payload_summary: prepared.payloadSummary,
        result: {
          ok: false,
          exit_code: error.exitCode,
          http_status: httpStatus,
          readback_verified: false,
          error_code: error.code,
        },
      });
      throw error;
    }
    requestFailed = true;
    const unknownErr = new CliError(
      "WRITE_RESULT_UNKNOWN",
      "写请求已发出但未收到明确响应，结果未知，严禁自动重试，请人工核对禅道状态",
      { retryable: false, requires_human: true },
    );
    await appendAuditLog({
      phase: "unknown",
      account,
      target: auditTarget,
      plan_digest: prepared.planDigest,
      pre_state_hash: prepared.preStateHash,
      payload_summary: prepared.payloadSummary,
      result: {
        ok: false,
        exit_code: unknownErr.exitCode,
        http_status: httpStatus,
        readback_verified: false,
        error_code: unknownErr.code,
      },
    });
    throw unknownErr;
  } finally {
    await afterRequest(requestFailed);
    await dispatcher?.destroy();
  }

  let postDetail: Detail;
  try {
    const rawPost = await reader.detail(input.entity_type, prepared.entityId);
    postDetail = parseDetail(input.entity_type, rawPost, prepared.entityId);
  } catch {
    const readbackErr = new CliError(
      "WRITE_RESULT_UNKNOWN",
      "写请求已返回成功响应，但写后回读核验失败，请人工确认禅道实际状态",
      { retryable: false, requires_human: true },
    );
    await appendAuditLog({
      phase: "unknown",
      account,
      target: auditTarget,
      plan_digest: prepared.planDigest,
      pre_state_hash: prepared.preStateHash,
      payload_summary: prepared.payloadSummary,
      result: {
        ok: false,
        exit_code: readbackErr.exitCode,
        http_status: httpStatus,
        readback_verified: false,
        error_code: readbackErr.code,
      },
    });
    throw readbackErr;
  }

  const postState = extractStateAnchor(postDetail);
  const readbackVerified = verifyReadbackChanged(input, prepared.detail, postDetail);

  const postAudit = await appendAuditLog({
    phase: "post_commit",
    account,
    target: auditTarget,
    plan_digest: prepared.planDigest,
    pre_state_hash: prepared.preStateHash,
    payload_summary: prepared.payloadSummary,
    result: {
      ok: true,
      exit_code: 0,
      http_status: httpStatus,
      readback_verified: readbackVerified,
      error_code: null,
    },
  });

  return {
    action: input.action,
    entity_type: input.entity_type,
    entity_id: prepared.entityId,
    title: postDetail.title,
    plan_digest: prepared.planDigest,
    endpoint: prepared.endpoint,
    http_status: httpStatus ?? 200,
    readback_verified: readbackVerified,
    pre_state: prepared.stateAnchor,
    post_state: postState,
    side_effect_warnings: prepared.sideEffectWarnings,
    audit_event_id: postAudit.event_id,
  };
}
