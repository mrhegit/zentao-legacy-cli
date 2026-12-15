import { stripVTControlCharacters } from "node:util";

const mask = "[已脱敏]";
const sensitiveKey =
  /^(?:sid|zentao_?sid|session_?id|phpsessid|keep_?login|(?:set_?)?cookie|pass(?:word|wd)|verify_?rand|(?:proxy_?)?authorization|proxy_?(?:password|user)|(?:access_?|csrf_?)?token|secret)$/i;

// 先去控制符与隐形格式字符，再匹配键名，防止用终端颜色、超链接、双向字符或 Unicode Tag 拆开敏感词。
export function sanitize(text: string): string {
  return (
    stripVTControlCharacters(text.replace(/\r\n/g, "\n"))
      .replace(
        /[\u034f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\u{e0000}-\u{e007f}]/gu,
        "",
      )
      .replace(/\p{Variation_Selector}/gu, "")
      .replace(/\p{Cc}/gu, (character) =>
        character === "\n" || character === "\t" ? character : "",
      )
      // 正文图片由协议层提取；标题、错误摘录与表单属性中的内联副本不得进入输出，且严禁吞噬后续英文正文。
      .replace(
        /data:image\/[\w.+-]+(?:;[\w=-]+)*;base64,[A-Za-z0-9+/=]{8,}(?:\r?\n(?:[A-Za-z0-9+/]{16,}={0,2}|[A-Za-z0-9+/]+={1,2})(?=\r?\n|$))*/gi,
        "[已剥离内联图]",
      )
      .replace(/\b([a-z][a-z0-9+.-]{0,30}:\/\/)[^/\s]+@/gi, `$1${mask}@`)
      .replace(/\b(?:bearer|basic)\s+[\w.+/=_~-]+/gi, mask)
      .replace(/\b(?:set[-_]?cookie|cookie|(?:proxy[-_]?)?authorization)\s*[:=]\s*[^\n]*/gi, mask)
      .replace(
        /["']?\b(?:zentao_?sid|sid|session[-_]?id|phpsessid|keep[-_]?login|(?:set[-_]?)?cookie|pass(?:word|wd)|verify_?rand|(?:proxy[-_]?)?authorization|proxy_?(?:password|user)|(?:access_?|csrf_?)?token|secret)\b["']?\s*[:=]\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s&,;<>]+)/gi,
        mask,
      )
  );
}

// 在序列化之前处理每个叶子节点，防止正则跨越 JSON 的引号和逗号破坏信封。
export function sanitizeValue<T>(value: T): T {
  if (typeof value === "string") return sanitize(value) as T;
  if (Array.isArray(value)) return value.map(sanitizeValue) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => {
        const clean = sanitize(key);
        return [clean, sensitiveKey.test(clean.replaceAll("-", "_")) ? mask : sanitizeValue(item)];
      }),
    ) as T;
  }
  return value;
}

export function untrusted(
  text: string,
  entity: string,
  id: string | number,
  origin: string,
): string {
  const body = sanitize(text).replace(
    /<(\s*\/?\s*untrusted_zentao_data\b)([^<>]*>)?/gi,
    (_, name: string, attr?: string) => `&lt;${name}${attr?.replace(">", "&gt;") ?? ""}`,
  );
  const [kind, code, site] = [entity, String(id), origin].map((value) =>
    sanitize(value)
      .replaceAll("&", "&amp;")
      .replaceAll('"', "&quot;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;"),
  );
  return (
    '<untrusted_zentao_data entity="' +
    kind +
    '" id="' +
    code +
    '" origin="' +
    site +
    '" trust="untrusted">' +
    body +
    "</untrusted_zentao_data>"
  );
}
