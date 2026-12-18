import { CliError } from "@ztcli/domain";
import { sanitize } from "@ztcli/security";
import { load } from "cheerio";
import {
  DETAIL_PAGE_SELECTOR,
  decodeJsonBody,
  denyPathPattern,
  isHtmlOrScriptResponse,
  rejectWireMessage,
} from "./wire-json.js";

export {
  DETAIL_PAGE_SELECTOR,
  phpBool,
  phpFloat,
  phpInt,
  phpIntOptional,
  phpMapOrEmptyArray,
  phpNullableDate,
  phpString,
} from "./wire-json.js";

function extractHtmlText(raw: string): string {
  const $ = load(raw, {}, false);
  $("script,style").remove();
  return $.text();
}

// HTTP 状态、重定向由传输层先判定；这里绝不解释执行来自页面的脚本。
export function normalizeResponse(
  body: string,
  format: "json" | "html" = "json",
  probeAction?: string,
): unknown {
  const text = body.trim();
  if (isHtmlOrScriptResponse(text)) {
    const $ = load(text);
    let script = text.startsWith("<") ? $("script").text() : text;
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
    // 优先识别明确登录页或脚本跳转登录地址。
    if (hasLoginForm || /(?:user-login|[?&]f=login\b)/i.test(script)) {
      throw new CliError("SESSION_EXPIRED", undefined, { login_redirect: true });
    }
    // 详情页可无评论表单。只识别独立响应指令，避免把回调和函数定义当成即时跳转。
    if (
      format === "html" &&
      probeAction === "view" &&
      !hasMainForm &&
      $(DETAIL_PAGE_SELECTOR).length
    ) {
      script = $("script")
        .filter((_, el) =>
          /^\s*(?:if\s*\(\s*)?(?:(?:window|parent|self)\.)?(?:js::|(?:alert|confirm|reload)\s*\(|location\s*[.=])/i.test(
            $(el).text(),
          ),
        )
        .text();
    }
    // 无主表单页时先识别禅道旧版二次确认脚本（如 if(confirm('...')) ...），避免与后续 alert 混排时误分类为参数校验错误。
    if (!hasMainForm) {
      const confirmMatch =
        /(?:(?:window\.|self\.|parent\.)?confirm|js::confirm)\s*\(\s*(['"])((?:\\.|[^\\])*?)\1\s*[,)]/is.exec(
          script,
        );
      if (confirmMatch) {
        const unescaped = confirmMatch[2]
          .replace(/\\(['"\\])/g, "$1")
          .replace(/\\n/g, " ")
          .replace(/\\r/g, "");
        const promptText = sanitize(extractHtmlText(unescaped).replace(/\s+/g, " ").trim()).slice(
          0,
          240,
        );
        throw new CliError("STATE_CONFLICT", "服务端要求交互确认，已停止执行", {
          server_confirm_prompt: promptText,
          server_excerpt: promptText,
        });
      }
    }
    // 表单内的上传、模板校验函数也含提示语，只识别脚本开头直接返回的错误。
    const alertScript =
      format === "html" && hasMainForm
        ? $("script")
            .filter((_, el) => /^\s*(?:window\.)?(?:alert|js::error)\s*\(/i.test($(el).text()))
            .text()
        : script;
    const alert = /(?:alert|js::error)\s*\(\s*(['"])((?:\\.|[^\\])*?)\1\s*[,)]/is.exec(alertScript);
    if (alert) {
      const unescaped = alert[2]
        .replace(/\\(['"\\])/g, "$1")
        .replace(/\\n/g, " ")
        .replace(/\\r/g, "");
      rejectWireMessage(unescaped, extractHtmlText);
    }
    if (!hasMainForm) {
      if (format === "html" && /(?:self|parent)\.location\b/i.test(script)) {
        throw new CliError("SESSION_EXPIRED", undefined, { login_redirect: true });
      }
      if (/\b(?:location(?:\.href)?\s*=|(?:reload|alert)\s*\()/i.test(script)) {
        throw new CliError("PROTOCOL_PARSE_ERROR", "响应需要回读确认，未接受脚本指示的跳转");
      }
    }
    if (format === "html") return text;
    throw new CliError("PROTOCOL_PARSE_ERROR", "预期 JSON，却收到了页面");
  }
  return decodeJsonBody(text, format, extractHtmlText);
}
