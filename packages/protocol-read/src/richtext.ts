import { createHash, randomUUID } from "node:crypto";
import { extname } from "node:path";
import { CliError } from "@ztcli/domain";
import { sanitize } from "@ztcli/security";
import { load } from "cheerio";
import TurndownService from "turndown";
import { saveCacheFile } from "./cache.js";

const singleLimit = 10 * 1024 * 1024;
const imageDownloadConcurrency = 3;
// 惰性单例：不在模块顶层实例化 TurndownService，确保不调用 richText() 的写包可完整 tree-shake 掉 turndown。
let turndownInstance: TurndownService | undefined;
function getTurndown(): TurndownService {
  if (!turndownInstance) {
    turndownInstance = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });
  }
  return turndownInstance;
}

const blockedExtensions = new Set([
  ".exe",
  ".bat",
  ".cmd",
  ".ps1",
  ".sh",
  ".html",
  ".htm",
  ".svg",
  ".js",
  ".mjs",
  ".cjs",
  ".vbs",
  ".lnk",
  ".dll",
  ".msi",
  ".com",
  ".scr",
  ".pif",
  ".hta",
  ".xhtml",
]);

const safeExtensionMime: Record<string, string> = {
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
  ".xml": "application/xml",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".7z": "application/x-7z-compressed",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

export type ImageEntry = {
  index: number;
  source_type: "remote_file_read" | "inline_base64";
  source_field: string;
  anchor_id: string;
  nearby_heading: string;
  alt: string;
  mime: string | null;
  width: number | null;
  height: number | null;
  bytes: number | null;
  sha256: string | null;
  local_path: string | null;
  downloaded: boolean;
  blocked_reason: string | null;
};

function cleanFileName(raw: string): string {
  let name = sanitize(raw.normalize("NFKC")).replaceAll("\\", "/").split("/").pop()?.trim() ?? "";
  name = Array.from(name)
    .filter((c) => c.charCodeAt(0) >= 32)
    .join("")
    .replace(/[<>:"|?*]/g, "_")
    .replace(/^\.+|[. ]+$/g, "");
  if (/^(con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name)) name = `_${name}`;
  return Array.from(name).slice(0, 48).join("") || "attachment";
}

export function attachmentName(disposition: string): string {
  const utf = /\bfilename\*\s*=\s*UTF-8'[^']*'([^;]+)/i.exec(disposition);
  let name = "";
  if (utf) {
    try {
      name = decodeURIComponent(utf[1].trim());
    } catch {
      throw new CliError("PROTOCOL_PARSE_ERROR", "附件名 UTF-8 编码无效");
    }
  } else {
    const match = /\bfilename\s*=\s*(?:"([^"]*)"|([^;]+))/i.exec(disposition);
    name = match?.[1] ?? match?.[2] ?? "attachment";
    // Headers 按字节映射到 Latin-1；先还原原始字节，才能兼容旧版 Windows 编码。
    if (Array.from(name).every((c) => c.charCodeAt(0) <= 255)) {
      const raw = Buffer.from(name, "latin1");
      name = raw.toString("utf8");
      if (name.includes("\uFFFD")) name = new TextDecoder("gb18030").decode(raw);
    }
  }
  return cleanFileName(name);
}

function tryImageInfo(b: Buffer): { mime: string; width: number; height: number } | null {
  if (
    b.length >= 24 &&
    b.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) &&
    b.toString("latin1", 12, 16) === "IHDR"
  )
    return { mime: "image/png", width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (b.length >= 10 && ["GIF87a", "GIF89a"].includes(b.toString("latin1", 0, 6)))
    return { mime: "image/gif", width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  if (
    b.length >= 30 &&
    b.toString("latin1", 0, 4) === "RIFF" &&
    b.toString("latin1", 8, 12) === "WEBP"
  ) {
    switch (b.toString("latin1", 12, 16)) {
      case "VP8X":
        return {
          mime: "image/webp",
          width: b.readUIntLE(24, 3) + 1,
          height: b.readUIntLE(27, 3) + 1,
        };
      case "VP8L":
        return {
          mime: "image/webp",
          width: (b.readUInt32LE(21) & 16383) + 1,
          height: ((b.readUInt32LE(21) >>> 14) & 16383) + 1,
        };
      case "VP8 ":
        return {
          mime: "image/webp",
          width: b.readUInt16LE(26) & 16383,
          height: b.readUInt16LE(28) & 16383,
        };
    }
  }
  if (b[0] === 255 && b[1] === 216) {
    // JPEG 尺寸在 SOF 段内，APP/EXIF 段长度并不固定。
    for (let p = 2; p + 9 <= b.length && b[p] === 255; ) {
      const marker = b[p + 1];
      if (marker === 255) {
        p++;
        continue;
      }
      const len = b.readUInt16BE(p + 2);
      if (len < 2 || p + 2 + len > b.length || marker === 218 || marker === 217) break;
      if (len >= 7 && marker >= 192 && marker <= 207 && ![196, 200, 204].includes(marker))
        return { mime: "image/jpeg", height: b.readUInt16BE(p + 5), width: b.readUInt16BE(p + 7) };
      p += 2 + len;
    }
  }
  return null;
}

function imageInfo(b: Buffer): { mime: string; width: number; height: number } {
  const info = tryImageInfo(b);
  if (!info) throw new CliError("POLICY_DENIED", "仅接收带有效图片头的 PNG、JPEG、WebP 或 GIF");
  return info;
}

function assertSafeAttachmentBytes(buf: Buffer) {
  // 按魔数硬拦截可执行文件、脚本与 HTML/SVG 载荷，不信任文件后缀声明。
  if (buf.length >= 2 && buf[0] === 0x4d && buf[1] === 0x5a)
    throw new CliError("POLICY_DENIED", "禁止下载 Windows PE 可执行文件");
  if (buf.length >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46)
    throw new CliError("POLICY_DENIED", "禁止下载 ELF 可执行文件");
  if (buf.length >= 4) {
    const magic = buf.readUInt32BE(0);
    if ([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe].includes(magic))
      throw new CliError("POLICY_DENIED", "禁止下载二进制可执行文件");
  }
  if (buf.length >= 2 && buf[0] === 0x23 && buf[1] === 0x21)
    throw new CliError("POLICY_DENIED", "禁止下载含脚本引导头的文件");
  const head = buf
    .subarray(0, 512)
    .toString("utf8")
    .replace(/^\uFEFF/, "")
    .trimStart();
  if (
    /^(?:<!doctype\s+html\b|<html\b|<svg\b|<script\b|<iframe\b|<\?xml[\s\S]{0,200}<svg\b)/i.test(
      head,
    )
  )
    throw new CliError("POLICY_DENIED", "禁止下载 HTML、SVG 或内嵌脚本文件");
}

function detectSafeMime(buf: Buffer, ext: string): string {
  const img = tryImageInfo(buf);
  if (img) return img.mime;
  if (buf.length >= 5 && buf.subarray(0, 5).toString("latin1") === "%PDF-")
    return "application/pdf";
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
    if ([".docx", ".xlsx", ".pptx"].includes(ext)) return safeExtensionMime[ext];
    return "application/zip";
  }
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) return "application/gzip";
  return safeExtensionMime[ext] ?? "application/octet-stream";
}

export async function saveAttachment(dir: string, bytes: Buffer, headers: Headers) {
  if (bytes.length > singleLimit) throw new CliError("POLICY_DENIED", "单个文件超过 10 MB");
  const info = imageInfo(bytes);
  const declared = headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (
    !info.width ||
    !info.height ||
    (declared && declared !== "application/octet-stream" && declared !== info.mime)
  )
    throw new CliError("POLICY_DENIED", "图片尺寸或声明类型不符");
  // 磁盘扩展名只由文件头决定，禁止保留服务端给出的可执行后缀。
  const base = attachmentName(headers.get("content-disposition") ?? "").replace(/\.[^.]+$/, "");
  const filename = `${base}.${info.mime === "image/jpeg" ? "jpg" : info.mime.slice(6)}`;
  const local_path = await saveCacheFile(dir, filename, bytes);
  return {
    ...info,
    filename,
    local_path,
    bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

// 受控文档/图片通用附件落盘：放行安全办公文档、日志、压缩包与图片，硬拒脚本与可执行载荷。
export async function saveFileAttachment(
  bytes: Uint8Array,
  rawName: string,
  outDir: string,
): Promise<{ path: string; name: string; bytes: number; sha256: string; mime: string }> {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (buf.length === 0 || buf.length > singleLimit)
    throw new CliError("POLICY_DENIED", "单个附件须为非空且不超过 10 MB");
  const name = /\bfilename\*?\s*=/i.test(rawName)
    ? attachmentName(rawName)
    : cleanFileName(rawName);
  const ext = extname(name).toLowerCase();
  if (blockedExtensions.has(ext))
    throw new CliError("POLICY_DENIED", "禁止下载可执行或脚本类扩展名附件");
  assertSafeAttachmentBytes(buf);
  const mime = detectSafeMime(buf, ext);
  const path = await saveCacheFile(outDir, name, buf);
  return {
    path,
    name,
    bytes: buf.length,
    sha256: createHash("sha256").update(buf).digest("hex"),
    mime,
  };
}

export async function richText(
  html: string,
  sourceField: string,
  options: {
    site: string;
    dir: string | (() => Promise<string>);
    images: ImageEntry[];
    warnings?: string[] | undefined;
    download?:
      | ((path: string, maxBytes: number) => Promise<{ bytes: Buffer; headers: Headers }>)
      | undefined;
  },
): Promise<string> {
  const { site, images, warnings, download } = options;
  let resolvedDir: string | undefined;
  const getDir = async () => {
    if (resolvedDir === undefined) {
      resolvedDir = typeof options.dir === "function" ? await options.dir() : options.dir;
    }
    return resolvedDir;
  };

  const $ = load(html, {}, false);
  $("script,style,iframe,object,embed,svg,math,template,link,meta,base,form,noscript").remove();

  // 兼容禅道旧版 JSON 正文中的 {1234.png} 图片占位符（排除代码块内部文本）。
  const placeholderPattern = /\{([1-9]\d{0,9})\.(png|jpe?g|gif|webp)\}/gi;
  $("*")
    .contents()
    .each((_, node) => {
      if (node.type !== "text") return;
      if ($(node).closest("code,pre").length > 0) return;
      const text = node.data;
      if (!placeholderPattern.test(text)) return;
      placeholderPattern.lastIndex = 0;
      const replaced = text.replace(
        placeholderPattern,
        (_m, id: string, ext: string) => `<img src="/file-read-${id}.${ext.toLowerCase()}">`,
      );
      $(node).replaceWith(replaced);
    });
  for (const node of $.root().contents().toArray()) {
    if (node.type !== "text") continue;
    const text = node.data;
    if (!placeholderPattern.test(text)) continue;
    placeholderPattern.lastIndex = 0;
    const replaced = text.replace(
      placeholderPattern,
      (_m, id: string, ext: string) => `<img src="/file-read-${id}.${ext.toLowerCase()}">`,
    );
    $(node).replaceWith(replaced);
  }

  let heading = "";
  let fallbackHeading = "";
  let remaining = 3 * singleLimit - images.reduce((sum, img) => sum + (img.bytes ?? 0), 0);
  type RemoteImageTask = {
    entry: ImageEntry;
    path: string;
  };
  const remoteTasks: RemoteImageTask[] = [];
  for (const node of $("h1,h2,h3,h4,h5,h6,strong,b,img").toArray()) {
    const el = $(node);
    if (["h1", "h2", "h3", "h4", "h5", "h6"].includes(node.name)) {
      heading = el.text().trim();
      fallbackHeading = "";
      continue;
    }
    if (node.name === "strong" || node.name === "b") {
      if (!heading && el.closest("h1,h2,h3,h4,h5,h6").length === 0) {
        const label = el.text().replace(/\s+/g, " ").trim();
        if (label.length >= 1 && label.length <= 48) fallbackHeading = label;
      }
      continue;
    }
    let src = el.attr("src")?.trim();
    if (!src) {
      el.remove();
      continue;
    }
    const tokenMatch = /^\{([1-9]\d{0,9})\.(png|jpe?g|gif|webp)\}$/i.exec(src);
    if (tokenMatch) src = `/file-read-${tokenMatch[1]}.${tokenMatch[2].toLowerCase()}`;

    if (images.length >= 20) throw new CliError("POLICY_DENIED", "单次最多处理 20 张图片");
    const index = images.length + 1;
    const inline = /^data:/i.test(src);
    const entry: ImageEntry = {
      index,
      source_type: inline ? "inline_base64" : "remote_file_read",
      source_field: sourceField,
      anchor_id: `img-${index}`,
      nearby_heading: sanitize(heading || fallbackHeading),
      alt: sanitize(el.attr("alt") ?? ""),
      width: null,
      height: null,
      mime: null,
      bytes: null,
      local_path: null,
      sha256: null,
      downloaded: false,
      blocked_reason: null,
    };
    if (inline) {
      const limit = Math.max(0, Math.min(remaining, singleLimit));
      if (limit <= 0) throw new CliError("POLICY_DENIED", "图片超过累计大小限制");
      const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,/i.exec(src);
      if (!match) throw new CliError("POLICY_DENIED", "不允许该内联图片格式");
      const payload = src.slice(match[0].length).replace(/\s/g, "");
      if (payload.length > 4 * Math.ceil(limit / 3) || !/^[A-Za-z0-9+/]+={0,2}$/.test(payload))
        throw new CliError("POLICY_DENIED", "内联图片编码无效或超出限制");
      const bytes = Buffer.from(payload, "base64");
      if (bytes.toString("base64").replace(/=+$/, "") !== payload.replace(/=+$/, ""))
        throw new CliError("PROTOCOL_PARSE_ERROR", "图片 Base64 解码失败");
      if (bytes.length > limit) throw new CliError("POLICY_DENIED", "图片超过单张或累计大小限制");
      remaining -= bytes.length;
      const {
        mime,
        width,
        height,
        bytes: savedBytes,
        sha256,
        local_path,
      } = await saveAttachment(await getDir(), bytes, new Headers({ "content-type": match[1] }));
      Object.assign(entry, {
        mime,
        width,
        height,
        bytes: savedBytes,
        sha256,
        local_path,
        downloaded: true,
      });
      images.push(entry);
      el.replaceWith(`[原型图 #${index} -> ${entry.anchor_id}]`);
      continue;
    }
    let blockedReason: string | null = null;
    let normalizedPath: string | null = null;
    if (!URL.canParse(src, site)) {
      blockedReason = "invalid_url";
    } else {
      const url = new URL(src, site);
      if (url.origin !== new URL(site).origin || url.username || url.password) {
        blockedReason = "cross_origin";
      } else if (
        !/^\/file-read-[1-9]\d{0,9}\.(?:html|png|jpe?g|gif|webp)$/i.test(url.pathname) ||
        url.search ||
        url.hash
      ) {
        blockedReason = "non_whitelisted_path";
      } else {
        normalizedPath = url.pathname;
      }
    }
    // 对外链或非白名单图片禁止下载，但不中断正文解析，改为落表告警与占位替换。
    if (blockedReason) {
      entry.blocked_reason = blockedReason;
      warnings?.push(`IMAGE_BLOCKED: ${entry.anchor_id} (${blockedReason})`);
      images.push(entry);
      el.replaceWith(`[已拦截外部/非白名单图片 #${index} -> ${entry.anchor_id}]`);
      continue;
    }
    images.push(entry);
    el.replaceWith(`[原型图 #${index} -> ${entry.anchor_id}]`);
    if (download && normalizedPath) {
      remoteTasks.push({ entry, path: normalizedPath });
    }
  }

  // 有界并发下载远端图片（concurrency = 3），按单图上限预扣总字节预算并在完成后返还差额，杜绝并发超限。
  if (download && remoteTasks.length > 0) {
    let availableBudget = Math.max(0, remaining);
    let inFlight = 0;
    let nextIndex = 0;
    let firstError: unknown = null;
    let budgetWaiters: (() => void)[] = [];

    const notifyBudget = () => {
      const waiters = budgetWaiters;
      budgetWaiters = [];
      for (const wake of waiters) wake();
    };
    const waitForBudget = () =>
      new Promise<void>((resolve) => {
        budgetWaiters.push(resolve);
      });

    const reserveSlot = async (): Promise<{ task: RemoteImageTask; reserved: number } | null> => {
      for (;;) {
        if (firstError !== null || nextIndex >= remoteTasks.length) return null;
        if (availableBudget >= singleLimit || inFlight === 0) {
          const task = remoteTasks[nextIndex++];
          const reserved = Math.min(availableBudget, singleLimit);
          if (reserved <= 0) {
            throw new CliError("POLICY_DENIED", "图片超过累计大小限制");
          }
          availableBudget -= reserved;
          inFlight++;
          return { task, reserved };
        }
        await waitForBudget();
      }
    };

    const worker = async () => {
      for (;;) {
        const claimed = await reserveSlot();
        if (!claimed) return;
        const { task, reserved } = claimed;
        let consumed = 0;
        try {
          const file = await download(task.path, reserved);
          if (file.bytes.length > reserved) {
            throw new CliError("POLICY_DENIED", "图片超过单张或累计大小限制");
          }
          consumed = file.bytes.length;
          const { mime, width, height, bytes, sha256, local_path } = await saveAttachment(
            await getDir(),
            file.bytes,
            file.headers,
          );
          Object.assign(task.entry, {
            mime,
            width,
            height,
            bytes,
            sha256,
            local_path,
            downloaded: true,
          });
        } catch (error) {
          if (firstError === null) firstError = error;
          return;
        } finally {
          // 无论成功或失败均回收未实际使用的预扣额度，唤醒等待中的并发槽位。
          availableBudget += Math.max(0, reserved - consumed);
          inFlight--;
          notifyBudget();
        }
      }
    };

    const workerCount = Math.min(imageDownloadConcurrency, remoteTasks.length);
    const results = await Promise.allSettled(Array.from({ length: workerCount }, () => worker()));
    for (const result of results) {
      if (result.status === "rejected" && firstError === null) {
        firstError = result.reason;
      }
    }
    if (firstError !== null) throw firstError;
  }

  // 仅保留明确允许的属性，所有链接都重新解析协议。
  $("*").each((_, node) => {
    if (!("attribs" in node)) return;
    const el = $(node);
    for (const [attr, value] of Object.entries(node.attribs)) {
      if (
        (node.name === "td" || node.name === "th") &&
        ["colspan", "rowspan"].includes(attr) &&
        /^[1-9]\d{0,3}$/.test(value)
      )
        continue;
      if (node.name === "a" && attr === "href" && URL.canParse(value, site)) {
        const url = new URL(value, site);
        if (
          url.protocol === "https:" &&
          !url.username &&
          !url.password &&
          !url.searchParams.has("zentaosid")
        ) {
          el.attr("href", url.href);
          continue;
        }
      }
      el.removeAttr(attr);
    }
  });
  const tables: string[] = [];
  const marker = randomUUID();
  for (const table of $("table").toArray()) {
    const el = $(table);
    if (el.parents("table").length) continue;
    const complex =
      el
        .find("td,th")
        .toArray()
        .some((cell) => Number(cell.attribs.colspan) > 1 || Number(cell.attribs.rowspan) > 1) ||
      el.find("table,p,div,section,blockquote,pre,ul,ol,h1,h2,h3,h4,h5,h6").length > 0;
    if (complex) {
      for (const child of el.find("*").toArray().reverse()) {
        if (["table", "thead", "tbody", "tr", "td", "th", "br"].includes(child.name)) continue;
        if (["p", "div", "li", "section"].includes(child.name)) $(child).append("<br>");
        $(child).replaceWith($(child).contents());
      }
      tables.push($.html(table).replace(/<!--[\s\S]*?-->/g, ""));
    } else {
      const rows = el
        .find("tr")
        .toArray()
        .map((row) =>
          $(row)
            .children("td,th")
            .toArray()
            .map((cell) => {
              $(cell).find("br").replaceWith(" ");
              return $(cell)
                .text()
                .trim()
                .replace(/\s+/g, " ")
                .replaceAll("|", "\\|")
                .replaceAll("<", "&lt;");
            }),
        );
      const columns = Math.max(0, ...rows.map((row) => row.length));
      if (columns > 0) rows.splice(1, 0, Array(columns).fill("---"));
      tables.push(
        rows
          .map(
            (row) => `| ${Array.from({ length: columns }, (_, i) => row[i] ?? "").join(" | ")} |`,
          )
          .join("\n"),
      );
    }
    el.replaceWith(`<p>${marker}${tables.length}</p>`);
  }
  let text = getTurndown()
    .turndown($.html())
    .replaceAll("<", "&lt;")
    .replaceAll("\\[原型图 #", "[原型图 #")
    .replaceAll("\\[已拦截外部/非白名单图片 #", "[已拦截外部/非白名单图片 #")
    .replace(/( -> img-\d+)\\\]/g, "$1]");
  text = text.replace(new RegExp(`${marker}(\\d+)`, "g"), (_, n) => tables[Number(n) - 1]);
  if (/data:image\/[^,]*;base64,/i.test(text))
    throw new CliError("POLICY_DENIED", "检测到无法解析的内联图片");
  return sanitize(text);
}

export function imageTable(images: ImageEntry[]): string {
  if (images.length === 0) return "";
  const cell = (value: string) => value.replaceAll("|", "\\|").replace(/\r?\n/g, " ");
  const rows = images.map((i) => {
    const dim = i.width && i.height ? `${i.width}x${i.height}` : "未知";
    const size = i.bytes === null ? "未知" : `${i.bytes}B`;
    const context = [i.nearby_heading, i.alt].filter(Boolean).join(" / ") || "无";
    const location = i.local_path ?? (i.blocked_reason ? `已拦截(${i.blocked_reason})` : "未下载");
    return (
      `| ${cell(i.anchor_id)} | ${cell(i.source_field)} | ${cell(i.mime ?? "未知")} ` +
      `| ${cell(`${dim} / ${size}`)} | ${cell(context)} | ${cell(location)} |`
    );
  });
  return [
    "| 图号 | 来源 | 格式 | 尺寸/大小 | 邻近标题/说明 | 绝对路径 |",
    "| --- | --- | --- | --- | --- | --- |",
    ...rows,
  ].join("\n");
}
