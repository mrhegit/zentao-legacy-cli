import { readFile } from "node:fs/promises";
import { inferId } from "@ztcli/cli-shared";
import { CliError, type EntityKind } from "@ztcli/domain";
import { checkId } from "@ztcli/protocol-read";
import type { WriteAttachmentInput, WriteCommandInput } from "@ztcli/protocol-write";
import { assertSafeLocalFilePath } from "@ztcli/security";
import type { Command } from "commander";
import type { WriteMeta, WriteRunner } from "./types.js";

export const ACCOUNT_PATTERN = /^[^\s|=;\p{Cc}]{1,128}$/u;
const NUMBER_PATTERN = /^\d+(?:\.\d+)?$/;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:[\\/]/;

export function bindWriteCommand(
  cmd: Command,
  metaCommand: string,
  builder: (ctx: {
    meta: WriteMeta;
    args: string[];
    opts: Record<string, unknown>;
  }) => Promise<WriteCommandInput> | WriteCommandInput,
  runWrite: WriteRunner,
): Command {
  cmd.action(async () => {
    const opts = cmd.optsWithGlobals() as Record<string, unknown>;
    const args = cmd.processedArgs
      .flat()
      .filter((item: unknown): item is string => typeof item === "string");
    const multiple = Array.isArray(cmd.processedArgs[0]) && args.length > 1;
    await runWrite(
      metaCommand,
      (meta) => builder({ meta, args, opts }),
      opts,
      multiple ? args : undefined,
    );
  });
  return cmd;
}

export function collectRepeatable(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

export function todayLocalDate(): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function stripBom(text: string): string {
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

export function parseNumberFlag(
  raw: unknown,
  flag: string,
  opts: { min: number; exclusive?: boolean; max?: number },
): number {
  if (raw === undefined || raw === null) {
    throw new CliError("INVALID_ARGUMENT", `缺少必填参数 ${flag}`);
  }
  const text = String(raw).trim();
  if (!NUMBER_PATTERN.test(text)) {
    throw new CliError("INVALID_ARGUMENT", `参数 ${flag} 必须为非负有效数字`);
  }
  const value = Number(text);
  const max = opts.max ?? 10_000;
  if (
    !Number.isFinite(value) ||
    (opts.exclusive ? value <= opts.min : value < opts.min) ||
    value > max
  ) {
    throw new CliError(
      "INVALID_ARGUMENT",
      `参数 ${flag} 必须${opts.exclusive ? `大于 ${opts.min}` : `大于等于 ${opts.min}`}且不超过 ${max}`,
    );
  }
  return value;
}

export function parseImageSource(
  enabled: unknown,
  file: unknown,
  format = "md",
): string | undefined {
  if (!enabled) return undefined;
  if (!file || format !== "md") {
    throw new CliError("INVALID_ARGUMENT", "--upload-images 需要指定 Markdown 正文文件");
  }
  return String(file).trim();
}

export function parseOptionalNumberFlag(
  raw: unknown,
  flag: string,
  opts: { min: number; exclusive?: boolean; max?: number },
): number | undefined {
  if (raw === undefined || raw === null || String(raw).trim() === "") return undefined;
  return parseNumberFlag(raw, flag, opts);
}

export function parseIntRangeFlag(
  raw: unknown,
  flag: string,
  min: number,
  max: number,
): number | undefined {
  if (raw === undefined || raw === null || String(raw).trim() === "") return undefined;
  const text = String(raw).trim();
  if (!/^-?\d+$/.test(text)) {
    throw new CliError("INVALID_ARGUMENT", `参数 ${flag} 必须为 ${min} 至 ${max} 的整数`);
  }
  const value = Number(text);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new CliError("INVALID_ARGUMENT", `参数 ${flag} 必须为 ${min} 至 ${max} 的整数`);
  }
  return value;
}

export function parseOptionalIdFlag(
  raw: unknown,
  flag: string,
  allowZero = false,
): number | undefined {
  if (raw === undefined || raw === null || String(raw).trim() === "") return undefined;
  const text = String(raw).trim();
  if (allowZero && text === "0") return 0;
  try {
    return checkId(text);
  } catch {
    throw new CliError(
      "INVALID_ARGUMENT",
      allowZero ? `参数 ${flag} 必须为非负整数编号` : `参数 ${flag} 必须为正整数编号`,
    );
  }
}

export function parseAccountFlag(raw: unknown, flag: string): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const value = String(raw).trim();
  if (value.length === 0) return undefined;
  if (!ACCOUNT_PATTERN.test(value)) {
    throw new CliError("INVALID_ARGUMENT", `参数 ${flag} 账号格式无效`);
  }
  return value;
}

export function parseDateFlag(
  raw: unknown,
  flag = "--date",
  defaultToday = false,
): string | undefined {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return defaultToday ? todayLocalDate() : undefined;
  }
  const value = String(raw).trim();
  const match = DATE_PATTERN.exec(value);
  if (!match) {
    throw new CliError("INVALID_ARGUMENT", `参数 ${flag} 必须为 YYYY-MM-DD 格式`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() + 1 !== month ||
    parsed.getUTCDate() !== day
  ) {
    throw new CliError("INVALID_ARGUMENT", `参数 ${flag} "${value}" 不是有效日历日期`);
  }
  return value;
}

export function parseEditDate(raw: unknown, flag: string): string | undefined {
  return raw === "" ? "" : parseDateFlag(raw, flag);
}

export function parseCsvList(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  const sources = Array.isArray(raw) ? raw : [raw];
  const items: string[] = [];
  const seen = new Set<string>();
  for (const source of sources) {
    for (const part of String(source).split(",")) {
      const trimmed = part.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      items.push(trimmed);
    }
  }
  return items.length > 0 ? items : undefined;
}

export function parseAccountListFlag(raw: unknown): string[] | undefined {
  const list = parseCsvList(raw);
  if (!list) return undefined;
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const rawItem of list) {
    const item = rawItem.replace(/[\r\n\p{Cc}]+/gu, "").trim();
    if (!item || seen.has(item)) continue;
    seen.add(item);
    cleaned.push(item);
  }
  return cleaned.length > 0 ? cleaned : undefined;
}

export function parseBodyFormat(raw: unknown): "plain" | "md" {
  if (raw === undefined || raw === null || String(raw).trim() === "") return "md";
  const value = String(raw).trim().toLowerCase();
  if (value !== "plain" && value !== "md") {
    throw new CliError("INVALID_ARGUMENT", "参数 --body-format 仅支持 plain 或 md");
  }
  return value;
}

export function parseRichTextMode(raw: unknown, flag: string): "append" | "replace" | undefined {
  if (raw === undefined || raw === null || String(raw).trim() === "") return undefined;
  const value = String(raw).trim().toLowerCase();
  if (value !== "append" && value !== "replace") {
    throw new CliError("INVALID_ARGUMENT", `参数 ${flag} 仅支持 append 或 replace`);
  }
  return value;
}

// 解析 --attach <path[:label]>，正确处理 Windows 盘符路径（如 C:\dir\a.png:截图）。
export function parseAttachOption(raw: unknown): WriteAttachmentInput[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  const list = Array.isArray(raw) ? raw : [raw];
  const attachments: WriteAttachmentInput[] = [];
  for (const entry of list) {
    const text = String(entry).trim();
    if (!text) {
      throw new CliError("INVALID_ARGUMENT", "参数 --attach 不能为空");
    }
    const searchStart = WINDOWS_DRIVE_PREFIX.test(text) ? 2 : 0;
    const colonIdx = text.indexOf(":", searchStart);
    if (colonIdx === -1) {
      attachments.push({ path: text });
    } else {
      const filePath = text.slice(0, colonIdx).trim();
      const label = text.slice(colonIdx + 1).trim();
      if (!filePath) {
        throw new CliError("INVALID_ARGUMENT", "参数 --attach 缺少有效文件路径");
      }
      attachments.push(label ? { path: filePath, label } : { path: filePath });
    }
  }
  return attachments.length > 0 ? attachments : undefined;
}

export async function readStdinUtf8(): Promise<string> {
  if (process.stdin.isTTY) {
    throw new CliError(
      "EMPTY_INPUT",
      "使用标准输入读取参数时必须通过管道或重定向提供内容，不支持在交互终端挂起等待",
    );
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk);
    total += buf.byteLength;
    chunks.push(buf);
  }
  return stripBom(Buffer.concat(chunks, total).toString("utf8"));
}

// 仅保留高危本机私钥/配置目录防呆，放开任意目录（含 /tmp）与体积限制。
export async function readUtf8TextFile(filePath: string, flag: string): Promise<string> {
  const trimmed = filePath.trim();
  if (trimmed.length === 0) {
    throw new CliError("INVALID_ARGUMENT", `参数 ${flag} 不能为空路径`);
  }
  const verified = await assertSafeLocalFilePath(trimmed, { cwd: process.cwd() });
  let content: string;
  try {
    content = stripBom(await readFile(verified.resolvedPath, "utf8"));
  } catch {
    throw new CliError("INVALID_ARGUMENT", `无法读取 ${flag} 指定的 UTF-8 文本文件`);
  }
  if (content.trim().length === 0) {
    throw new CliError("EMPTY_INPUT", `参数 ${flag} 指定的文件内容为空，请补充有效文本后重试`);
  }
  return content;
}

// 统一 UTF-8 自由文本输入管道：--file、--stdin 与行内文本参数互斥。
export async function resolveFreeText(
  opts: { file?: unknown; stdin?: unknown; inline?: unknown },
  inlineFlagName: string,
  required: boolean,
): Promise<string | undefined> {
  const hasInline = opts.inline !== undefined;
  const hasFile = opts.file !== undefined;
  const hasStdin = Boolean(opts.stdin);
  const count = Number(hasInline) + Number(hasFile) + Number(hasStdin);
  if (count > 1) {
    throw new CliError(
      "INVALID_ARGUMENT",
      `文本输入参数互斥：${inlineFlagName}、--file 与 --stdin 仅允许指定其一`,
    );
  }
  if (hasStdin) {
    const content = await readStdinUtf8();
    if (content.trim().length === 0) {
      throw new CliError("EMPTY_INPUT", "标准输入为空，请通过管道提供有效的 UTF-8 文本");
    }
    return content;
  }
  if (hasFile) {
    return readUtf8TextFile(String(opts.file).trim(), "--file");
  }
  if (hasInline) {
    const content = String(opts.inline);
    if (content.trim().length === 0) {
      throw new CliError("EMPTY_INPUT", `参数 ${inlineFlagName} 内容不能为空`);
    }
    return content;
  }
  if (required) {
    throw new CliError(
      "EMPTY_INPUT",
      `缺少文本输入，请通过 ${inlineFlagName}、--file 或 --stdin 提供内容`,
    );
  }
  return undefined;
}

export function parseTargetId(
  label: string,
  values: unknown[],
  allowZero = false,
): number | undefined {
  let target: number | undefined;
  for (const value of values) {
    if (value === undefined || value === null) continue;
    const raw = typeof value === "string" ? value.trim() : value;
    const id = allowZero && (raw === 0 || raw === "0") ? 0 : checkId(raw);
    if (target !== undefined && target !== id) {
      throw new CliError("INVALID_ARGUMENT", `${label} 编号冲突，请核对位置参数、选项和规格文件`);
    }
    target = id;
  }
  return target;
}

export function resolveEntityId(
  entity: EntityKind,
  positionalId: string | undefined,
  flagId: unknown,
  meta: WriteMeta,
  specId?: unknown,
): number {
  const chosen = parseTargetId("--id", [positionalId, flagId, specId]);
  if (chosen !== undefined) return chosen;
  const inferred = inferId(entity);
  meta.inferred_from_branch = inferred.branch;
  return checkId(inferred.id);
}

export function inferTaskOrBugIdFromBranch(meta: WriteMeta): {
  entityType: "task" | "bug";
  entityId: number;
} {
  for (const kind of ["task", "bug"] as const) {
    try {
      const inferred = inferId(kind);
      meta.inferred_from_branch = inferred.branch;
      return { entityType: kind, entityId: checkId(inferred.id) };
    } catch (error) {
      if (error instanceof CliError && error.code === "CONFIG_INVALID") {
        throw error;
      }
    }
  }
  throw new CliError(
    "INVALID_ARGUMENT",
    "无法从当前 Git 分支推断任务或缺陷编号，请显式指定 --task <id> 或 --bug <id>",
  );
}
