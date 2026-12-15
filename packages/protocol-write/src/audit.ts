import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { CliError, type EntityKind } from "@ztcli/domain";
import { configDir, sanitize, withSessionLock } from "@ztcli/security";

export type WriteAction = "comment" | "task.start" | "effort.add" | "task.finish" | "bug.resolve";
export type AuditPhase = "pre_commit" | "post_commit" | "denied" | "unknown";

export type AuditRecord = {
  ts: string;
  event_id: string;
  phase: AuditPhase;
  actor: {
    account: string;
    os_user: string;
    pid: number;
    ppid: number;
  };
  target: {
    origin: string;
    entity_type: EntityKind;
    entity_id: number;
    action: WriteAction;
  };
  plan_digest: string | null;
  pre_state_hash: string | null;
  payload_summary: {
    bytes: number;
    fields: string[];
    redacted_preview: string;
  };
  result: {
    ok: boolean;
    exit_code: number;
    http_status: number | null;
    readback_verified: boolean;
    error_code: string | null;
  };
  prev_hash: string;
  entry_hash: string;
};

export type AuditInput = {
  phase: AuditPhase;
  account: string;
  target: {
    origin: string;
    entity_type: EntityKind;
    entity_id: number;
    action: WriteAction;
  };
  plan_digest: string | null;
  pre_state_hash: string | null;
  payload_summary: {
    bytes: number;
    fields: string[];
    redacted_preview: string;
  };
  result: {
    ok: boolean;
    exit_code: number;
    http_status: number | null;
    readback_verified: boolean;
    error_code: string | null;
  };
};

const ZERO_HASH = "0".repeat(64);
const HEX64 = /^[a-f0-9]{64}$/;
const MAX_AUDIT_BYTES = 10 * 1024 * 1024;
const TAIL_CHUNK_BYTES = 8 * 1024;
const AUDIT_FILE_PATTERN = /^audit(?:-(\d{6})(?:-(\d{3,}))?)?\.jsonl$/;

function parseAuditFileOrder(name: string): { active: boolean; ym: string; seq: number } | null {
  const match = AUDIT_FILE_PATTERN.exec(name);
  if (!match) return null;
  if (!match[1]) return { active: true, ym: "", seq: Number.MAX_SAFE_INTEGER };
  return { active: false, ym: match[1], seq: match[2] ? Number(match[2]) : 0 };
}

// 与 packages/security/src/runtime.ts 的 canonical() 保持字节级一致，并剥离 undefined 键以防 JSON 往返差异。
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const fields = value as Record<string, unknown>;
    return (
      "{" +
      Object.keys(fields)
        .filter((key) => fields[key] !== undefined)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${canonicalJson(fields[key])}`)
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(value);
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export async function ensurePrivateDir(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  const info = await lstat(dirPath);
  if (
    !info.isDirectory() ||
    (process.platform !== "win32" &&
      (info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700))
  ) {
    throw new CliError("POLICY_INVALID", "受保护目录必须由当前用户独占，且不能使用符号链接");
  }
}

export async function readPrivateOptional(filePath: string): Promise<string | null> {
  try {
    const info = await lstat(filePath);
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      (process.platform !== "win32" && info.uid !== process.getuid?.())
    ) {
      throw new CliError("POLICY_INVALID", "受保护目录中存在非常规文件或属主异常");
    }
    return await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function savePrivateAtomic(filePath: string, data: unknown): Promise<void> {
  const temp = `${filePath}.${randomUUID()}`;
  await writeFile(temp, JSON.stringify(data), { flag: "wx", mode: 0o600 });
  await rename(temp, filePath);
}

export function buildRedactedPreview(text: string): string {
  return sanitize(text).replace(/\s+/g, " ").trim().slice(0, 120);
}

function resolveOsUser(): string {
  try {
    const name = userInfo().username;
    if (name) return name;
  } catch {
    // 受限容器或隔离环境下可能无法读取系统用户表，回退环境变量。
  }
  return process.env.USERNAME || process.env.USER || "unknown";
}

function formatArchiveMonth(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  return `${year}${month}`;
}

async function listAuditFiles(dir: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return names
    .map((file) => ({ file, order: parseAuditFileOrder(file) }))
    .filter(
      (item): item is { file: string; order: { active: boolean; ym: string; seq: number } } =>
        item.order !== null,
    )
    .sort((a, b) => {
      if (a.order.active !== b.order.active) return a.order.active ? 1 : -1;
      if (a.order.ym !== b.order.ym) return a.order.ym < b.order.ym ? -1 : 1;
      return a.order.seq - b.order.seq;
    })
    .map((item) => item.file);
}

// 从文件尾部按 8 KiB 分块倒读末行（不足一行时倍增窗口），避免全量读取 10 MiB 审计文件。
async function readLastLineTail(filePath: string, fileLabel: string): Promise<string> {
  const info = await lstat(filePath);
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    (process.platform !== "win32" && info.uid !== process.getuid?.())
  ) {
    throw new CliError("POLICY_INVALID", "受保护目录中存在非常规文件或属主异常");
  }
  if (info.size === 0) {
    throw new CliError("PROTOCOL_INTEGRITY_ERROR", "审计文件为空，可能遭到截断", {
      file: fileLabel,
    });
  }

  let readFlags = constants.O_RDONLY;
  if (process.platform !== "win32" && typeof constants.O_NOFOLLOW === "number") {
    readFlags |= constants.O_NOFOLLOW;
  }
  const handle = await open(filePath, readFlags);
  try {
    let windowSize = Math.min(info.size, TAIL_CHUNK_BYTES);
    for (;;) {
      const start = Math.max(0, info.size - windowSize);
      const length = info.size - start;
      const buf = Buffer.allocUnsafe(length);
      let filled = 0;
      while (filled < length) {
        const { bytesRead } = await handle.read(buf, filled, length - filled, start + filled);
        if (bytesRead === 0) break;
        filled += bytesRead;
      }
      const text = buf.subarray(0, filled).toString("utf8");
      const trimmedEnd = text.replace(/(?:\r?\n)+$/, "");
      if (trimmedEnd.length === 0) {
        if (start === 0) {
          throw new CliError("PROTOCOL_INTEGRITY_ERROR", "审计文件为空，可能遭到截断", {
            file: fileLabel,
          });
        }
        windowSize = Math.min(info.size, windowSize * 2);
        continue;
      }
      const lastNewline = trimmedEnd.lastIndexOf("\n");
      if (lastNewline !== -1 || start === 0) {
        const line = lastNewline === -1 ? trimmedEnd : trimmedEnd.slice(lastNewline + 1);
        return line.replace(/\r$/, "");
      }
      windowSize = Math.min(info.size, windowSize * 2);
    }
  } finally {
    await handle.close();
  }
}

async function readLastHash(dir: string): Promise<string> {
  const files = await listAuditFiles(dir);
  if (files.length === 0) return ZERO_HASH;
  const latestFile = files.at(-1);
  if (!latestFile) return ZERO_HASH;
  const lastLine = await readLastLineTail(join(dir, latestFile), latestFile);
  let parsed: unknown;
  try {
    parsed = JSON.parse(lastLine);
  } catch {
    throw new CliError("PROTOCOL_INTEGRITY_ERROR", "审计文件末尾记录损坏，拒绝继续追加", {
      file: latestFile,
    });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CliError("PROTOCOL_INTEGRITY_ERROR", "审计文件末尾记录格式异常", {
      file: latestFile,
    });
  }
  const hash = (parsed as Record<string, unknown>).entry_hash;
  if (typeof hash !== "string" || !HEX64.test(hash)) {
    throw new CliError("PROTOCOL_INTEGRITY_ERROR", "审计文件末尾缺少合法摘要，拒绝继续追加", {
      file: latestFile,
    });
  }
  return hash;
}

async function resolveNextArchivePath(dir: string, monthTag: string): Promise<string> {
  const firstCandidate = join(dir, `audit-${monthTag}.jsonl`);
  try {
    await lstat(firstCandidate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return firstCandidate;
    throw error;
  }
  for (let seq = 1; seq <= 999; seq++) {
    const candidate = join(dir, `audit-${monthTag}-${String(seq).padStart(3, "0")}.jsonl`);
    try {
      await lstat(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return candidate;
      throw error;
    }
  }
  throw new CliError("POLICY_INVALID", "当月审计归档文件数量已达上限（999），请人工归档清理");
}

// 单文件达到 10 MiB 时归档为只读文件 audit-YYYYMM.jsonl（同月多次满额递增为 audit-YYYYMM-001.jsonl）。
async function rotateIfNeeded(dir: string, now: Date): Promise<void> {
  const activePath = join(dir, "audit.jsonl");
  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(activePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    (process.platform !== "win32" && info.uid !== process.getuid?.())
  ) {
    throw new CliError("POLICY_INVALID", "审计文件必须是当前用户的常规文件");
  }
  if (info.size < MAX_AUDIT_BYTES) return;
  const archivePath = await resolveNextArchivePath(dir, formatArchiveMonth(now));
  await rename(activePath, archivePath);
  await chmod(archivePath, 0o400);
}

export async function appendAuditLog(
  input: AuditInput,
  auditDir: string = configDir,
): Promise<AuditRecord> {
  return withSessionLock(async () => {
    await ensurePrivateDir(auditDir);
    const now = new Date();
    await rotateIfNeeded(auditDir, now);
    const prevHash = await readLastHash(auditDir);
    const bodyWithoutHash: Omit<AuditRecord, "entry_hash"> = {
      ts: now.toISOString(),
      event_id: randomUUID(),
      phase: input.phase,
      actor: {
        account: input.account,
        os_user: resolveOsUser(),
        pid: process.pid,
        ppid: process.ppid,
      },
      target: {
        origin: input.target.origin,
        entity_type: input.target.entity_type,
        entity_id: input.target.entity_id,
        action: input.target.action,
      },
      plan_digest: input.plan_digest,
      pre_state_hash: input.pre_state_hash,
      payload_summary: {
        bytes: input.payload_summary.bytes,
        fields: [...input.payload_summary.fields],
        redacted_preview: buildRedactedPreview(input.payload_summary.redacted_preview),
      },
      result: {
        ok: input.result.ok,
        exit_code: input.result.exit_code,
        http_status: input.result.http_status,
        readback_verified: input.result.readback_verified,
        error_code: input.result.error_code,
      },
      prev_hash: prevHash,
    };

    const entryHash = sha256Hex(prevHash + canonicalJson(bodyWithoutHash));
    const record: AuditRecord = {
      ...bodyWithoutHash,
      entry_hash: entryHash,
    };

    const activePath = join(auditDir, "audit.jsonl");
    let flags = constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY;
    if (process.platform !== "win32" && typeof constants.O_NOFOLLOW === "number") {
      flags |= constants.O_NOFOLLOW;
    }
    const handle = await open(activePath, flags, 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(record)}\n`, "utf8");
      await handle.datasync();
    } finally {
      await handle.close();
    }
    return record;
  });
}
