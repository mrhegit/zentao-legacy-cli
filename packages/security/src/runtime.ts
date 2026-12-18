import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { type FileHandle, open, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CliError } from "@ztcli/domain";
import { z } from "zod";
import { ensureRunDirectory, readOptionalFile, runDirectory, savePrivateJson } from "./config.js";

const lockPath = join(runDirectory(), "session.lock");
const cooldownPath = join(runDirectory(), "relogin-cooldown.json");
const lockContext = new AsyncLocalStorage<boolean>();
const staleLockMs = 30_000;
const defaultReloginCooldownSeconds = 30;

async function reclaimStaleLock(): Promise<void> {
  // 只有回收者需要串行。取得回收权后重新核对锁文件，避免删掉下一位持有者的锁。
  const claimPath = `${lockPath}.reclaim`;
  let claim: FileHandle | undefined;
  const owner = JSON.stringify({
    pid: process.pid,
    token: randomUUID(),
    created_at: new Date().toISOString(),
  });
  try {
    if (Date.now() - (await stat(lockPath)).mtimeMs <= staleLockMs) return;
    try {
      claim = await open(claimPath, "wx", 0o600);
      await claim.writeFile(owner);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    // 回收者也可能异常退出。未取得标记时只检查该标记，下一轮再竞争原锁。
    const path = claim ? lockPath : claimPath;
    const raw = await readOptionalFile(path);
    if (raw === null || Date.now() - (await stat(path)).mtimeMs <= staleLockMs) return;
    let pid: unknown;
    try {
      pid = JSON.parse(raw)?.pid;
    } catch {
      // 创建进程在写入 PID 前退出会留下空文件，只有超期后才回收。
    }
    if (typeof pid === "number" && Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 0);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EPERM") return;
        if (code !== "ESRCH") throw error;
      }
    }
    if ((await readOptionalFile(path)) === raw) await unlink(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  } finally {
    if (claim) {
      await claim.close();
      if ((await readOptionalFile(claimPath)) === owner) await unlink(claimPath);
    }
  }
}

// 保护会话变更和保活进程登记，正常读写请求不持锁。
export async function withSessionLock<T>(fn: () => Promise<T>, timeoutMs = 15_000): Promise<T> {
  if (lockContext.getStore()) return fn();
  const deadline = performance.now() + timeoutMs;
  await ensureRunDirectory();
  let wait = 50;
  for (;;) {
    let handle: FileHandle;
    try {
      handle = await open(lockPath, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        throw new CliError("RATE_LIMITED", "等待会话锁超时，请稍后重试");
      }
      await reclaimStaleLock();
      await delay(Math.min(wait, remaining));
      wait = Math.min(400, wait * 2);
      continue;
    }
    const owner = JSON.stringify({
      pid: process.pid,
      token: randomUUID(),
      created_at: new Date().toISOString(),
    });
    try {
      await handle.writeFile(owner);
      return await lockContext.run(true, fn);
    } finally {
      await handle.close();
      if ((await readOptionalFile(lockPath)) === owner) await unlink(lockPath);
    }
  }
}

export const keepAlivePath = join(runDirectory(), "keep-alive.json");
const stateSchema = z.object({
  generation: z.string(),
  site: z.string(),
  issued_at: z.string(),
  pid: z.number().int().positive().nullable(),
  status: z.enum(["starting", "running", "stopping", "stopped"]),
  foreground: z.boolean(),
  started_at: z.number(),
  diagnostic_until: z.number().optional(),
  last_activity_at: z.number(),
  last_check_at: z.number().nullable(),
  last_ok_at: z.number().nullable(),
  ticks_ok: z.number(),
  ticks_failed: z.number(),
  consecutive_errors: z.number(),
  stop_reason: z.string().nullable(),
  last_error: z.string().nullable(),
});
export type KeepAliveState = z.infer<typeof stateSchema>;

export async function readKeepAlive(): Promise<KeepAliveState | null> {
  const raw = await readOptionalFile(keepAlivePath);
  if (raw === null) return null;
  let state: KeepAliveState;
  try {
    state = stateSchema.parse(JSON.parse(raw));
  } catch {
    throw new CliError("CONFIG_INVALID", "保活状态文件格式无效，请检查运行目录");
  }
  if (state.status === "stopped") return state;
  if (state.pid) {
    try {
      process.kill(state.pid, 0);
      return state;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EPERM") return state;
      if (code !== "ESRCH") throw error;
    }
  } else if (Date.now() - state.started_at < 15_000) return state;
  const stop_reason =
    state.status === "starting"
      ? "start_terminated"
      : state.status === "stopping"
        ? "stopped"
        : "process_exited";
  return { ...state, status: "stopped", pid: null, stop_reason };
}

export type AutoReloginCooldown = { allowed: true } | { allowed: false; retry_after_ms: number };

// 同一台机器上的进程共用上次自动登录时间。
export async function checkAutoReloginCooldown(
  minIntervalSeconds: number = defaultReloginCooldownSeconds,
): Promise<AutoReloginCooldown> {
  const cooldownMs = Math.max(0, minIntervalSeconds) * 1000;
  if (cooldownMs === 0) return { allowed: true };
  try {
    const raw = await readOptionalFile(cooldownPath);
    if (!raw) return { allowed: true };
    const parsed = JSON.parse(raw) as { last_at?: unknown };
    if (typeof parsed.last_at !== "number" || !Number.isFinite(parsed.last_at)) {
      return { allowed: true };
    }
    const remaining = parsed.last_at + cooldownMs - Date.now();
    if (remaining > 0 && remaining <= cooldownMs) {
      return { allowed: false, retry_after_ms: remaining };
    }
    return { allowed: true };
  } catch {
    return { allowed: true };
  }
}

export async function recordAutoRelogin(timestampMs: number = Date.now()): Promise<void> {
  if (!Number.isFinite(timestampMs) || timestampMs < 0) return;
  await savePrivateJson(cooldownPath, { last_at: timestampMs }).catch(() => {});
}

export async function clearAutoReloginCooldown(): Promise<void> {
  await unlink(cooldownPath).catch(() => {});
}
