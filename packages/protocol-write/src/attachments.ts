import { open, readFile } from "node:fs/promises";
import { extname, isAbsolute, relative } from "node:path";
import { CliError } from "@ztcli/domain";
import {
  assertSafeLocalFilePath,
  cleanFileName,
  type ImageInfo,
  scanJpegMarkers,
  tryImageInfo,
} from "@ztcli/security";
import type { WriteAttachmentMeta } from "./types.js";

const HEADER_PROBE_BYTES = 64 * 1024;

export type WriteAttachmentInput = {
  path: string;
  label?: string | undefined;
};

export type PreparedAttachment = {
  resolvedPath: string;
  name: string;
  label: string;
  mime: string;
  size: number;
  bytes?: Buffer | undefined;
};

export type LoadedAttachment = PreparedAttachment & {
  bytes: Buffer;
};

export type PrepareAttachmentsResult = {
  items: PreparedAttachment[];
  summaries: WriteAttachmentMeta[];
};

const EXT_MIME_MAP: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

async function readImageHeader(
  filePath: string,
  size: number,
  inline: boolean,
): Promise<ImageInfo | null> {
  const toRead = Math.min(size, HEADER_PROBE_BYTES);
  if (toRead <= 0) return null;
  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(toRead);
    let start = 0;
    while (start < size) {
      const length = Math.min(toRead, size - start);
      let offset = 0;
      while (offset < length) {
        const { bytesRead } = await handle.read(buffer, offset, length - offset, start + offset);
        if (bytesRead === 0) return null;
        offset += bytesRead;
      }
      const header = buffer.subarray(0, length);
      if (start === 0 && (!inline || header[0] !== 0xff || header[1] !== 0xd8)) {
        return tryImageInfo(header);
      }
      const skip = start === 0 ? 2 : 0;
      const frame = scanJpegMarkers(header.subarray(skip), size - start - skip);
      if (typeof frame !== "number") return frame;
      start += skip + frame;
    }
    return null;
  } finally {
    await handle.close();
  }
}

// 附件预检：默认仅校验敏感路径与文件存在性，并读取至多 64 KiB 文件头识别 MIME 与 stat.size，
// 避免 --dry-run 或预检失败时整文件读入大附件；实际提交前再由 loadPreparedAttachments 按需读取完整字节。
export async function prepareAttachments(
  inputs: readonly WriteAttachmentInput[] | undefined,
  options?: {
    workspaceDir?: string | undefined;
    readContent?: boolean | undefined;
    imageRoot?: string | undefined;
  },
): Promise<PrepareAttachmentsResult> {
  if (!inputs || inputs.length === 0) {
    return { items: [], summaries: [] };
  }

  const items: PreparedAttachment[] = [];
  const summaries: WriteAttachmentMeta[] = [];

  for (const entry of inputs) {
    if (!entry) continue;
    const verified = await assertSafeLocalFilePath(entry.path, {
      cwd: options?.imageRoot ?? options?.workspaceDir,
    });
    if (options?.imageRoot) {
      const rel = relative(options.imageRoot, verified.resolvedPath);
      if (isAbsolute(rel) || /^\.\.(?:[\\/]|$)/.test(rel)) {
        throw new CliError("POLICY_DENIED", "图片真实路径超出 Markdown 正文所在目录");
      }
    }
    const name = cleanFileName(verified.fileName);
    const label = entry.label?.trim() || "";

    const bytes = options?.readContent ? await readFile(verified.resolvedPath) : undefined;
    const image = bytes
      ? tryImageInfo(bytes)
      : await readImageHeader(verified.resolvedPath, verified.size, Boolean(options?.imageRoot));
    const extensionMime = EXT_MIME_MAP[extname(name).toLowerCase()];
    if (options?.imageRoot && (!image || extensionMime !== image.mime)) {
      throw new CliError("VALIDATION_ERROR", "正文图片格式无效或扩展名与文件头不符");
    }
    const mime = image?.mime ?? extensionMime ?? "application/octet-stream";
    const size = bytes?.length ?? verified.size;
    items.push({ resolvedPath: verified.resolvedPath, name, label, mime, size, bytes });
    summaries.push({ name, mime, bytes: size });
  }

  return { items, summaries };
}

export async function loadPreparedAttachments(
  items: readonly PreparedAttachment[],
): Promise<LoadedAttachment[]> {
  const loaded: LoadedAttachment[] = [];
  for (const item of items) {
    const bytes = item.bytes ?? (await readFile(item.resolvedPath));
    loaded.push({
      ...item,
      size: bytes.length,
      bytes,
    });
  }
  return loaded;
}
