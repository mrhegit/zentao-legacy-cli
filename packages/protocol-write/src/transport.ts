import { CliError, type EntityKind } from "@ztcli/domain";
import { createSafeDispatcher, type FormCsrfToken, normalizeResponse } from "@ztcli/protocol-read";
import {
  buildSiteUrl,
  type Config,
  getBaseUrlOrigin,
  normalizeBaseUrl,
  sanitize,
  stripBasePath,
} from "@ztcli/security";
import type { LoadedAttachment } from "./attachments.js";

type SafeDispatcher = NonNullable<Awaited<ReturnType<typeof createSafeDispatcher>>>;

const WRITE_POST_TIMEOUT_MS = 15_000;
const WRITE_MULTIPART_TIMEOUT_MS = 120_000;
const MAX_WRITE_RESPONSE_BYTES = 20 * 1024 * 1024;
const DENY_URL_PATTERN = /(?:\/user-deny\b|[?&]m=user&f=deny\b)/i;
const LOGIN_URL_PATTERN = /(?:\/user-login\b|[?&]m=user&f=login\b)/i;

export type WritePayloadValue = string | number | string[] | null;
export type WritePayloadMap = Record<string, WritePayloadValue>;

export type WriteResponseInspection = {
  httpStatus: number;
  createdIds: number[];
  locate: string | null;
  uploadedUrl: string | null;
};

export type SendWritePostOptions = {
  config: Config;
  endpoint: string;
  refererPath: string;
  getSid: () => string;
  payload: WritePayloadMap;
  uidValue?: string | undefined;
  csrfTokens?: readonly FormCsrfToken[] | undefined;
  attachments?: readonly LoadedAttachment[] | undefined;
  forceMultipart?: boolean | undefined;
  fileFieldName?: string | undefined;
  expectedEntityType?: EntityKind | undefined;
  expectedEntityId?: number | undefined;
  dispatcher?: SafeDispatcher | undefined;
};

// 无 action 的表单提交到当前页面。显式地址必须与预检所用的单据、项目或产品一致。
export function resolveSafeEndpoint(
  formAction: string | null | undefined,
  expectedEndpoint: string,
  baseUrl: string,
  bugProjectId?: string,
): string {
  if (!formAction?.trim()) return expectedEndpoint;
  const target = URL.parse(formAction, `${normalizeBaseUrl(baseUrl)}/`);
  if (
    !target ||
    target.origin !== getBaseUrlOrigin(baseUrl) ||
    target.username ||
    target.password
  ) {
    throw new CliError("SECURITY_CROSS_ORIGIN_REDIRECT", "拒绝无效或跨站的表单地址");
  }
  if (target.search && target.search !== "?onlybody=yes") {
    throw new CliError("PROTOCOL_INTEGRITY_ERROR", "表单地址包含无法核实的操作参数");
  }
  const path = stripBasePath(target.pathname, baseUrl).replace(/\.html$/i, ".json");
  const [module, action, ...args] = path
    .replace(/\.json$/i, "")
    .toLowerCase()
    .split("-");
  const [expectedModule, expectedAction, ...expected] = expectedEndpoint
    .slice(0, -5)
    .toLowerCase()
    .split("-");
  if (module === expectedModule && action === expectedAction && /\.json$/i.test(path)) {
    if (action === "create" && args[0] === expected[0]) {
      const project = /[,-]projectID=(\d+)(?:,|\.)/i.exec(path)?.[1];
      if (!project || project === bugProjectId) return expectedEndpoint;
    }
    if (
      action === "batchcreate" &&
      args[0] === expected[0] &&
      (args[3] === undefined || args[3] === (expected[3] ?? "0"))
    ) {
      return expectedEndpoint;
    }
    // 不同版本的任务指派地址可以省略项目编号。
    if (module === "/task" && action === "assignto" && args.length === 1 && args[0] === expected[1])
      return path;
    if (path.toLowerCase() === expectedEndpoint.toLowerCase()) return expectedEndpoint;
  }
  throw new CliError("PROTOCOL_INTEGRITY_ERROR", "表单提交地址与预期的操作或目标编号不一致");
}

function buildUrlEncodedBody(
  payload: WritePayloadMap,
  uidValue: string | undefined,
  csrfTokens: readonly FormCsrfToken[] | undefined,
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
  if (uidValue && !params.has("uid")) {
    params.set("uid", uidValue);
  }
  if (csrfTokens) {
    for (const token of csrfTokens) {
      if (token.name && !params.has(token.name)) {
        params.set(token.name, token.value);
      }
    }
  }
  return params;
}

function buildMultipartBody(
  payload: WritePayloadMap,
  uidValue: string | undefined,
  csrfTokens: readonly FormCsrfToken[] | undefined,
  attachments: readonly LoadedAttachment[],
  fileFieldName: string,
): FormData {
  const form = new FormData();
  const appendedKeys = new Set<string>();

  for (const [key, value] of Object.entries(payload)) {
    if (value === null) continue;
    appendedKeys.add(key);
    if (Array.isArray(value)) {
      for (const item of value) {
        form.append(key, item);
      }
    } else {
      form.append(key, String(value));
    }
  }

  if (uidValue && !appendedKeys.has("uid")) {
    form.append("uid", uidValue);
    appendedKeys.add("uid");
  }

  if (csrfTokens) {
    for (const token of csrfTokens) {
      if (token.name && !appendedKeys.has(token.name)) {
        form.append(token.name, token.value);
        appendedKeys.add(token.name);
      }
    }
  }

  for (const att of attachments) {
    const { bytes } = att;
    const uint8 =
      bytes.buffer instanceof ArrayBuffer
        ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        : new Uint8Array(bytes);
    const blob = new Blob([uint8], { type: att.mime });
    form.append(fileFieldName, blob, att.name);
    if (fileFieldName !== "imgFile") form.append("labels[]", att.label);
  }

  return form;
}

async function readResponseBounded(response: Response, maxBytes: number): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (response.body) {
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > maxBytes) {
        throw new CliError(
          "WRITE_RESULT_UNKNOWN",
          "写响应体超过限定大小（20 MiB），无法确认提交结果，请核对禅道状态",
          { retryable: false, requires_human: true, reason: "response_too_large" },
        );
      }
      chunks.push(chunk);
    }
  }
  return Buffer.concat(chunks, size).toString("utf8");
}

function parsePositiveInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 9_999_999_999)
    return value;
  if (typeof value === "string" && /^[1-9]\d{0,9}$/.test(value.trim())) {
    return Number(value.trim());
  }
  return null;
}

export function extractEntityIdFromUrl(
  rawUrl: string | null | undefined,
  expectedEntityType?: EntityKind,
  baseUrl?: string,
): number | null {
  if (!rawUrl) return null;
  let base = "https://zentao.invalid/";
  if (baseUrl) {
    try {
      base = `${normalizeBaseUrl(baseUrl)}/`;
    } catch {
      return null;
    }
  }
  const url = URL.parse(rawUrl, base);
  if (!url) return null;
  const pathname = baseUrl ? stripBasePath(url.pathname, baseUrl) : url.pathname;
  const view = /^\/(task|bug|story)-view-([1-9]\d{0,9})(?:-[-\w]+)?(?:\.(?:html|json))?$/i.exec(
    pathname,
  );
  if (view && (!expectedEntityType || view[1]?.toLowerCase() === expectedEntityType)) {
    return Number(view[2]);
  }
  const kind = url.searchParams.get("m")?.toLowerCase();
  if (
    /^\/(index\.php)?$/i.test(pathname) &&
    kind &&
    ["task", "bug", "story"].includes(kind) &&
    (!expectedEntityType || kind === expectedEntityType) &&
    url.searchParams.get("f")?.toLowerCase() === "view"
  ) {
    return parsePositiveInt(url.searchParams.get(`${kind}ID`) ?? url.searchParams.get("id"));
  }
  if (expectedEntityType) return null;
  return parsePositiveInt(
    /^\/file-(?:read|download)-([1-9]\d{0,9})(?:\.|-|$)/i.exec(pathname)?.[1],
  );
}

const LIST_ROUTES = {
  task: ["project-task", "execution-task", "my-task"],
  bug: ["bug-browse", "my-bug"],
  story: ["story-browse", "project-story", "product-browse", "my-story"],
};

function assertSameOriginResponseUrl(rawUrl: string, baseUrl: string, label: string): string {
  const origin = getBaseUrlOrigin(baseUrl);
  const target = new URL(rawUrl, `${normalizeBaseUrl(baseUrl)}/`);
  if (target.origin !== origin || target.username || target.password) {
    throw new CliError("SECURITY_CROSS_ORIGIN_REDIRECT", `拒绝写响应 ${label} 中的跨站地址`);
  }
  return `${stripBasePath(target.pathname, baseUrl)}${target.search}`;
}

function isListRedirect(target: string, kind?: EntityKind): boolean {
  const url = new URL(target, "https://zentao.invalid/");
  const route = /^\/(index\.php)?$/i.test(url.pathname)
    ? `${url.searchParams.get("m")}-${url.searchParams.get("f")}`
    : /^\/(\w+-\w+)(?:-[^/]*)?\.(?:html|json)$/i.exec(url.pathname)?.[1];
  const routes = kind ? LIST_ROUTES[kind] : Object.values(LIST_ROUTES).flat();
  return !!route && routes.includes(route.toLowerCase());
}

function parseWriteJson(trimmed: string, status: number) {
  let payload: unknown;
  try {
    payload = normalizeResponse(trimmed, "json");
  } catch (error) {
    if (error instanceof CliError) {
      if (error.code === "PROTOCOL_PARSE_ERROR") unknownWriteResponse(status, "invalid_response");
      if (error.code === "PROTOCOL_INTEGRITY_ERROR")
        unknownWriteResponse(status, "integrity_error");
    }
    throw error;
  }

  // 外层成功只表示请求已处理。编号与业务结果可分布在外层和已校验的 data 中。
  const record = JSON.parse(trimmed) as Record<string, unknown>;
  const data =
    record.data !== undefined && payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : null;
  if (
    data &&
    [data.result, data.status].some(
      (value) => value === false || value === "fail" || value === "failed" || value === "error",
    )
  ) {
    normalizeResponse(JSON.stringify(data), "json");
  }
  if (payload === false || payload === null) unknownWriteResponse(status, "invalid_response");
  return { record, data, payload };
}

function unknownWriteResponse(status: number, reason: string): never {
  throw new CliError(
    "WRITE_RESULT_UNKNOWN",
    "写请求已发出，响应无法确认写入结果，请先只读核查禅道记录，勿自动重试",
    { http_status: status, reason, retryable: false, requires_human: true },
  );
}

export function inspectWriteResponse(
  response: Response,
  body: string,
  baseUrl: string,
  expectedEntityType?: EntityKind,
  expectedEntityId?: number,
): WriteResponseInspection {
  const status = response.status;
  if (status === 401) throw new CliError("SESSION_EXPIRED");
  if (status === 403) throw new CliError("FORBIDDEN");
  if (status === 404) throw new CliError("NOT_FOUND");
  if (status === 429) throw new CliError("RATE_LIMITED");
  if (status >= 500) unknownWriteResponse(status, "server_error");
  if (status >= 400) throw new CliError("VALIDATION_ERROR");

  const trimmed = body.trim();
  let location: string | null;
  if (status >= 300) {
    location = response.headers.get("location");
    if (!location) unknownWriteResponse(status, "missing_location");
  } else {
    if (!trimmed) unknownWriteResponse(status, "empty_response");
    // 12.5.3 评论成功时由 js::reload('parent') 返回带固定页头的独立脚本。
    const header = "<html><meta charset='utf-8'/><style>body{background:white}</style>";
    const command = trimmed.startsWith(header) ? trimmed.slice(header.length) : trimmed;
    const script =
      /^<script(?:\s+type=["']text\/javascript["'])?\s*>([\s\S]*?)<\/script>$/i
        .exec(command)?.[1]
        ?.trim() ?? trimmed;
    location =
      /^(?:(?:parent|self|window)\.)?location(?:\.href)?\s*=\s*(['"])([^'"]+)\1\s*;?$/i.exec(
        script,
      )?.[2] ?? null;
    if (
      script === "if(parent !== window) parent.location.reload(true);" ||
      /^(?:(?:parent|self|window)\.)?location\.reload\s*\(\s*(?:true)?\s*\)\s*;?$/i.test(script)
    ) {
      return { httpStatus: status, createdIds: [], locate: null, uploadedUrl: null };
    }
  }

  const inspectRedirect = (raw: string, label: string, saved = false) => {
    const locate = assertSameOriginResponseUrl(raw, baseUrl, label);
    if (DENY_URL_PATTERN.test(locate)) throw new CliError("FORBIDDEN");
    if (LOGIN_URL_PATTERN.test(locate)) throw new CliError("SESSION_EXPIRED");
    const id = extractEntityIdFromUrl(locate, expectedEntityType, baseUrl);
    // 12.5.3 拆分子任务后返回项目需求列表，创建编号仍须从本人创建列表核实。
    const toStoryList =
      saved &&
      expectedEntityType === "task" &&
      expectedEntityId === undefined &&
      isListRedirect(locate, "story");
    if (
      (status >= 300 && status !== 302 && status !== 303) ||
      (id === null
        ? !toStoryList && !isListRedirect(locate, expectedEntityType)
        : expectedEntityId !== undefined && id !== expectedEntityId)
    ) {
      unknownWriteResponse(status, "unexpected_redirect");
    }
    return { locate, id };
  };
  if (location) {
    const { locate, id } = inspectRedirect(location, "Location");
    return { httpStatus: status, createdIds: id === null ? [] : [id], locate, uploadedUrl: null };
  }

  const { record, data, payload } = parseWriteJson(trimmed, status);
  const ids = new Set<number>();
  let locate: string | null = null;
  for (const [label, candidate] of [
    ["locate", record.locate],
    ["load", record.load],
    ["data.locate", data?.locate],
    ["data.load", data?.load],
  ] as const) {
    if (typeof candidate !== "string" || !candidate.trim()) continue;
    const target = inspectRedirect(candidate.trim(), label, record.result === "success");
    locate ??= target.locate;
    if (target.id !== null) ids.add(target.id);
  }
  if (
    record.data !== undefined &&
    payload !== true &&
    !locate &&
    ![record.result, data?.status, data?.result].some(
      (value) => value === true || value === "success",
    )
  ) {
    unknownWriteResponse(status, "missing_write_result");
  }
  // 12.5.3 去重后返回 success 和原单详情地址，不能把该编号作为新建结果。
  const message = data?.message ?? record.message;
  if (
    typeof message === "string" &&
    /已有相同(?:标题|標題)的|has the same title as a file existed\./i.test(message) &&
    ids.size > 0
  ) {
    throw new CliError("STATE_CONFLICT", "服务端已存在同名记录，本次未创建新单据", {
      reason: "existing_record",
      server_excerpt: sanitize(message).trim().slice(0, 240),
    });
  }

  const keys = expectedEntityType ? [`${expectedEntityType}ID`] : ["bugID", "taskID", "storyID"];
  let uploadedUrl: string | null = null;
  for (const source of [record, data]) {
    if (!source) continue;
    const candidates = keys.map((key) => source[key]);
    if (typeof source.url === "string" && source.url.trim()) {
      const url = assertSameOriginResponseUrl(source.url.trim(), baseUrl, "url");
      uploadedUrl ??= url;
      candidates.push(extractEntityIdFromUrl(url, expectedEntityType, baseUrl));
    }
    // 更新响应中的通用 id 可能属于评论或附件，只有创建时才用于回查。
    if (expectedEntityId === undefined) {
      candidates.push(source.id, source.objectID);
      if (Array.isArray(source.ids)) candidates.push(...source.ids);
    }
    for (const value of candidates) {
      const id = parsePositiveInt(value);
      if (id === null) continue;
      if (expectedEntityId !== undefined && id !== expectedEntityId) {
        unknownWriteResponse(status, "conflicting_ids");
      }
      ids.add(id);
    }
  }
  return { httpStatus: status, createdIds: [...ids], locate, uploadedUrl };
}

// 发起单次非幂等写 POST 请求（绝不自动重试）；支持 URL 表单与原生 multipart/form-data 双编码。
export async function sendWritePost(
  options: SendWritePostOptions,
): Promise<WriteResponseInspection> {
  const ownsDispatcher = !options.dispatcher;
  const dispatcher = options.dispatcher ?? (await createSafeDispatcher(options.config));
  const attachments = options.attachments ?? [];
  const useMultipart = Boolean(options.forceMultipart) || attachments.length > 0;
  const refererUrl = buildSiteUrl(options.config.base_url, options.refererPath);
  const endpointUrl = buildSiteUrl(options.config.base_url, options.endpoint);

  const headers: Record<string, string> = {
    Cookie: `zentaosid=${options.getSid()}`,
    "X-Requested-With": "XMLHttpRequest",
    Referer: refererUrl,
  };

  let body: BodyInit;
  if (useMultipart) {
    body = buildMultipartBody(
      options.payload,
      options.uidValue,
      options.csrfTokens,
      attachments,
      options.fileFieldName ?? "files[]",
    );
  } else {
    headers["Content-Type"] = "application/x-www-form-urlencoded; charset=UTF-8";
    body = buildUrlEncodedBody(options.payload, options.uidValue, options.csrfTokens).toString();
  }

  try {
    const timeoutMs = useMultipart ? WRITE_MULTIPART_TIMEOUT_MS : WRITE_POST_TIMEOUT_MS;
    const fetchInit: RequestInit & { dispatcher?: unknown } = {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      headers,
      body,
      ...(dispatcher ? { dispatcher } : {}),
    };
    const response = await fetch(endpointUrl, fetchInit);
    const responseText = await readResponseBounded(response, MAX_WRITE_RESPONSE_BYTES);
    if (options.fileFieldName === "imgFile" && response.ok) {
      const text = responseText.trim();
      const record: unknown = text.startsWith("{") ? JSON.parse(text) : null;
      if (!record || typeof record !== "object" || !("error" in record)) {
        // 登录页、权限跳转和普通失败信封沿用写请求分类，成功信封也不能代替图片地址。
        parseWriteJson(text, response.status);
        unknownWriteResponse(response.status, "invalid_image_response");
      }
      if (record.error === 1) {
        const message = "message" in record ? record.message : undefined;
        throw new CliError("VALIDATION_ERROR", "禅道拒绝上传正文图片", {
          ...(typeof message === "string"
            ? { server_excerpt: sanitize(message).trim().slice(0, 240) }
            : {}),
        });
      }
      if (record.error !== 0 || !("url" in record) || typeof record.url !== "string") {
        unknownWriteResponse(response.status, "invalid_image_response");
      }
      const uploadedUrl = assertSameOriginResponseUrl(record.url, options.config.base_url, "url");
      if (!/^\/file-read-[1-9]\d*\.(?:png|jpe?g|gif|webp)$/i.test(uploadedUrl)) {
        unknownWriteResponse(response.status, "invalid_image_url");
      }
      return {
        httpStatus: response.status,
        createdIds: [],
        locate: null,
        uploadedUrl,
      };
    }
    return inspectWriteResponse(
      response,
      responseText,
      options.config.base_url,
      options.expectedEntityType,
      options.expectedEntityId,
    );
  } catch (error) {
    if (error instanceof CliError) {
      throw error;
    }
    throw new CliError(
      "WRITE_RESULT_UNKNOWN",
      "写请求已发出但未收到明确响应，结果未知，严禁自动重试，请核对禅道状态",
      { retryable: false, requires_human: true },
    );
  } finally {
    if (ownsDispatcher) {
      await dispatcher?.destroy();
    }
  }
}
