import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { type Meta, output } from "@ztcli/cli-shared";
import { CliError } from "@ztcli/domain";
import { Reader } from "@ztcli/protocol-read/client";
import {
  type Config,
  durationMinutes,
  getSession,
  type KeepAliveState,
  keepAlivePath,
  loadConfig,
  loadConfigOptional,
  readKeepAlive,
  runDirectory,
  saveConfig,
  savePrivateJson,
  withSessionLock,
} from "@ztcli/security";
import { resolveOutputFormat } from "./config-cmd.js";

const intervalMs = 8 * 60_000;

function siteKey(config: Config) {
  return createHash("sha256")
    .update(JSON.stringify([config.base_url, config.default_account]))
    .digest("hex");
}

export async function keepAliveStatus(config: Config, issuedAt?: string | null) {
  const state = await readKeepAlive();
  const current =
    state?.site === siteKey(config) && (issuedAt === undefined || state.issued_at === issuedAt)
      ? state
      : null;
  const running = current?.status === "running";
  const ttl = durationMinutes(config.keep_alive_ttl) * 60_000;
  return {
    enabled: config.keep_alive,
    running,
    status: current?.status ?? "inactive",
    pid: current?.pid ?? null,
    foreground: current?.foreground ?? false,
    idle_timeout_seconds: ttl / 1000,
    remaining_seconds: running
      ? Math.max(
          0,
          Math.ceil(
            ((current.diagnostic_until ?? current.last_activity_at + ttl) - Date.now()) / 1000,
          ),
        )
      : null,
    last_activity_at: current ? new Date(current.last_activity_at).toISOString() : null,
    last_check_at: current?.last_check_at ? new Date(current.last_check_at).toISOString() : null,
    last_ok_at: current?.last_ok_at ? new Date(current.last_ok_at).toISOString() : null,
    ticks_ok: current?.ticks_ok ?? 0,
    ticks_failed: current?.ticks_failed ?? 0,
    consecutive_errors: current?.consecutive_errors ?? 0,
    last_error: current?.last_error ?? null,
    stop_reason: current?.stop_reason ?? null,
  };
}

// 只有同一实例能写回结果，业务访问和后台检查各自更新不同字段。
async function updateState(
  generation: string,
  changes: Partial<KeepAliveState>,
  idleSince?: number,
  lockTimeoutMs = 15_000,
) {
  return withSessionLock(async () => {
    const state = await readKeepAlive();
    if (state?.generation !== generation || state.status === "stopped") return;
    if (state.status === "stopping" && changes.status !== "stopped") return;
    // 空闲到期和业务延期可能同时发生，以锁内的最新活动时间为准。
    if (idleSince !== undefined && state.last_activity_at !== idleSince) return state;
    const updated = { ...state, ...changes };
    await savePrivateJson(keepAlivePath, updated);
    return updated;
  }, lockTimeoutMs);
}

export async function stopKeepAlive(meta?: Meta) {
  const state = await readKeepAlive().catch(async (error) => {
    if (!(error instanceof CliError && error.code === "CONFIG_INVALID")) throw error;
    await unlink(keepAlivePath);
    if (meta) meta.warnings.push("已移除损坏的保活状态文件。");
    else process.stderr.write("已移除损坏的保活状态文件。\n");
    return null;
  });
  if (state && state.status !== "stopped") {
    await savePrivateJson(keepAlivePath, { ...state, status: "stopping" });
  }
}

async function register(
  config: Config,
  mode: "activity" | "start" | "foreground",
  { sid, duration }: { sid?: string; duration?: number } = {},
) {
  return withSessionLock(
    async () => {
      const current = await loadConfig();
      const site = siteKey(config);
      if (site !== siteKey(current)) throw new CliError("SESSION_EXPIRED", "站点或账号已变更");
      if (mode === "activity" && !current.keep_alive) return;
      const session = await getSession(current);
      if (!session) throw new CliError("AUTH_REQUIRED");
      if (sid && session.sid !== sid) return;
      const prior = await readKeepAlive();
      const now = Date.now();
      if (
        prior?.site === site &&
        prior.issued_at === session.issued_at &&
        (prior.status === "running" || prior.status === "starting")
      ) {
        if (mode !== "activity") throw new CliError("STATE_CONFLICT", "已有保活进程，请先停止");
        await savePrivateJson(keepAlivePath, { ...prior, last_activity_at: now });
        return;
      }
      const isInteractive = Boolean(process.stdin.isTTY && process.stderr.isTTY);
      if (mode === "activity") {
        // 非交互环境或同会话启动阶段已被宿主终止时，跳过自动派生，等待显式启动或下次重新登录恢复。
        const sameSessionStartTerminated =
          prior?.site === site &&
          prior.issued_at === session.issued_at &&
          prior.stop_reason === "start_terminated";
        if (!isInteractive || sameSessionStartTerminated) {
          return;
        }
      }
      if (mode === "start" && !current.keep_alive)
        await saveConfig({ ...current, keep_alive: true });
      const foreground = mode === "foreground";
      const state: KeepAliveState = {
        generation: randomUUID(),
        site,
        issued_at: session.issued_at,
        pid: foreground ? process.pid : null,
        status: "starting",
        foreground,
        started_at: now,
        ...(duration && { diagnostic_until: now + duration }),
        last_activity_at: now,
        last_check_at: null,
        last_ok_at: null,
        ticks_ok: 0,
        ticks_failed: 0,
        consecutive_errors: 0,
        stop_reason: null,
        last_error: null,
      };
      if (!foreground) {
        // 优先派生独立轻量 worker 入口，缺失时回退到同级主入口或当前执行入口以兼容源码态与旧环境。
        const currentFile = fileURLToPath(import.meta.url);
        const currentDir = dirname(currentFile);
        const dedicatedWorker = join(currentDir, "keep-alive-worker.mjs");
        const bundledCli = join(currentDir, "ztcli.mjs");
        const spawnArgs = existsSync(dedicatedWorker)
          ? [dedicatedWorker, state.generation, mode]
          : existsSync(bundledCli)
            ? [bundledCli, "--keep-alive-worker", state.generation, mode]
            : [process.argv[1] || currentFile, "--keep-alive-worker", state.generation, mode];
        // 子进程在同一把锁下核对登记信息，不能占用调用方的终端和工作目录。
        const child = spawn(process.execPath, spawnArgs, {
          cwd: runDirectory(),
          windowsHide: true,
          detached: true,
          stdio: "ignore",
        });
        await once(child, "spawn");
        child.unref();
        state.pid = child.pid ?? null;
      }
      await savePrivateJson(keepAlivePath, state);
      if (mode === "activity" && isInteractive) {
        process.stderr.write(
          `已启动后台保活进程（PID ${state.pid}），每 ${intervalMs / 60_000} 分钟检查一次，空闲 ${current.keep_alive_ttl} 后退出。运行 ztcli auth keep-alive stop 可关闭。\n`,
        );
      }
      return state;
    },
    mode === "activity" ? 250 : 15_000,
  );
}

export async function recordActivity(
  config: Config,
  sid: string,
  meta: Meta<"read" | "write" | "dry-run">,
) {
  if (!config.keep_alive) return;
  try {
    await register(config, "activity", { sid });
  } catch {
    meta.warnings.push("未能启动或更新后台保活，请运行 ztcli auth status 查看状态。");
  }
}

export async function runKeepAlive(generation: string, immediate: boolean, interval = intervalMs) {
  if (!generation) throw new CliError("INVALID_ARGUMENT", "缺少保活进程标识");
  let state: KeepAliveState | undefined;
  try {
    state = await withSessionLock(async () => {
      const stored = await readKeepAlive();
      if (
        stored?.generation !== generation ||
        stored.pid !== process.pid ||
        stored.status === "stopped"
      )
        return;
      if (stored.status === "stopping") {
        await savePrivateJson(keepAlivePath, {
          ...stored,
          status: "stopped",
          pid: null,
          stop_reason: "stopped",
        });
        return;
      }
      stored.status = "running";
      await savePrivateJson(keepAlivePath, stored);
      return stored;
    });
  } catch (error) {
    const cliError =
      error instanceof CliError ? error : new CliError("INTERNAL_ERROR", "保活初始化失败");
    await updateState(
      generation,
      { status: "stopped", pid: null, stop_reason: cliError.code, last_error: cliError.code },
      undefined,
      1_000,
    ).catch(() => {});
    throw cliError;
  }
  if (!state) return;
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  const summary = {
    started_at: new Date(state.started_at).toISOString(),
    ended_at: "",
    stop_reason: "stopped",
    ticks_ok: 0,
    ticks_failed: 0,
    last_ok_at: null as string | null,
  };
  let reader: Reader | undefined;
  let failure: CliError | undefined;
  try {
    const config = await loadConfig();
    for (;;) {
      if (controller.signal.aborted) break;
      const live = await readKeepAlive();
      if (live?.generation !== generation || live.status !== "running") break;
      const current = await loadConfigOptional();
      if (
        !current ||
        siteKey(current) !== state.site ||
        current.allow_insecure_tls !== config.allow_insecure_tls ||
        current.session_store !== config.session_store
      ) {
        throw new CliError("SESSION_EXPIRED", "站点、账号或连接配置已变更，保活已停止");
      }
      if (!state.foreground && !current.keep_alive) break;
      const now = Date.now();
      const deadline =
        live.diagnostic_until ??
        live.last_activity_at + durationMinutes(current.keep_alive_ttl) * 60_000;
      if (now >= deadline) {
        if (live.diagnostic_until) {
          summary.stop_reason = "duration_elapsed";
          break;
        }
        const ended = await updateState(
          generation,
          { status: "stopped", pid: null, stop_reason: "idle_timeout" },
          live.last_activity_at,
        );
        if (ended?.status === "running") continue;
        summary.stop_reason = "idle_timeout";
        break;
      }
      const last = live.last_check_at ?? live.started_at;
      const next = immediate
        ? now
        : (live.foreground ? last : Math.max(live.last_activity_at, last)) + interval;
      if (now < next) {
        // 休眠后按当前时间计算下次检查，不逐次补发。
        await delay(Math.min(3000, next - now, deadline - now), undefined, {
          signal: controller.signal,
        });
        continue;
      }
      const session = await getSession(current);
      if (!session) throw new CliError("AUTH_REQUIRED", "缺少登录会话，保活已停止");
      if (session.issued_at !== state.issued_at || (reader && reader.currentSid !== session.sid)) {
        throw new CliError("SESSION_EXPIRED", "登录会话已更换，保活已停止");
      }
      if (controller.signal.aborted || Date.now() >= deadline) continue;
      // 保活按轮处理网络故障，避免停止请求到达后仍在本轮连续重试。
      reader ??= new Reader(config, session.sid, { signal: controller.signal, retry: false });
      immediate = false;
      try {
        await reader.check();
        summary.ticks_ok++;
        state.last_ok_at = Date.now();
        summary.last_ok_at = new Date(state.last_ok_at).toISOString();
        state.consecutive_errors = 0;
        failure = undefined;
      } catch (error) {
        if (controller.signal.aborted) break;
        if (!(error instanceof CliError)) throw error;
        failure = error;
        summary.ticks_failed++;
        state.consecutive_errors++;
      }
      const checked = Date.now();
      const updated = await updateState(generation, {
        ticks_ok: summary.ticks_ok,
        ticks_failed: summary.ticks_failed,
        last_check_at: checked,
        last_ok_at: state.last_ok_at,
        consecutive_errors: state.consecutive_errors,
        last_error: failure?.code ?? null,
      });
      if (!updated) {
        failure = undefined;
        break;
      }
      if (state.foreground)
        process.stderr.write(
          `${new Date(checked).toISOString()} 保活${failure?.code ?? "成功"}，耗时 ${checked - now} ms\n`,
        );
      if (
        failure &&
        (failure.exitCode !== 7 || state.consecutive_errors >= 3 || checked + interval >= deadline)
      )
        break;
    }
  } catch (error) {
    if (!controller.signal.aborted)
      failure = error instanceof CliError ? error : new CliError("INTERNAL_ERROR", "保活异常停止");
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    if (controller.signal.aborted) {
      summary.stop_reason = "interrupted";
      failure = undefined;
    }
    if (failure) summary.stop_reason = failure.code;
    summary.ended_at = new Date().toISOString();
    await Promise.all([
      reader?.close(),
      updateState(generation, { status: "stopped", pid: null, stop_reason: summary.stop_reason }),
    ]);
  }
  if (failure)
    throw new CliError(failure.code, failure.message, { ...failure.details, ...summary });
  return summary;
}

export async function handleKeepAlive(
  meta: Meta,
  config: Config,
  opts: {
    foreground?: boolean;
    duration?: string;
    interval?: string;
    nonInteractive?: boolean;
    output?: string;
  },
) {
  const text = resolveOutputFormat(opts.output, config.default_output) === "text";
  if (!opts.foreground) {
    if (opts.duration || opts.interval || opts.nonInteractive)
      throw new CliError("INVALID_ARGUMENT", "诊断参数仅用于 --foreground");
    const started = await register(config, "start");
    if (started) {
      const deadline = Date.now() + 1_500;
      while (Date.now() < deadline) {
        const current = await readKeepAlive().catch(() => null);
        if (
          !current ||
          current.generation !== started.generation ||
          current.status !== "starting"
        ) {
          break;
        }
        await delay(50);
      }
    }
    const status = await keepAliveStatus({ ...config, keep_alive: true });
    if (status.status === "stopped") {
      meta.warnings.push(
        "后台保活在启动阶段已退出，当前环境可能限制常驻子进程；如需排查请使用 --foreground。",
      );
    } else if (status.status === "starting") {
      meta.warnings.push("后台保活仍在启动中，请稍后运行 ztcli auth status 确认状态。");
    }
    return output(meta, status, text ? `保活状态：${status.status}` : undefined);
  }
  if (!process.stdin.isTTY && !opts.nonInteractive)
    throw new CliError(
      "INVALID_ARGUMENT",
      "请在独立终端前台诊断，非交互终端需指定 --non-interactive",
    );
  if (opts.nonInteractive && opts.duration === undefined)
    throw new CliError("INVALID_ARGUMENT", "非交互前台诊断必须指定 --duration");
  const interval = durationMinutes(opts.interval ?? "8m");
  const duration = opts.duration === undefined ? undefined : durationMinutes(opts.duration);
  if (
    !(interval >= 1 && interval <= 30) ||
    (duration !== undefined && !(duration >= 1 && duration <= 1440))
  )
    throw new CliError(
      "INVALID_ARGUMENT",
      "检查间隔为 1m 至 30m，诊断时长为 1m 至 24h，单位 m 或 h",
    );
  const state = await register(
    config,
    "foreground",
    duration ? { duration: duration * 60_000 } : {},
  );
  if (!state) throw new CliError("STATE_CONFLICT");
  const result = await runKeepAlive(state.generation, true, interval * 60_000);
  if (!result) throw new CliError("STATE_CONFLICT");
  return output(
    meta,
    result,
    text
      ? `保活结束（${result.stop_reason}），成功 ${result.ticks_ok} 次，失败 ${result.ticks_failed} 次`
      : undefined,
  );
}
