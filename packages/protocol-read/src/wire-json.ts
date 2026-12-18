import { createHash } from "node:crypto";
import { CliError } from "@ztcli/domain";
import { sanitize } from "@ztcli/security";
import { z } from "zod";

export const phpBool = (defaultVal = false) =>
  z.preprocess(
    (value) => {
      if (value == null) return defaultVal;
      if (typeof value === "number") return value !== 0;
      if (typeof value === "string") {
        const trimmed = value.trim();
        return trimmed === "" ? defaultVal : trimmed;
      }
      return value;
    },
    z.union([z.boolean(), z.stringbool()]),
  );

function numeric(value: unknown): unknown {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed === "" ? "" : Number(trimmed);
  }
  return value;
}

export const phpInt = () => z.preprocess(numeric, z.int());
export const phpIntOptional = (fallback: number | null = null) =>
  z.preprocess((value) => {
    if (value == null || value === false) return fallback;
    const parsed = numeric(value);
    return parsed === "" ? fallback : parsed;
  }, z.int().nullable());
export const phpFloat = (fallback = 0) =>
  z.preprocess((value) => {
    if (value == null || value === false) return fallback;
    const parsed = numeric(value);
    return parsed === "" ? fallback : parsed;
  }, z.number());
export const phpString = () =>
  z.preprocess((value) => (value == null || value === false ? "" : String(value)), z.string());
// PHP 顺序数字键关联数组会被序列化为 JSON 数组，统一按索引还原为键值字典。
export const phpMapOrEmptyArray = <T extends z.ZodType>(schema: T) =>
  z.preprocess(
    (value) => {
      if (value == null || value === false) return {};
      if (Array.isArray(value))
        return Object.fromEntries(value.map((item, index) => [String(index), item]));
      return value;
    },
    z.record(z.string(), schema),
  );
export const phpNullableDate = () =>
  z.preprocess((value) => {
    if (typeof value !== "string") return null;
    const s = value.trim();
    return s === "" || s.startsWith("0000-00-00") ? null : s;
  }, z.string().nullable());

export const notFoundMessages = new Set([
  "Not found!",
  "抱歉，您访问的对象并不存在！",
  "抱歉，您訪問的對象並不存在！",
]);

export const denyPathPattern =
  /(?:\/user-deny(?:[-.?/]|$)|\buser-deny(?:[-.]|$)|[?&]m=user&f=deny\b)/i;
export const DETAIL_PAGE_SELECTOR = "#mainContent .main-col, .main-content, .detail-content";

export class HtmlParserRequiredError extends Error {
  constructor() {
    super("html_parser_required");
  }
}

export function isHtmlOrScriptResponse(text: string): boolean {
  return (
    text.startsWith("<") ||
    /^(?:window\.|self\.|parent\.|js::|alert\(|if\s*\(\s*(?:(?:window|self|parent)\.)?confirm\s*\(|confirm\s*\()/i.test(
      text,
    )
  );
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // 解析异常的原始 message 可能带有会话或业务正文。
    throw new CliError("PROTOCOL_PARSE_ERROR", "响应不是有效 JSON");
  }
}

export type HtmlTextExtractor = (raw: string) => string;

export function rejectWireMessage(message: unknown, extractHtmlText?: HtmlTextExtractor): never {
  const fields =
    message && typeof message === "object" && !Array.isArray(message)
      ? Object.keys(message).filter((name) => /^[a-zA-Z][\w[\]-]*$/.test(name))
      : [];
  const raw = typeof message === "string" ? message : JSON.stringify(message ?? "");
  let plain: string;
  if (extractHtmlText) {
    plain = extractHtmlText(raw);
  } else if (/[<&]/.test(raw)) {
    throw new HtmlParserRequiredError();
  } else {
    plain = raw;
  }
  const detail = sanitize(plain.replace(/\s+/g, " ").trim());
  if (/登录已超时|会话已过期|请先登录|请重新登[录入]|session expired|login required/i.test(detail))
    throw new CliError("SESSION_EXPIRED");
  if (/没有权限|无权访问|没有访问权限|permission denied/i.test(detail))
    throw new CliError("FORBIDDEN");
  if (notFoundMessages.has(detail)) throw new CliError("NOT_FOUND");
  const conflict =
    /状态冲突|已经?(?:被|完成|关闭|解决|修改)|state conflict|already (?:closed|finished|resolved|modified)/i.test(
      detail,
    );
  throw new CliError(conflict ? "STATE_CONFLICT" : "VALIDATION_ERROR", undefined, {
    fields,
    server_excerpt: detail.slice(0, 240),
  });
}

export function decodeWireEnvelope(
  text: string,
  format: "json" | "html",
  extractHtmlText?: HtmlTextExtractor,
): unknown {
  const envelope = z.record(z.string(), z.unknown()).safeParse(parseJson(text));
  if (!envelope.success) throw new CliError("PROTOCOL_PARSE_ERROR");
  const { status, result, data, md5, message, reason, locate, load: redirect } = envelope.data;
  if (typeof data === "string" && md5 != null && md5 !== "") {
    const digest = createHash("md5").update(data, "utf8").digest("hex");
    if (typeof md5 !== "string" || digest !== md5.toLowerCase())
      throw new CliError("PROTOCOL_INTEGRITY_ERROR");
  }
  const success = status === "success" || result === "success" || result === true;
  const payload = success && typeof data === "string" ? parseJson(data) : data;
  // 某些接口把权限跳转放在成功响应的 data 中。
  const targets = [locate, redirect];
  if (payload && typeof payload === "object") {
    if ("locate" in payload) targets.push(payload.locate);
    if ("load" in payload) targets.push(payload.load);
  }
  if (targets.some((value) => typeof value === "string" && denyPathPattern.test(value))) {
    throw new CliError("FORBIDDEN");
  }
  if (
    targets.some((value) => typeof value === "string" && /user-login|[?&]f=login\b/i.test(value))
  ) {
    throw new CliError("SESSION_EXPIRED", undefined, { login_redirect: true });
  }
  if (
    [status, result].some(
      (value) => value === false || value === "fail" || value === "error" || value === "failed",
    )
  ) {
    rejectWireMessage(message ?? reason, extractHtmlText);
  }
  if (format === "html" || !success)
    throw new CliError("PROTOCOL_PARSE_ERROR", "缺少可识别的成功标记");
  if (data === undefined) return envelope.data;
  if (
    payload &&
    typeof payload === "object" &&
    (("loginExpired" in payload &&
      [true, 1, "1", "true"].includes(payload.loginExpired as string)) ||
      ("title" in payload && ["用户登录", "User Login"].includes(String(payload.title))))
  ) {
    throw new CliError("SESSION_EXPIRED");
  }
  return payload;
}

export function decodeJsonBody(
  text: string,
  format: "json" | "html",
  extractHtmlText?: HtmlTextExtractor,
): unknown {
  if (format === "html" && text === "") return "";
  // 12.5.3 的详情和列表接口会把错误提示与跳转连续输出为两个带摘要的 JSON。
  const boundary = format === "json" ? text.search(/}\s*\{\s*"status"/) : -1;
  if (boundary !== -1) {
    const first = decodeWireEnvelope(text.slice(0, boundary + 1), "json", extractHtmlText);
    const second = decodeWireEnvelope(text.slice(boundary + 1), "json", extractHtmlText);
    const error = z.object({ result: z.string().optional(), message: z.string() }).safeParse(first);
    const redirect = z.object({ locate: z.string() }).safeParse(second);
    if (error.success && redirect.success) {
      const { result, message } = error.data;
      const { locate } = redirect.data;
      if (result === "fail" && locate === "back" && notFoundMessages.has(message)) {
        throw new CliError("NOT_FOUND");
      }
      if (
        /^(?:您无权访问该|您無權訪問該|Your access to .+ is denied|You have no access to )/i.test(
          message,
        ) &&
        /\/(?:project|product)(?:\/|-index\.html)$/i.test(locate)
      ) {
        throw new CliError("FORBIDDEN");
      }
    }
    throw new CliError("PROTOCOL_PARSE_ERROR", "无法识别连续返回的两段 JSON");
  }
  return decodeWireEnvelope(text, format, extractHtmlText);
}

// 仅处理纯 JSON 响应的轻量解析入口（不依赖 cheerio）；遇 HTML/脚本或含标签的错误提示时抛出 HtmlParserRequiredError。
export function normalizeJsonFast(body: string): unknown {
  const text = body.trim();
  if (isHtmlOrScriptResponse(text)) {
    throw new HtmlParserRequiredError();
  }
  return decodeJsonBody(text, "json");
}
