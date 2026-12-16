import { randomUUID } from "node:crypto";
import { CliError } from "@ztcli/domain";

const JAVASCRIPT_URI_PATTERN = /^(?:javascript|vbscript)\s*:/i;
const DATA_URI_PATTERN = /^data\s*:/i;
const CODE_INDENT = /^(?: {4}| {0,3}\t)/;
const CODE_FENCE = /^(?:>\s*)*(?:(?:[-*+]|\d+\.)\s+)?(`{3,}|~{3,})/;

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function compileInlineEmphasis(escaped: string): string {
  return escaped
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(/__([^_\n]+)__/g, "<strong>$1</strong>")
    .replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, "<em>$1</em>")
    .replace(/(?<![A-Za-z0-9_])_([^_\n]+)_(?![A-Za-z0-9_])/g, "<em>$1</em>");
}

function compileNonCodeInline(segment: string, images?: Map<string, string>): string {
  const tokens: string[] = [];
  let idx = 0;
  const linkOrImagePattern = /(\\!|!?)\[([^\]]*)\]\((<[^>\n]+>|[^)\s]+)(?:[ \t]+"([^"\n]*)")?\)/g;
  if (images && /(?<!\\)!\[[^\]]*\]\(/.test(segment.replace(linkOrImagePattern, ""))) {
    throw new CliError(
      "INVALID_ARGUMENT",
      "无法识别 Markdown 图片，请用 ![说明](相对路径)，含空格的路径请用尖括号包裹",
    );
  }
  for (const match of segment.matchAll(linkOrImagePattern)) {
    const matchIndex = match.index ?? 0;
    if (matchIndex > idx) {
      tokens.push(compileInlineEmphasis(escapeHtml(segment.slice(idx, matchIndex))));
    }
    if (match[1] === "\\!") {
      tokens.push(escapeHtml(match[0].slice(1)));
      idx = matchIndex + match[0].length;
      continue;
    }
    const isImage = match[1] === "!";
    const label = match[2] ?? "";
    const target = match[3];
    const url = (
      target.startsWith("<") && target.endsWith(">") ? target.slice(1, -1) : target
    ).trim();

    if (DATA_URI_PATTERN.test(url)) {
      throw new CliError("VALIDATION_ERROR", "富文本链接或图片禁止使用 data: 协议");
    }
    if (JAVASCRIPT_URI_PATTERN.test(url)) {
      throw new CliError("VALIDATION_ERROR", "富文本链接禁止使用 javascript: 或 vbscript: 协议");
    }

    if (isImage && images && !/^https?:\/\//i.test(url)) {
      let path: string;
      try {
        path = decodeURIComponent(url).trim();
      } catch {
        throw new CliError("INVALID_ARGUMENT", "Markdown 图片路径编码无效");
      }
      if (/^\/|[:\\]|(?:^|\/)\.\.(?:\/|$)/.test(path)) {
        throw new CliError("POLICY_DENIED", "仅允许正文目录内的相对图片路径");
      }
      // 只替换本次编译生成的标记，避免改动编辑时保留的原始 HTML。
      const token = images.get(path) ?? `ztcli-image:${randomUUID()}`;
      images.set(path, token);
      const title = match[4] ? ` title="${escapeHtml(match[4])}"` : "";
      tokens.push(`<img src="${token}" alt="${escapeHtml(label)}"${title} />`);
    } else if (isImage) {
      tokens.push(escapeHtml(label ? `[图片: ${label}]` : "[图片]"));
    } else {
      const parsed = URL.parse(url);
      if (
        parsed &&
        (parsed.protocol === "http:" || parsed.protocol === "https:") &&
        !parsed.username &&
        !parsed.password
      ) {
        const safeHref = escapeHtml(parsed.toString());
        const safeLabel = compileInlineEmphasis(escapeHtml(label || parsed.toString()));
        tokens.push(`<a href="${safeHref}">${safeLabel}</a>`);
      } else {
        tokens.push(escapeHtml(match[0]));
      }
    }
    idx = matchIndex + match[0].length;
  }
  if (idx < segment.length) {
    tokens.push(compileInlineEmphasis(escapeHtml(segment.slice(idx))));
  }
  return tokens.join("");
}

function compileInlineMarkdown(raw: string, images?: Map<string, string>): string {
  const parts: string[] = [];
  let cursor = 0;
  // 只把相同长度的反引号串配对，代码示例中的图片不能进入上传清单。
  for (const span of raw.matchAll(/(?<![`\\])(`+)(?!`)(.+?)(?<!`)\1(?!`)/gs)) {
    parts.push(compileNonCodeInline(raw.slice(cursor, span.index), images));
    parts.push(`<code>${escapeHtml(span[2].replaceAll("\n", " "))}</code>`);
    cursor = span.index + span[0].length;
  }
  parts.push(compileNonCodeInline(raw.slice(cursor), images));
  return parts.join("");
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
  return trimmed.split("|").map((cell) => cell.trim());
}

function isTableSeparatorLine(line: string): boolean {
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function isBlockStart(line: string, nextLine: string | undefined): boolean {
  const trimmed = line.trim();
  if (trimmed.length === 0 || CODE_INDENT.test(line)) return true;
  if (CODE_FENCE.test(trimmed)) return true;
  if (/^#{1,6}\s+/.test(trimmed)) return true;
  if (/^[-*+]\s+/.test(trimmed)) return true;
  if (/^\d+\.\s+/.test(trimmed)) return true;
  if (trimmed.includes("|") && nextLine !== undefined && isTableSeparatorLine(nextLine)) {
    return true;
  }
  return false;
}

// 纯文本模式：HTML 实体转义与 <br /> 换行，不解析 Markdown 语法。
export function compilePlainTextToSafeHtml(text: string): string {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (normalized.length === 0) return "";
  return escapeHtml(normalized).replaceAll("\n", "<br />");
}

// 安全 Markdown 到 KindEditor HTML 编译器：全部文本经 HTML 转义，放行 http/https 链接，禁 javascript:/data:。
export function compileMarkdownToSafeHtml(md: string, images?: Map<string, string>): string {
  const inline = (text: string) => compileInlineMarkdown(text, images);
  const normalized = md.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (normalized.trim().length === 0) {
    return "";
  }

  const lines = normalized.split("\n");
  const blocks: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    if (trimmed.length === 0) {
      i++;
      continue;
    }

    // 1. 缩进与围栏代码块
    if (CODE_INDENT.test(line)) {
      const codeLines: string[] = [];
      while (i < lines.length && CODE_INDENT.test(lines[i])) {
        codeLines.push(lines[i++].replace(CODE_INDENT, ""));
      }
      blocks.push(`<pre><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
      continue;
    }
    const fenceMatch = CODE_FENCE.exec(trimmed);
    if (fenceMatch?.[1]) {
      const fenceChar = fenceMatch[1][0];
      const fenceLen = fenceMatch[1].length;
      const quoted = trimmed.startsWith(">");
      const codeLines: string[] = [];
      i++;
      while (i < lines.length) {
        let current = lines[i] ?? "";
        if (quoted) {
          if (!current.trimStart().startsWith(">")) break;
          current = current.replace(/^\s*(?:> ?)+/, "");
        }
        const currentTrimmed = current.trim();
        const isClosing =
          (fenceChar === "`" ? /^`{3,}$/.test(currentTrimmed) : /^~{3,}$/.test(currentTrimmed)) &&
          currentTrimmed.length >= fenceLen;
        if (isClosing) {
          i++;
          break;
        }
        codeLines.push(current);
        i++;
      }
      blocks.push(`<pre><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
      continue;
    }

    // 2. 表格
    const nextLine = lines[i + 1];
    if (trimmed.includes("|") && nextLine !== undefined && isTableSeparatorLine(nextLine)) {
      const headers = splitTableRow(trimmed);
      i += 2;
      const rows: string[] = [
        `<tr>${headers.map((cell) => `<th>${inline(cell)}</th>`).join("")}</tr>`,
      ];
      while (i < lines.length) {
        const rowLine = (lines[i] ?? "").trim();
        if (rowLine.length === 0 || !rowLine.includes("|") || CODE_INDENT.test(lines[i])) break;
        const cells = splitTableRow(rowLine);
        rows.push(`<tr>${cells.map((cell) => `<td>${inline(cell)}</td>`).join("")}</tr>`);
        i++;
      }
      blocks.push(`<table>${rows.join("")}</table>`);
      continue;
    }

    // 3. 标题
    const headingMatch = /^#{1,6}\s+(.+)$/.exec(trimmed);
    if (headingMatch?.[1]) {
      blocks.push(`<p><strong>${inline(headingMatch[1].trim())}</strong></p>`);
      i++;
      continue;
    }

    // 4. 无序列表
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length) {
        const itemMatch = /^\s*[-*+]\s+(.+)$/.exec(lines[i] ?? "");
        if (!itemMatch?.[1] || CODE_INDENT.test(lines[i]) || CODE_FENCE.test(lines[i].trim()))
          break;
        items.push(`<li>${inline(itemMatch[1].trim())}</li>`);
        i++;
      }
      blocks.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    // 5. 有序列表
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length) {
        const itemMatch = /^\s*\d+\.\s+(.+)$/.exec(lines[i] ?? "");
        if (!itemMatch?.[1] || CODE_INDENT.test(lines[i]) || CODE_FENCE.test(lines[i].trim()))
          break;
        items.push(`<li>${inline(itemMatch[1].trim())}</li>`);
        i++;
      }
      blocks.push(`<ol>${items.join("")}</ol>`);
      continue;
    }

    // 6. 普通段落
    const paraLines: string[] = [];
    while (i < lines.length) {
      const current = lines[i] ?? "";
      if (paraLines.length > 0 && isBlockStart(current, lines[i + 1])) {
        break;
      }
      paraLines.push(current.trim());
      i++;
    }
    blocks.push(`<p>${inline(paraLines.join("\n")).replaceAll("\n", "<br />")}</p>`);
  }

  return blocks.join("\n");
}
