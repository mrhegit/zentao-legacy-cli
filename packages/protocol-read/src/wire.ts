import { createHash } from "node:crypto";
import { CliError } from "@ztcli/domain";
import { sanitize } from "@ztcli/security";
import { load } from "cheerio";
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

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // 解析异常的原始 message 可能带有会话或业务正文。
    throw new CliError("PROTOCOL_PARSE_ERROR", "响应不是有效 JSON");
  }
}

function rejectMessage(message: unknown): never {
  const fields =
    message && typeof message === "object" && !Array.isArray(message)
      ? Object.keys(message).filter((name) => /^[a-zA-Z][\w[\]-]*$/.test(name))
      : [];
  const raw = typeof message === "string" ? message : JSON.stringify(message ?? "");
  const $ = load(raw, {}, false);
  $("script,style").remove();
  const detail = sanitize($.text().replace(/\s+/g, " ").trim());
  if (/登录已超时|会话已过期|请先登录|请重新登[录入]|session expired|login required/i.test(detail))
    throw new CliError("SESSION_EXPIRED");
  if (/没有权限|无权访问|没有访问权限|permission denied/i.test(detail))
    throw new CliError("FORBIDDEN");
  const conflict =
    /状态冲突|已经?(?:被|完成|关闭|解决|修改)|state conflict|already (?:closed|finished|resolved|modified)/i.test(
      detail,
    );
  throw new CliError(conflict ? "STATE_CONFLICT" : "VALIDATION_ERROR", undefined, {
    fields,
    server_excerpt: detail.slice(0, 240),
  });
}

const denyPathPattern = /(?:\/user-deny(?:[-.?/]|$)|\buser-deny(?:[-.]|$)|[?&]m=user&f=deny\b)/i;

// HTTP 状态、重定向由传输层先判定；这里绝不解释执行来自页面的脚本。
export function normalizeResponse(body: string, format: "json" | "html" = "json"): unknown {
  const text = body.trim();
  if (text.startsWith("<") || /^(?:window\.|self\.|parent\.|js::|alert\()/.test(text)) {
    const $ = load(text);
    const script = text.startsWith("<") ? $("script").text() : text;
    if (denyPathPattern.test(script)) {
      throw new CliError("FORBIDDEN");
    }
    const hasLoginForm = $('form#login,form[action*="user-login"]').length > 0;
    const hasMainForm =
      text.startsWith("<") &&
      $("form")
        .toArray()
        .some(
          (form) =>
            !$(form).is('#login,[action*="user-login"]') &&
            $(form).find("input[name],textarea[name],select[name]").length > 0,
        );
    // 仅当存在登录表单、脚本指向登录地址或页面缺少业务主表单时才判定会话过期，避免误伤正常表单页脚本。
    if (
      hasLoginForm ||
      /(?:user-login|[?&]f=login\b)/i.test(script) ||
      (!hasMainForm && /(?:self|parent)\.location\b/i.test(script))
    ) {
      throw new CliError("SESSION_EXPIRED", undefined, { login_redirect: true });
    }
    const alert = /(?:alert|js::error)\s*\(\s*(['"])((?:\\.|[^\\])*?)\1\s*[,)]/is.exec(script);
    if (alert) {
      const unescaped = alert[2]
        .replace(/\\(['"\\])/g, "$1")
        .replace(/\\n/g, " ")
        .replace(/\\r/g, "");
      rejectMessage(unescaped);
    }
    if (!hasMainForm && /\b(?:location(?:\.href)?\s*=|(?:reload|alert)\s*\()/i.test(script))
      throw new CliError("PROTOCOL_PARSE_ERROR", "响应需要回读确认，未接受脚本指示的跳转");
    if (format === "html") return text;
    throw new CliError("PROTOCOL_PARSE_ERROR", "预期 JSON，却收到了页面");
  }
  if (format === "html" && text === "") return "";
  const envelope = z.record(z.string(), z.unknown()).safeParse(parseJson(text));
  if (!envelope.success) throw new CliError("PROTOCOL_PARSE_ERROR");
  const { status, result, data, md5, message, reason, locate, load: redirect } = envelope.data;
  if (typeof data === "string" && md5 != null && md5 !== "") {
    const digest = createHash("md5").update(data, "utf8").digest("hex");
    if (typeof md5 !== "string" || digest !== md5.toLowerCase())
      throw new CliError("PROTOCOL_INTEGRITY_ERROR");
  }
  if (
    [locate, redirect].some((value) => typeof value === "string" && denyPathPattern.test(value))
  ) {
    throw new CliError("FORBIDDEN");
  }
  if (
    [locate, redirect].some(
      (value) => typeof value === "string" && /user-login|[?&]f=login\b/i.test(value),
    )
  ) {
    throw new CliError("SESSION_EXPIRED", undefined, { login_redirect: true });
  }
  if (
    [status, result].some(
      (value) => value === false || value === "fail" || value === "error" || value === "failed",
    )
  ) {
    rejectMessage(message ?? reason);
  }
  if (format === "html" || (status !== "success" && result !== "success" && result !== true))
    throw new CliError("PROTOCOL_PARSE_ERROR", "缺少可识别的成功标记");
  if (data === undefined) return envelope.data;
  const payload = typeof data === "string" ? parseJson(data) : data;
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
