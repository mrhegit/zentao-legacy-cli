import { stripVTControlCharacters } from "node:util";

const mask = "[已脱敏]";
const sensitiveKey =
  /^(?:zentao_?sid|phpsessid|keep_?login|(?:set_?)?cookie|verify_?rand|(?:proxy_?)?authorization|proxy_?password)$/i;

// 去除终端 ANSI 控制符、剥离超大内联 base64 图片，并脱敏本工具持有的会话与请求凭据；不误伤正常业务正文。
export function sanitize(text: string): string {
  return stripVTControlCharacters(text.replace(/\r\n/g, "\n"))
    .replace(/\p{Cc}/gu, (character) => (character === "\n" || character === "\t" ? character : ""))
    .replace(
      /data:image\/[\w.+-]+(?:;[\w=-]+)*;base64,[A-Za-z0-9+/=]{8,}(?:\r?\n(?:[A-Za-z0-9+/]{16,}={0,2}|[A-Za-z0-9+/]+={1,2})(?=\r?\n|$))*/gi,
      "[已剥离内联图]",
    )
    .replace(/\b([a-z][a-z0-9+.-]{0,30}:\/\/)[^/\s@]+@/gi, `$1${mask}@`)
    .replace(/\b(?:bearer|basic)\s+[\w.+/=_~-]+/gi, mask)
    .replace(/\b(?:set[-_]?cookie|cookie|(?:proxy[-_]?)?authorization)\s*[:=]\s*[^\n]*/gi, mask)
    .replace(
      /["']?\b(?:zentao_?sid|phpsessid|keep[-_]?login|verify_?rand)\b["']?\s*[:=]\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s&,;<>]+)/gi,
      mask,
    );
}

// 在序列化之前递归净化字符串与凭据键，防止正则破坏 JSON 结构。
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
