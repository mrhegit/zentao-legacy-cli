import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import {
  type FileHandle,
  link,
  lstat,
  open,
  readdir,
  readFile,
  rename,
  unlink,
} from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CliError } from "@ztcli/domain";
import { z } from "zod";
import {
  configDir,
  ensureRunDirectory,
  privateDirectory,
  readOptional,
  runDirectory,
  savePrivate,
} from "./policy.js";

const lockPath = join(runDirectory(), "session.lock");
const lockContext = new AsyncLocalStorage<boolean>();
const lockSchema = z.strictObject({
  pid: z.number().int().positive(),
  created_at: z.iso.datetime(),
});
const staleLockMs = 30_000;

function isSameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
}

// 超过 30 秒且确认进程已亡（或 0 字节/损坏锁已超期）才回收；优先硬链接校验身份，不支持硬链接时降级原子重命名。
async function reclaim() {
  let candidate: BigIntStats;
  let raw: string;
  try {
    candidate = await lstat(lockPath, { bigint: true });
    if (!candidate.isFile() || candidate.nlink !== 1n) return;
    raw = await readFile(lockPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const ageMs = Date.now() - Number(candidate.mtimeMs);
  let owner: z.infer<typeof lockSchema> | null = null;
  if (raw.trim() !== "") {
    try {
      owner = lockSchema.parse(JSON.parse(raw));
    } catch {
      // 损坏或截断的锁文件按修改时间超期回收，防止永久死锁。
      owner = null;
    }
  }
  if (owner) {
    if (Date.now() - Date.parse(owner.created_at) <= staleLockMs) return;
    try {
      process.kill(owner.pid, 0);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") return;
    }
  } else if (ageMs <= staleLockMs) {
    return;
  }
  const claim = `${lockPath}.reap`;
  try {
    await link(lockPath, claim);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (["EEXIST", "ENOENT"].includes(code)) return;
    if (["EPERM", "EXDEV", "ENOTSUP"].includes(code)) {
      const moved = `${lockPath}.reap.${randomUUID()}`;
      try {
        const latest = await lstat(lockPath, { bigint: true });
        if (!latest.isFile() || !isSameFile(latest, candidate)) return;
        await rename(lockPath, moved);
        await unlink(moved).catch(() => {});
      } catch (fallbackError) {
        const fallbackCode = (fallbackError as NodeJS.ErrnoException).code ?? "";
        if (["ENOENT", "EEXIST", "EPERM", "EACCES"].includes(fallbackCode)) return;
        throw fallbackError;
      }
      return;
    }
    throw error;
  }
  try {
    const current = await lstat(claim, { bigint: true });
    if (isSameFile(current, candidate)) await unlink(lockPath).catch(() => {});
  } finally {
    await unlink(claim).catch(() => {});
  }
}

export async function withSessionLock<T>(fn: () => Promise<T>): Promise<T> {
  // 同异步调用链内可重入，避免外层已持锁（如 auth login）时内层限流状态更新死锁。
  if (lockContext.getStore()) return fn();
  await privateDirectory(configDir);
  await ensureRunDirectory();
  const deadline = performance.now() + 16_000;
  let wait = 50;
  for (;;) {
    let handle: FileHandle;
    try {
      handle = await open(lockPath, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new CliError("RATE_LIMITED", "等待会话锁超时，请确认其他进程状态");
      await reclaim();
      await delay(Math.min(wait, remaining));
      wait = Math.min(500, wait * 2);
      continue;
    }
    try {
      await handle.writeFile(
        JSON.stringify({ pid: process.pid, created_at: new Date().toISOString() }),
      );
      return await lockContext.run(true, fn);
    } finally {
      await handle.close();
      await unlink(lockPath).catch(() => {});
    }
  }
}

const rateLimitBurst = 10;
const rateLimitPerSecond = 5;
const authFailureWindowMs = 600_000;

const statePath = join(runDirectory(), "runtime-state.json");
const stateSchema = z.strictObject({
  tokens: z.number().min(0).max(rateLimitBurst).default(rateLimitBurst),
  updated_at: z.number().default(0),
  failures: z.number().int().nonnegative().default(0),
  blocked_until: z.number().default(0),
  auth_failures: z.number().int().nonnegative().default(0),
  auth_failed_at: z.number().default(0),
  last_auto_relogin_at: z.number().nonnegative().default(0),
});

async function assertRunDirSafeIfExists(): Promise<void> {
  try {
    const info = await lstat(runDirectory());
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new CliError("POLICY_INVALID", "运行态目录不能使用符号链接");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

async function loadState() {
  await assertRunDirSafeIfExists();
  const raw = await readOptional(statePath);
  try {
    return stateSchema.parse(raw === null ? {} : JSON.parse(raw));
  } catch {
    throw new CliError(
      "POLICY_INVALID",
      `运行态限流文件已损坏（${statePath}），拒绝自动重置计数，请检查或清理 runtime-state.json`,
      { file: statePath },
    );
  }
}

// 仅在读写本机限流与熔断状态的短临界区持锁，退避等待在释放锁后执行。
export async function beforeRequest(maxAuthFailures?: number) {
  const waitMs = await withSessionLock(async () => {
    const state = await loadState();
    const now = Date.now();
    if (state.blocked_until > now) throw new CliError("CIRCUIT_OPEN", "连续请求失败，请等待 30 秒");
    if (now - state.auth_failed_at >= authFailureWindowMs) state.auth_failures = 0;
    if (maxAuthFailures !== undefined && state.auth_failures >= maxAuthFailures)
      throw new CliError("CIRCUIT_OPEN", "连续认证失败，请等待 10 分钟后核对账号");
    const tokens = Math.min(
      rateLimitBurst,
      state.tokens + (Math.max(0, now - state.updated_at) * rateLimitPerSecond) / 1000,
    );
    const sleepMs = tokens < 1 ? Math.ceil(((1 - tokens) * 1000) / rateLimitPerSecond) : 0;
    state.tokens = Math.max(0, tokens - 1);
    state.updated_at = now + sleepMs;
    await savePrivate(statePath, state);
    return sleepMs;
  });
  if (waitMs > 0) await delay(waitMs);
}

export async function afterRequest(failed: boolean, authSuccess?: boolean) {
  // 正常业务请求成功且无需清零失败计数时，无锁快速返回，避免每次只读请求都加锁重写磁盘。
  if (!failed && authSuccess === undefined) {
    const snapshot = await loadState();
    if (snapshot.failures === 0) return;
  }
  await withSessionLock(async () => {
    const state = await loadState();
    let dirty = false;
    const nextFailures = failed ? state.failures + 1 : 0;
    if (nextFailures !== state.failures) {
      state.failures = nextFailures;
      dirty = true;
    }
    if (state.failures >= 3) {
      state.blocked_until = Date.now() + 30_000;
      state.failures = 0;
      dirty = true;
    }
    if (authSuccess !== undefined) {
      const nextAuthFailures = authSuccess ? 0 : state.auth_failures + 1;
      const nextAuthFailedAt = authSuccess ? 0 : Date.now();
      if (nextAuthFailures !== state.auth_failures || nextAuthFailedAt !== state.auth_failed_at) {
        state.auth_failures = nextAuthFailures;
        state.auth_failed_at = nextAuthFailedAt;
        dirty = true;
      }
    }
    if (dirty) await savePrivate(statePath, state);
  });
}

export type AutoReloginCheck =
  | { allowed: true }
  | { allowed: false; reason: "cooldown" | "circuit_open"; retry_after_ms: number };

// 检查当前是否允许触发自动重登：优先校验熔断状态，再校验冷却间隔。
export async function checkAutoReloginAllowed(
  minIntervalSeconds: number,
  maxAuthFailures: number,
): Promise<AutoReloginCheck> {
  const state = await loadState();
  const now = Date.now();
  const blockedRemaining = state.blocked_until > now ? state.blocked_until - now : 0;
  const authElapsed = now - state.auth_failed_at;
  const authCircuitRemaining =
    authElapsed < authFailureWindowMs && state.auth_failures >= maxAuthFailures
      ? Math.max(1, authFailureWindowMs - Math.max(0, authElapsed))
      : 0;
  const circuitRetryAfter = Math.max(blockedRemaining, authCircuitRemaining);
  if (circuitRetryAfter > 0) {
    return { allowed: false, reason: "circuit_open", retry_after_ms: circuitRetryAfter };
  }
  const cooldownMs = Math.max(0, minIntervalSeconds) * 1000;
  if (state.last_auto_relogin_at > 0 && cooldownMs > 0) {
    const cooldownRemaining = Math.min(cooldownMs, state.last_auto_relogin_at + cooldownMs - now);
    if (cooldownRemaining > 0) {
      return { allowed: false, reason: "cooldown", retry_after_ms: cooldownRemaining };
    }
  }
  return { allowed: true };
}

// 记录最近一次自动重登的时间戳，用于跨进程共享冷却窗口。
export async function recordAutoRelogin(timestampMs: number = Date.now()): Promise<void> {
  if (!Number.isFinite(timestampMs) || timestampMs < 0) {
    throw new CliError("VALIDATION_ERROR", "自动重登时间戳不合法");
  }
  await withSessionLock(async () => {
    const state = await loadState();
    state.last_auto_relogin_at = timestampMs;
    await savePrivate(statePath, state);
  });
}

// 仅清除自动重登冷却时间戳，严禁顺带清空认证失败计数与熔断截止时间。
export async function clearAutoReloginCooldown(): Promise<void> {
  await withSessionLock(async () => {
    const state = await loadState();
    if (state.last_auto_relogin_at === 0) return;
    state.last_auto_relogin_at = 0;
    await savePrivate(statePath, state);
  });
}

function canonical(entry: unknown): string {
  if (Array.isArray(entry)) return `[${entry.map(canonical).join(",")}]`;
  if (entry && typeof entry === "object") {
    const fields = entry as Record<string, unknown>;
    return (
      "{" +
      Object.keys(fields)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${canonical(fields[key])}`)
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(entry);
}

const hex64 = /^[a-f0-9]{64}$/;

const auditFilePattern = /^audit(?:-(\d{6})(?:-(\d{3,}))?)?\.jsonl$/;

function parseAuditFileOrder(name: string): { active: boolean; ym: string; seq: number } | null {
  const match = auditFilePattern.exec(name);
  if (!match) return null;
  if (!match[1]) return { active: true, ym: "", seq: Number.MAX_SAFE_INTEGER };
  return { active: false, ym: match[1], seq: match[2] ? Number(match[2]) : 0 };
}

// 仅读取并验证链连续性；不会创建审计文件。目录不存在或无审计文件时返回 not_initialized。
export async function verifyAudit(dir: string = configDir): Promise<{
  status: "not_initialized" | "verified";
  verified: true;
  files_checked: number;
  entries: number;
}> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { status: "not_initialized", verified: true, files_checked: 0, entries: 0 };
    }
    throw new CliError("PROTOCOL_INTEGRITY_ERROR", "审计目录不可读");
  }
  const files = names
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
  if (files.length === 0) {
    return { status: "not_initialized", verified: true, files_checked: 0, entries: 0 };
  }
  let entries = 0;
  let previous = "0".repeat(64);
  for (const file of files) {
    const raw = await readOptional(join(dir, file));
    if (raw === null) throw new CliError("PROTOCOL_INTEGRITY_ERROR", "审计文件不可读");
    const lines = raw.split(/\r?\n/);
    if (lines.at(-1) === "") lines.pop();
    if (lines.length === 0) {
      throw new CliError("PROTOCOL_INTEGRITY_ERROR", "审计文件为空，可能遭到截断", {
        file,
      });
    }
    for (const line of lines) {
      try {
        const parsed: unknown = JSON.parse(line);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
        const record = parsed as Record<string, unknown>;
        const { entry_hash, ...entry } = record;
        if (
          typeof entry.prev_hash !== "string" ||
          !hex64.test(entry.prev_hash) ||
          typeof entry_hash !== "string" ||
          !hex64.test(entry_hash) ||
          typeof entry.event_id !== "string" ||
          entry.event_id.length === 0
        ) {
          throw new Error();
        }
        const hash = createHash("sha256")
          .update(previous + canonical(entry))
          .digest("hex");
        if (entry.prev_hash !== previous || entry_hash !== hash) throw new Error();
        previous = hash;
        entries++;
      } catch {
        throw new CliError("PROTOCOL_INTEGRITY_ERROR", "审计链不连续或摘要不匹配", {
          entry_number: entries + 1,
        });
      }
    }
  }
  return { status: "verified", verified: true, files_checked: files.length, entries };
}
