import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { constants, createWriteStream } from "node:fs";
import { copyFile, link, unlink } from "node:fs/promises";
import { extname, join } from "node:path";
import { CliError } from "@ztcli/domain";
import {
  cleanFileName,
  getBaseUrlOrigin,
  normalizeBaseUrl,
  sanitize,
  stripBasePath,
  tryImageInfo,
} from "@ztcli/security";
import type { load as CheerioLoad } from "cheerio";
import type TurndownService from "turndown";
import { saveCacheFile } from "./cache.js";

let cachedCheerioLoad: typeof CheerioLoad | undefined;
async function getCheerioLoad(): Promise<typeof CheerioLoad> {
  if (!cachedCheerioLoad) {
    cachedCheerioLoad = (await import("cheerio")).load;
  }
  return cachedCheerioLoad;
}

const IMAGE_DOWNLOAD_CONCURRENCY = 3;

const COMMON_MIMES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
  ".xml": "application/xml",
  ".html": "text/html",
  ".htm": "text/html",
  ".svg": "image/svg+xml",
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

// 按需动态加载 turndown，避免未触发富文本转换的命令承担解析与初始化开销。
let turndownInstance: TurndownService | undefined;
async function getTurndown(): Promise<TurndownService> {
  if (!turndownInstance) {
    const mod = await import("turndown");
    const TurndownCtor = (
      "default" in mod && typeof mod.default === "function" ? mod.default : mod
    ) as typeof TurndownService;
    turndownInstance = new TurndownCtor({ headingStyle: "atx", codeBlockStyle: "fenced" });
  }
  return turndownInstance;
}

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
    if (Array.from(name).every((c) => c.charCodeAt(0) <= 255)) {
      const raw = Buffer.from(name, "latin1");
      name = raw.toString("utf8");
      if (name.includes("\uFFFD")) name = new TextDecoder("gb18030").decode(raw);
    }
  }
  return cleanFileName(name);
}

export async function saveAttachment(dir: string, bytes: Buffer, headers: Headers) {
  if (bytes.length === 0) {
    throw new CliError("EMPTY_INPUT", "图片内容为空");
  }
  const info = tryImageInfo(bytes);
  const cleanHeaderName = attachmentName(headers.get("content-disposition") ?? "");
  const base = cleanHeaderName.replace(/\.[^.]+$/, "") || "image";
  const extFromHeader = extname(cleanHeaderName).toLowerCase();
  const ext = info
    ? `.${info.mime === "image/jpeg" ? "jpg" : info.mime.slice(6)}`
    : extFromHeader || ".bin";
  const filename = `${base}${ext}`;
  const local_path = await saveCacheFile(dir, filename, bytes);
  const declared = headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() || null;
  return {
    mime: info?.mime ?? declared,
    width: info?.width ?? null,
    height: info?.height ?? null,
    filename,
    local_path,
    bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

export async function saveStreamAttachment(
  body: ReadableStream<Uint8Array> | null,
  fileName: string,
  outDir: string,
): Promise<{ path: string; name: string; bytes: number; sha256: string; mime: string }> {
  if (!body) {
    throw new CliError("EMPTY_INPUT", "附件响应为空");
  }
  const name = cleanFileName(fileName);
  const ext = extname(name).toLowerCase();
  const stem = ext ? name.slice(0, name.length - ext.length) : name;
  let target = join(outDir, name);
  const tmp = join(outDir, `.${randomUUID()}.tmp`);
  const ws = createWriteStream(tmp, { flags: "wx", mode: 0o600 });
  let writeError: Error | null = null;
  let rejectWriteError: ((err: Error) => void) | null = null;
  const writeErrorPromise = new Promise<never>((_resolve, reject) => {
    rejectWriteError = reject;
  });
  writeErrorPromise.catch(() => {});
  ws.on("error", (err) => {
    if (!writeError) {
      writeError = err;
      rejectWriteError?.(err);
    }
  });
  let closed = false;
  const closePromise = new Promise<void>((resolve) => {
    ws.once("close", () => {
      closed = true;
      resolve();
    });
  });

  const hash = createHash("sha256");
  const headChunks: Buffer[] = [];
  let headLen = 0;
  let totalBytes = 0;
  const reader = body.getReader();

  try {
    for (;;) {
      if (writeError) throw writeError;
      const { value: rawChunk, done } = await Promise.race([reader.read(), writeErrorPromise]);
      if (done) break;
      if (writeError) throw writeError;
      if (!rawChunk || rawChunk.byteLength === 0) continue;
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      totalBytes += chunk.byteLength;
      hash.update(chunk);
      if (headLen < 64) {
        const need = Math.min(chunk.byteLength, 64 - headLen);
        headChunks.push(chunk.subarray(0, need));
        headLen += need;
      }
      if (!ws.write(chunk)) {
        await Promise.race([once(ws, "drain"), writeErrorPromise]);
      }
    }
    if (writeError) throw writeError;
    ws.end();
    await Promise.race([once(ws, "finish"), writeErrorPromise]);
    await closePromise;
    if (totalBytes === 0) throw new CliError("EMPTY_INPUT", "附件内容为空");
    // 并发下载时，先查文件名再重命名可能覆盖刚写好的文件。
    let copy = false;
    for (let suffix = 2; ; ) {
      try {
        if (copy) await copyFile(tmp, target, constants.COPYFILE_EXCL);
        else await link(tmp, target);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EEXIST") {
          target = join(outDir, `${stem}-${suffix++}${ext}`);
        } else if (!copy && (code === "ENOTSUP" || code === "ENOSYS" || code === "EPERM")) {
          // 部分共享目录和移动磁盘不支持硬链接。
          copy = true;
        } else {
          throw error;
        }
      }
    }
    await unlink(tmp);
  } catch (error) {
    await reader.cancel().catch(() => {});
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
    await body.cancel().catch(() => {});
    if (!closed) {
      ws.destroy();
      await closePromise;
    }
    await unlink(tmp).catch(() => {});
    throw error;
  }

  const head = Buffer.concat(headChunks, headLen);
  const img = tryImageInfo(head);
  const mime = img?.mime ?? COMMON_MIMES[ext] ?? "application/octet-stream";
  return {
    path: target,
    name,
    bytes: totalBytes,
    sha256: hash.digest("hex"),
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
    plain?: boolean;
    warnings?: string[] | undefined;
    download?: ((path: string) => Promise<{ bytes: Buffer; headers: Headers }>) | undefined;
  },
): Promise<string> {
  const { site, images, warnings, download } = options;
  const siteBase = `${normalizeBaseUrl(site)}/`;
  const siteOrigin = getBaseUrlOrigin(site);
  let resolvedDir: string | undefined;
  const getDir = async () => {
    if (resolvedDir === undefined) {
      resolvedDir = typeof options.dir === "function" ? await options.dir() : options.dir;
    }
    return resolvedDir;
  };

  const load = await getCheerioLoad();
  const $ = load(options.plain ? "" : html, {}, false);
  if (options.plain) $.root().text(html);
  $("script,style,iframe,object,embed,svg,math,template,link,meta,base,form,noscript").remove();

  // 兼容禅道旧版 JSON 正文中的 {1234.png} 图片占位符（排除代码块内部文本）。
  const placeholderPattern = /\{([1-9]\d{0,9})\.(png|jpe?g|gif|webp)\}/gi;
  for (const node of [...$.root().contents(), ...$("*").contents()]) {
    if (node.type !== "text" || !placeholderPattern.test(node.data)) continue;
    placeholderPattern.lastIndex = 0;
    if ($(node).closest("code,pre").length) continue;
    // node.data 已解码，replaceWith 会重新解析 HTML，只把占位符转换成标签。
    const replaced = node.data
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replace(
        placeholderPattern,
        (_m, id: string, ext: string) => `<img src="/file-read-${id}.${ext.toLowerCase()}">`,
      );
    $(node).replaceWith(replaced);
  }

  let heading = "";
  let fallbackHeading = "";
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
      const match = /^data:(image\/[\w.+-]+);base64,/i.exec(src);
      if (!match) {
        entry.blocked_reason = "unsupported_inline_format";
        warnings?.push(`IMAGE_SKIPPED: ${entry.anchor_id} (unsupported_inline_format)`);
        images.push(entry);
        el.replaceWith(`[已跳过内联图片 #${index} -> ${entry.anchor_id}]`);
        continue;
      }
      const payload = src.slice(match[0].length).replace(/\s/g, "");
      try {
        const bytes = Buffer.from(payload, "base64");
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
      } catch {
        entry.blocked_reason = "invalid_inline_image";
        warnings?.push(`IMAGE_SKIPPED: ${entry.anchor_id} (invalid_inline_image)`);
        images.push(entry);
        el.replaceWith(`[已跳过无效内联图片 #${index} -> ${entry.anchor_id}]`);
      }
      continue;
    }

    let blockedReason: string | null = null;
    let normalizedPath: string | null = null;
    if (!URL.canParse(src, siteBase)) {
      blockedReason = "invalid_url";
    } else {
      const url = new URL(src, siteBase);
      // 严禁把 zentaosid Cookie 发送给第三方外域。
      if (url.origin !== siteOrigin || url.username || url.password) {
        blockedReason = "cross_origin";
      } else {
        const relPath = stripBasePath(url.pathname, site);
        if (
          /^\/file-read-[1-9]\d{0,9}\.[a-z0-9]{1,8}$/i.test(relPath) ||
          (/^\/data\/upload\/[^\s]+$/i.test(relPath) && !relPath.includes(".."))
        ) {
          normalizedPath = relPath + url.search;
        } else {
          blockedReason = "non_whitelisted_path";
        }
      }
    }
    if (blockedReason) {
      entry.blocked_reason = blockedReason;
      warnings?.push(`IMAGE_BLOCKED: ${entry.anchor_id} (${blockedReason})`);
      images.push(entry);
      el.replaceWith(`[已跳过外部/非附件图片 #${index} -> ${entry.anchor_id}]`);
      continue;
    }
    images.push(entry);
    el.replaceWith(`[原型图 #${index} -> ${entry.anchor_id}]`);
    if (download && normalizedPath) {
      remoteTasks.push({ entry, path: normalizedPath });
    }
  }

  // 同源图片限并发下载，单张失败时记录警告并继续处理其余图片。
  if (download && remoteTasks.length > 0) {
    let cursor = 0;
    const worker = async () => {
      while (cursor < remoteTasks.length) {
        const task = remoteTasks[cursor++];
        try {
          const file = await download(task.path);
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
          const reason = error instanceof CliError ? error.code : "download_failed";
          task.entry.blocked_reason = reason;
          warnings?.push(`IMAGE_SKIPPED: ${task.entry.anchor_id} (${reason})`);
        }
      }
    };
    const count = Math.min(IMAGE_DOWNLOAD_CONCURRENCY, remoteTasks.length);
    await Promise.all(Array.from({ length: count }, () => worker()));
  }

  if (options.plain) return sanitize($.root().text());

  // 仅保留表格跨度与安全的 http/https 链接（剥离 zentaosid 参数与内嵌凭据）。
  $("*").each((_, node) => {
    if (!("attribs" in node)) return;
    const el = $(node);
    for (const [attr, value] of Object.entries(node.attribs)) {
      if (
        (node.name === "td" || node.name === "th") &&
        ["colspan", "rowspan"].includes(attr) &&
        /^[1-9]\d{0,3}$/.test(value)
      ) {
        continue;
      }
      if (node.name === "a" && attr === "href" && URL.canParse(value, siteBase)) {
        const url = new URL(value, siteBase);
        if (
          (url.protocol === "https:" || url.protocol === "http:") &&
          !url.username &&
          !url.password
        ) {
          url.searchParams.delete("zentaosid");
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

  let text = (await getTurndown())
    .turndown($.html())
    .replaceAll("<", "&lt;")
    .replaceAll("\\[原型图 #", "[原型图 #")
    .replaceAll("\\[已跳过", "[已跳过")
    .replace(/( -> img-\d+)\\\]/g, "$1]");
  text = text.replace(new RegExp(`${marker}(\\d+)`, "g"), (_, n) => tables[Number(n) - 1]);
  return sanitize(text);
}

export function imageTable(images: ImageEntry[]): string {
  if (images.length === 0) return "";
  const cell = (value: string) => value.replaceAll("|", "\\|").replace(/\r?\n/g, " ");
  const rows = images.map((i) => {
    const dim = i.width && i.height ? `${i.width}x${i.height}` : "未知";
    const size = i.bytes === null ? "未知" : `${i.bytes}B`;
    const context = [i.nearby_heading, i.alt].filter(Boolean).join(" / ") || "无";
    const location = i.local_path ?? (i.blocked_reason ? `已跳过(${i.blocked_reason})` : "未下载");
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
