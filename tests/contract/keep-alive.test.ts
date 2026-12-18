import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, unlink, utimes, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { metadata } from "@ztcli/cli-shared";
import { CliError } from "@ztcli/domain";
import { Reader } from "@ztcli/protocol-read";
import {
  ConfigSchema,
  type KeepAliveState,
  keepAlivePath,
  loadConfig,
  readKeepAlive,
  readOptionalFile,
  runDirectory,
  saveConfig,
  savePrivateJson,
  sessionFilePath,
  withSessionLock,
} from "@ztcli/security";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  handleKeepAlive,
  keepAliveStatus,
  recordActivity,
} from "../../apps/ztcli/src/keep-alive.js";
import { startZenTaoMockServer, type ZenTaoMockServer } from "./helpers/zentao-mock-server.js";

const home = await vi.hoisted(async () => {
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  return mkdtemp(join(tmpdir(), "ztcli-keep-alive-"));
});
vi.mock("node:os", async (original) => ({
  ...(await original<typeof import("node:os")>()),
  homedir: () => home,
}));
// 前台模拟活动不能意外派生真实后台。E2E 通过 execFile 运行独立的 CLI 进程。
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn: vi.fn(),
}));
const sleep = vi.hoisted(() =>
  vi.fn(async (ms: number) => {
    vi.setSystemTime(Date.now() + ms);
  }),
);
vi.mock("node:timers/promises", async (original) => ({
  ...(await original<typeof import("node:timers/promises")>()),
  setTimeout: sleep,
}));

const config = ConfigSchema.parse({
  base_url: "https://zt.example.invalid/zentao",
  default_account: "demo",
  session_store: "file",
});
const session = {
  v: 1,
  origin: "https://zt.example.invalid",
  base_path: "/zentao",
  account: "demo",
  cookie_name: "zentaosid",
  sid: "mock-session",
  issued_at: new Date().toISOString(),
  last_refreshed_at: null,
};
const run = (opts: Parameters<typeof handleKeepAlive>[2] = {}) =>
  handleKeepAlive(metadata("ztcli auth keep-alive start"), config, {
    output: "json",
    foreground: true,
    ...opts,
  });

afterAll(async () => {
  await rm(home, { recursive: true, force: true, maxRetries: 5 });
});

it("默认开启，空闲时间默认 2 小时，仅接受 15 分钟至 8 小时的整数时长", () => {
  expect(config).toMatchObject({ keep_alive: true, keep_alive_ttl: "2h" });
  for (const ttl of ["15m", "8h", "480m"]) {
    expect(ConfigSchema.safeParse({ ...config, keep_alive_ttl: ttl }).success).toBe(true);
  }
  for (const ttl of ["14m", "9h", "481m", "1.5h", "90", "0m"]) {
    expect(ConfigSchema.safeParse({ ...config, keep_alive_ttl: ttl }).success).toBe(false);
  }
});

describe("前台保活诊断", () => {
  beforeEach(async () => {
    expect(sessionFilePath).toBe(join(home, ".config", "ztcli", "session.json"));
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.spyOn(process, "stdin", "get").mockReturnValue({ isTTY: true } as typeof process.stdin);
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    vi.spyOn(Reader.prototype, "check").mockResolvedValue(undefined);
    await saveConfig(config);
    await savePrivateJson(sessionFilePath, session);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    sleep.mockReset();
  });

  it("默认立即检查，每 8 分钟一次，心跳不能延长 2 小时空闲期限", async () => {
    const start = Date.now();
    sleep.mockImplementation(async () => {
      vi.setSystemTime(Date.now() + 8 * 60_000);
    });
    await run();
    expect(Date.now() - start).toBe(2 * 3600_000);
    expect(process.stdout.write).toHaveBeenCalledTimes(1);
    const json = String(vi.mocked(process.stdout.write).mock.calls[0]?.[0]);
    expect(json).not.toContain(session.sid);
    expect(JSON.parse(json).data).toMatchObject({
      started_at: new Date(start).toISOString(),
      ended_at: new Date().toISOString(),
      stop_reason: "idle_timeout",
      ticks_ok: 15,
      ticks_failed: 0,
      last_ok_at: new Date(Date.now() - 8 * 60_000).toISOString(),
    });
    expect(process.stderr.write).toHaveBeenCalledTimes(15);
    expect((await loadConfig()).keep_alive).toBe(true);
    const state = await readFile(keepAlivePath, "utf8");
    expect(state).not.toContain(session.sid);
    expect(JSON.parse(state)).toMatchObject({ status: "stopped", stop_reason: "idle_timeout" });
  });

  it("持续业务活动超过 8 小时后仍可保活，按最后活动时间判断空闲", async () => {
    const start = Date.now();
    sleep.mockImplementation(async () => {
      vi.setSystemTime(Date.now() + 3600_000);
      if (Date.now() - start <= 9 * 3600_000) {
        await recordActivity(config, session.sid, metadata("ztcli task view"));
      }
    });
    await run();
    expect(Date.now() - start).toBe(11 * 3600_000);
    expect(await readKeepAlive()).toMatchObject({ status: "stopped", stop_reason: "idle_timeout" });
  });

  it("限时前台诊断不会因持续业务活动而推迟检查", async () => {
    sleep.mockImplementation(async () => {
      vi.setSystemTime(Date.now() + 60_000);
      await recordActivity(config, session.sid, metadata("ztcli task view"));
    });
    await run({ duration: "3m", interval: "1m", nonInteractive: true });
    expect(Reader.prototype.check).toHaveBeenCalledTimes(3);
  });

  it("进程探测无权限时保留登记，仅在确认进程不存在时报告退出", async () => {
    const probe = vi.spyOn(process, "kill");
    vi.mocked(Reader.prototype.check).mockImplementationOnce(async () => {
      probe.mockImplementationOnce(() => {
        throw Object.assign(new Error(), { code: "EPERM" });
      });
      expect(await readKeepAlive()).toMatchObject({ status: "running", pid: process.pid });
      probe.mockImplementationOnce(() => {
        throw Object.assign(new Error(), { code: "ESRCH" });
      });
      expect(await readKeepAlive()).toMatchObject({
        status: "stopped",
        stop_reason: "process_exited",
      });
    });
    await run({ duration: "1m" });
  });

  it("starting 状态遇 ESRCH 返回 start_terminated，stopping 状态遇 ESRCH 返回 stopped", async () => {
    const probe = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error(), { code: "ESRCH" });
    });
    const baseState: KeepAliveState = {
      generation: "gen-esrch-test",
      site: "site-hash",
      issued_at: session.issued_at,
      pid: 999_999,
      status: "starting",
      foreground: false,
      started_at: Date.now() - 1000,
      last_activity_at: Date.now() - 1000,
      last_check_at: null,
      last_ok_at: null,
      ticks_ok: 0,
      ticks_failed: 0,
      consecutive_errors: 0,
      stop_reason: null,
      last_error: null,
    };
    await savePrivateJson(keepAlivePath, baseState);
    expect(await readKeepAlive()).toMatchObject({
      status: "stopped",
      pid: null,
      stop_reason: "start_terminated",
    });

    await savePrivateJson(keepAlivePath, { ...baseState, status: "stopping" });
    expect(await readKeepAlive()).toMatchObject({
      status: "stopped",
      pid: null,
      stop_reason: "stopped",
    });
    expect(probe).toHaveBeenCalled();
  });

  it("只回收已失效的旧锁，释放时保留其他持有者的新锁", async () => {
    const path = join(runDirectory(), "session.lock");
    const old = new Date(Date.now() - 60_000);
    const probe = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error(), { code: "EPERM" });
    });
    await savePrivateJson(path, { pid: 123 });
    await utimes(path, old, old);
    const abandoned = `${path}.reclaim`;
    await savePrivateJson(abandoned, { pid: 321 });
    await utimes(abandoned, old, old);
    try {
      sleep.mockImplementationOnce(async () => {
        expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ pid: 123 });
        expect(JSON.parse(await readFile(abandoned, "utf8"))).toEqual({ pid: 321 });
        probe.mockImplementation(() => {
          throw Object.assign(new Error(), { code: "ESRCH" });
        });
      });
      await withSessionLock(() => writeFile(path, JSON.stringify({ pid: 456 })));
      expect(await readOptionalFile(abandoned)).toBeNull();
      expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ pid: 456 });
    } finally {
      await rm(abandoned, { force: true });
      await rm(path, { force: true });
    }
  });

  it("指定时长超过 8 小时，休眠唤醒只补一次，跨过截止时间后不再请求", async () => {
    const remaining: (number | null)[] = [];
    sleep.mockImplementation(async () => {
      remaining.push((await keepAliveStatus(config)).remaining_seconds);
      vi.setSystemTime(Date.now() + 8 * 3600_000);
    });
    await run({ duration: "9h", interval: "1m" });
    expect(remaining).toEqual([9 * 3600, 3600]);
    expect(Reader.prototype.check).toHaveBeenCalledTimes(2);
    expect(sleep.mock.calls[0]?.[0]).toBeLessThanOrEqual(30_000);
    expect(process.stdout.write).toHaveBeenCalledWith(
      expect.stringContaining('"stop_reason":"duration_elapsed"'),
    );
  });

  it("连续两次瞬断后成功会重置计数；再次连续三次失败才终止", async () => {
    const check = vi
      .mocked(Reader.prototype.check)
      .mockRejectedValueOnce(new CliError("NETWORK_ERROR"))
      .mockRejectedValueOnce(new CliError("RATE_LIMITED"))
      .mockResolvedValueOnce(undefined)
      .mockRejectedValue(new CliError("SERVER_ERROR"));
    await expect(run({ interval: "1m" })).rejects.toMatchObject({
      code: "SERVER_ERROR",
      details: {
        stop_reason: "SERVER_ERROR",
        ticks_ok: 1,
        ticks_failed: 5,
        last_ok_at: expect.any(String),
      },
    });
    expect(check).toHaveBeenCalledTimes(6);
    expect(process.stdout.write).not.toHaveBeenCalled();
    expect(await readKeepAlive()).toMatchObject({
      status: "stopped",
      ticks_failed: 5,
    });
  });

  it("最后一次网络检查失败也不能报成功", async () => {
    vi.mocked(Reader.prototype.check).mockRejectedValue(new CliError("NETWORK_ERROR"));
    await expect(run({ duration: "1m" })).rejects.toMatchObject({
      code: "NETWORK_ERROR",
      details: { ticks_failed: 1, ticks_ok: 0 },
    });
    expect(process.stdout.write).not.toHaveBeenCalled();
  });

  it.each(["SESSION_EXPIRED", "FORBIDDEN"] as const)("%s 立即停止，不重登", async (code) => {
    vi.mocked(Reader.prototype.check).mockRejectedValue(new CliError(code));
    await expect(run()).rejects.toMatchObject({
      code,
      details: { ticks_failed: 1, last_ok_at: null },
    });
    expect(sleep).not.toHaveBeenCalled();
  });

  it.each([
    ["注销", () => unlink(sessionFilePath), "AUTH_REQUIRED"],
    ["换站", () => saveConfig({ ...config, base_url: session.origin }), "SESSION_EXPIRED"],
    ["换号", () => saveConfig({ ...config, default_account: "other" }), "SESSION_EXPIRED"],
    ["修改 TLS", () => saveConfig({ ...config, allow_insecure_tls: true }), "SESSION_EXPIRED"],
    [
      "重登",
      () => savePrivateJson(sessionFilePath, { ...session, sid: "new-session" }),
      "SESSION_EXPIRED",
    ],
  ] as const)("%s 后不会发送第二次请求", async (_, change, code) => {
    vi.mocked(Reader.prototype.check).mockImplementationOnce(async () => {
      await change();
    });
    await expect(run()).rejects.toMatchObject({ code, details: { ticks_ok: 1, ticks_failed: 0 } });
    expect(Reader.prototype.check).toHaveBeenCalledTimes(1);
  });

  it("按 Ctrl+C 会释放登记并汇总", async () => {
    const previous = new Set(process.listeners("SIGINT"));
    sleep.mockImplementationOnce(async () => {
      const interrupt = process.listeners("SIGINT").find((listener) => !previous.has(listener));
      interrupt?.("SIGINT");
      throw new DOMException("中断", "AbortError");
    });
    await run();
    expect(process.stdout.write).toHaveBeenCalledTimes(1);
    expect(process.stdout.write).toHaveBeenCalledWith(
      expect.stringContaining('"stop_reason":"interrupted"'),
    );
    expect(await readKeepAlive()).toMatchObject({
      status: "stopped",
      stop_reason: "interrupted",
    });
  });

  it("非交互环境须显式确认，并在发请求前拒绝非法时长", async () => {
    vi.spyOn(process, "stdin", "get").mockReturnValue({ isTTY: false } as typeof process.stdin);
    await expect(run({ nonInteractive: false })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
    await expect(run({ nonInteractive: true })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      message: expect.stringContaining("--duration"),
    });
    for (const opts of [
      { interval: "0m" },
      { interval: "31m" },
      { duration: "25h" },
      { duration: "1.5h" },
    ]) {
      await expect(run({ nonInteractive: true, duration: "2m", ...opts })).rejects.toMatchObject({
        code: "INVALID_ARGUMENT",
      });
    }
    expect(Reader.prototype.check).not.toHaveBeenCalled();
  });
});

describe("CLI 后台保活", () => {
  const cli = resolve("apps/ztcli/bin/ztcli.mjs");
  // 仅在调用 CLI 时禁用系统密钥环。独立后台没有 --import，必须能直接复用文件会话。
  const preload = `data:text/javascript,${encodeURIComponent(`
    import { registerHooks } from "node:module";
    if (process.env.TEST_TERMINAL) {
      for (const stream of [process.stdin, process.stderr]) {
        Object.defineProperty(stream, "isTTY", { value: true });
      }
    }
    registerHooks({ resolve(name, context, next) {
      if (name === "@napi-rs/keyring") throw new Error("测试环境禁用密钥环");
      return next(name, context);
    } });
  `)}`;
  let server: ZenTaoMockServer;
  let dir: string;
  let settings: string;
  let stateFile: string;
  let workerPid: number | null;

  async function runCli(args: string[], terminal = false) {
    const child = promisify(execFile)(process.execPath, ["--import", preload, cli, ...args], {
      cwd: dir,
      windowsHide: true,
      timeout: 8_000,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: dir,
        USERPROFILE: dir,
        TEMP: dir,
        TMP: dir,
        TMPDIR: dir,
        ...(terminal && { TEST_TERMINAL: "1" }),
      },
    });
    child.child.stdin?.end(args.includes("--password-stdin") ? "example-only\n" : undefined);
    const result = await child;
    expect(result.stdout + result.stderr).not.toContain(session.sid);
    return result;
  }

  async function command(...args: string[]) {
    const { stdout, stderr } = await runCli(args);
    expect(stderr).not.toContain("已启动后台保活进程");
    const response = JSON.parse(stdout);
    expect(response.ok).toBe(true);
    return response.data;
  }

  async function waitForState(status: "running" | "stopped") {
    return vi.waitFor(
      async () => {
        const state = JSON.parse(await readFile(stateFile, "utf8")) as KeepAliveState;
        expect(state.status).toBe(status);
        expect(state.pid).toEqual(status === "running" ? expect.any(Number) : null);
        if (state.pid) workerPid = state.pid;
        return state;
      },
      { timeout: 8_000, interval: 100 },
    );
  }

  beforeAll(async () => {
    server = await startZenTaoMockServer();
  });
  beforeEach(async () => {
    server.reset({ enforceSid: session.sid, nextLoginSid: session.sid });
    workerPid = null;
    dir = await mkdtemp(join(home, "cli-"));
    settings = join(dir, ".config", "ztcli");
    stateFile = join(settings, "run", "keep-alive.json");
    await savePrivateJson(join(settings, "config.json"), {
      base_url: server.baseUrl,
      default_account: session.account,
      session_store: "file",
    });
    await savePrivateJson(join(settings, "session.json"), {
      ...session,
      origin: server.baseUrl,
      base_path: "",
    });
  });
  afterEach(async () => {
    const state = await readOptionalFile(stateFile);
    if (state && JSON.parse(state).status !== "stopped") {
      await command("auth", "keep-alive", "stop");
      await waitForState("stopped");
    }
    const pid = workerPid;
    if (pid) {
      await vi.waitFor(
        () => {
          expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
        },
        { timeout: 3_000 },
      );
    }
  }, 20_000);
  afterAll(async () => {
    await server.stop();
  });

  it("交互终端只在新进程启动时提示，状态可读且查询不延期", async () => {
    const query = ["task", "view", "1001"];
    const status = ["auth", "status", "-o", "text"];
    expect((await runCli(status)).stdout).toContain("后台进程：未启动");
    await command("config", "set", "keep_alive_ttl", "30m");
    const first = await runCli(query, true);
    const worker = await waitForState("running");
    expect(JSON.parse(first.stdout).ok).toBe(true);
    expect(first.stderr).toContain(`已启动后台保活进程（PID ${worker.pid}）`);
    expect(first.stderr).toContain("空闲 30m");
    expect(first.stderr).toContain("ztcli auth keep-alive stop");
    const current = (await runCli(status)).stdout;
    expect(current).toContain(`后台进程：运行中（PID ${worker.pid}）`);
    expect(current).toContain("预计剩余时间");
    expect(current).toContain("最近检查：尚未检查");
    expect((await waitForState("running")).last_activity_at).toBe(worker.last_activity_at);
    expect((await runCli(query, true)).stderr).not.toContain("已启动后台保活进程");
  }, 20_000);

  it("禁用时查询不启动，显式启动立即检查，停止后业务请求也不能重启", async () => {
    await command("config", "set", "keep_alive", "false");
    expect(JSON.parse((await runCli(["task", "view", "1001"], true)).stdout).ok).toBe(true);
    expect((await command("auth", "status")).keep_alive).toMatchObject({
      enabled: false,
      running: false,
    });
    server.clearLogs();
    await command("auth", "keep-alive", "start");
    await waitForState("running");
    await vi.waitFor(() => expect(server.getLog).toHaveLength(1), { timeout: 5_000 });
    expect(server.getLog[0]).toMatchObject({
      pathname: "/my-task-assignedTo-id_desc-0-1-1.json",
      cookie: `zentaosid=${session.sid}`,
    });
    const status = (await command("auth", "status")).keep_alive;
    expect(status).toMatchObject({
      enabled: true,
      running: true,
      status: "running",
      pid: expect.any(Number),
      last_check_at: expect.any(String),
      last_ok_at: expect.any(String),
    });
    expect((await command("doctor")).keep_alive).toMatchObject({
      pid: status.pid,
      last_activity_at: status.last_activity_at,
      last_ok_at: status.last_ok_at,
    });
    await command("auth", "keep-alive", "stop");
    await waitForState("stopped");
    expect(JSON.parse((await runCli(["task", "view", "1001"], true)).stdout).ok).toBe(true);
    expect((await command("auth", "status")).keep_alive).toMatchObject({
      enabled: false,
      running: false,
    });
    expect((await command("config", "show")).config.keep_alive).toBe(false);
    const text = (await runCli(["auth", "status", "-o", "text"])).stdout;
    expect(text).toContain("自动保活：关闭");
    expect(text).toContain("后台进程：已停止");
    expect(text).toContain("检查次数：成功 1 次，失败 0 次");
    expect(text).toContain("停止原因：收到停止请求");
    expect(text).not.toContain("预计剩余时间");
  }, 30_000);

  it("同账号以 --no-keep-alive 重新登录后旧进程自行退出，状态和诊断不沿用旧记录", async () => {
    await command("auth", "keep-alive", "start");
    const { pid } = await waitForState("running");
    if (pid === null) throw new Error("未登记原保活进程号");
    await vi.waitFor(
      async () => {
        const state = JSON.parse(await readFile(stateFile, "utf8"));
        expect(state).toMatchObject({ status: "running", ticks_ok: 1 });
      },
      { timeout: 5_000 },
    );
    server.setNextLoginSid("sid-replaced");
    const login = await command(
      "auth",
      "login",
      "--account",
      session.account,
      "--password-stdin",
      "--no-keep-alive",
    );
    expect(login.issued_at).not.toBe(session.issued_at);
    await waitForState("stopped");
    await vi.waitFor(
      () => {
        expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
      },
      { timeout: 3_000 },
    );
    const results = await Promise.all([command("auth", "status"), command("doctor")]);
    for (const result of results) {
      expect(result.keep_alive).toMatchObject({
        enabled: true,
        running: false,
        ticks_ok: 0,
        last_ok_at: null,
      });
    }
  }, 30_000);

  it("连接设置不变时保留进程，切换 TLS 时请求停止，换号后清除旧存储选择", async () => {
    const started = await runCli(["task", "view", "1001"], true);
    expect(JSON.parse(started.stdout).ok).toBe(true);
    const original = await waitForState("running");
    await command("config", "set", "allow_insecure_tls", "false");
    expect((await command("auth", "status")).keep_alive.pid).toBe(original.pid);
    await command("config", "set", "allow_insecure_tls", "true");
    const current = JSON.parse(await readFile(stateFile, "utf8"));
    expect(["stopping", "stopped"]).toContain(current.status);
    await waitForState("stopped");
    const switched = await command("config", "set", "default_account", "other");
    expect(switched.config).not.toHaveProperty("session_store");
    expect(switched.config.keep_alive).toBe(true);
  }, 20_000);

  it("保活内部入口缺少进程标识时返回参数错误", async () => {
    await expect(command("--keep-alive-worker")).rejects.toMatchObject({
      code: 2,
      stdout: expect.stringContaining('"code":"INVALID_ARGUMENT"'),
    });
  });

  it("工时草稿已读任务和需求，但本地时间参数无效时不启动保活", async () => {
    await expect(
      runCli(["draft", "effort", "--id", "1001", "--check-story", "--since", "invalid"], true),
    ).rejects.toMatchObject({ code: 2, stdout: expect.stringContaining("--since") });
    expect(server.getLog.map(({ pathname }) => pathname)).toEqual([
      "/task-view-1001.json",
      "/story-view-3001.json",
    ]);
    expect(await readOptionalFile(stateFile)).toBeNull();
  });

  it("会话文件暂不可读时保留同站点账号的保活进程信息", async () => {
    await command("auth", "keep-alive", "start");
    const { pid } = await waitForState("running");
    // 显式启动会立即读取会话，等首轮检查完成后再模拟状态查询时的读取失败。
    await vi.waitFor(
      async () => {
        const state = JSON.parse(await readFile(stateFile, "utf8")) as KeepAliveState;
        expect(state.ticks_ok).toBe(1);
      },
      { timeout: 5_000 },
    );
    const file = join(settings, "session.json");
    const saved = await readFile(file, "utf8");
    try {
      await writeFile(file, "{");
      for (const args of [["auth", "status"], ["doctor"]]) {
        const result = await command(...args);
        expect(result.keep_alive).toMatchObject({ running: true, pid });
        expect(result[args[0] === "auth" ? "logged_in" : "session_present"]).toBeNull();
      }
    } finally {
      await writeFile(file, saved);
    }
  }, 20000);

  it("仓库配置解析失败时不发送登录请求，不覆盖会话和 Skill", async () => {
    await promisify(execFile)("git", ["init", "-q"], {
      cwd: dir,
      windowsHide: true,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: dir,
        USERPROFILE: dir,
      },
    });
    const repoConfig = join(dir, ".ztcli.json");
    await writeFile(repoConfig, "{");
    // 模拟服务收到登录请求后会立即切换唯一有效 SID，旧会话将无法通过在线检查。
    server.setNextLoginSid("sid-should-not-be-issued");
    try {
      const to = join(dir, "skill-target");
      await expect(command("skill", "export", "--to", to, "--force")).rejects.toMatchObject({
        code: 4,
      });
      expect(await readOptionalFile(join(to, "SKILL.md"))).toBeNull();
      await expect(
        command("auth", "login", "--account", "demo", "--password-stdin"),
      ).rejects.toMatchObject({
        code: 4,
        stdout: expect.stringContaining('"code":"CONFIG_INVALID"'),
      });
    } finally {
      await unlink(repoConfig);
    }
    const saved = JSON.parse(await readFile(join(settings, "session.json"), "utf8"));
    expect(saved.sid).toBe(session.sid);
    expect((await command("auth", "check", "--no-keep-alive")).online).toBe(true);
    expect(await readOptionalFile(stateFile)).toBeNull();
  });

  it("损坏的保活状态不阻断注销，清除文件后仍报告密钥环无法核实", async () => {
    await savePrivateJson(stateFile, {});
    const result = await command("auth", "logout");
    expect(result.session_cleared).toBeNull();
    expect(await readOptionalFile(join(settings, "session.json"))).toBeNull();
    expect(await readOptionalFile(stateFile)).toBeNull();
  });

  it.each(["登录", "并发查询"])(
    "交互终端默认由%s拉起，后续业务仅更新活动时间",
    async (trigger) => {
      await command("task", "view", "1001", "--no-keep-alive");
      expect((await command("auth", "status")).keep_alive.running).toBe(false);
      if (trigger === "登录") {
        await unlink(join(settings, "session.json"));
        const loginRes = await runCli(
          ["auth", "login", "--account", "demo", "--password-stdin"],
          true,
        );
        const login = JSON.parse(loginRes.stdout).data;
        expect(login.session_store).toBe("file");
      } else {
        await Promise.all([
          runCli(["task", "view", "1001"], true),
          runCli(["bug", "view", "2001"], true),
        ]);
      }
      const first = await waitForState("running");
      await command("task", "view", "1001", "--no-keep-alive");
      if (trigger === "并发查询") {
        await expect(command("task", "view", "1001", "99999")).rejects.toMatchObject({
          code: 5,
          stdout: expect.stringContaining('"code":"NOT_FOUND"'),
        });
      }
      expect((await waitForState("running")).last_activity_at).toBe(first.last_activity_at);
      await Promise.all([command("task", "view", "1001"), command("my", "tasks")]);
      const current = await waitForState("running");
      expect(current.pid).toBe(first.pid);
      expect(current.generation).toBe(first.generation);
      expect(current.last_activity_at).toBeGreaterThan(first.last_activity_at);
      expect(current.ticks_ok).toBe(0);
      expect(server.getLog.some(({ pathname }) => pathname.endsWith("-0-1-1.json"))).toBe(false);
      if (trigger === "并发查询") {
        // 只调整隔离目录内的最后活动时间，真实后台在下轮轮询时应按空闲策略停止。
        await savePrivateJson(stateFile, {
          ...current,
          last_activity_at: Date.now() - 2 * 3600_000,
        });
        expect((await waitForState("stopped")).stop_reason).toBe("idle_timeout");
        expect((await runCli(["auth", "status", "-o", "text"])).stdout).toContain(
          "停止原因：空闲超时",
        );
        expect((await command("auth", "status")).keep_alive).toMatchObject({
          enabled: true,
          running: false,
          stop_reason: "idle_timeout",
        });
      }
    },
    30_000,
  );

  it("非 TTY 环境无运行中保活时，业务命令不派生新进程", async () => {
    await command("task", "view", "1001");
    expect(await readOptionalFile(stateFile)).toBeNull();
    expect((await command("auth", "status")).keep_alive).toMatchObject({
      enabled: true,
      running: false,
      status: "inactive",
      pid: null,
    });
  }, 15_000);

  it("auth keep-alive start 等待就绪返回 running，后续非 TTY 业务命令可正常续期", async () => {
    const startRes = await runCli(["auth", "keep-alive", "start"]);
    const startJson = JSON.parse(startRes.stdout);
    expect(startJson.ok).toBe(true);
    expect(startJson.meta.warnings).toEqual([]);
    expect(startJson.data).toMatchObject({
      enabled: true,
      running: true,
      status: "running",
      pid: expect.any(Number),
    });
    const first = await waitForState("running");
    expect(first.pid).toBe(startJson.data.pid);

    // 非 TTY 业务命令复用已运行的保活进程并续期 last_activity_at
    await new Promise((r) => setTimeout(r, 30));
    await command("task", "view", "1001");
    const renewed = await waitForState("running");
    expect(renewed.pid).toBe(first.pid);
    expect(renewed.generation).toBe(first.generation);
    expect(renewed.last_activity_at).toBeGreaterThan(first.last_activity_at);
  }, 20_000);

  it("start_terminated 暂停交互终端自动派生，显式 auth keep-alive start 可恢复启动", async () => {
    const { createHash } = await import("node:crypto");
    const site = createHash("sha256")
      .update(JSON.stringify([server.baseUrl, session.account]))
      .digest("hex");
    const terminatedAt = Date.now() - 5_000;
    await savePrivateJson(stateFile, {
      generation: "gen-terminated",
      site,
      issued_at: session.issued_at,
      pid: null,
      status: "stopped",
      foreground: false,
      started_at: terminatedAt,
      last_activity_at: terminatedAt,
      last_check_at: null,
      last_ok_at: null,
      ticks_ok: 0,
      ticks_failed: 0,
      consecutive_errors: 0,
      stop_reason: "start_terminated",
      last_error: null,
    });

    // 即便在交互终端执行业务命令，也不应循环派生新进程
    const viewRes = await runCli(["task", "view", "1001"], true);
    expect(JSON.parse(viewRes.stdout).ok).toBe(true);
    const statusText = (await runCli(["auth", "status", "-o", "text"])).stdout;
    expect(statusText).toContain("启动阶段被环境终止");
    expect(statusText).toContain("已暂停自动派生");
    expect((await command("auth", "status")).keep_alive).toMatchObject({
      running: false,
      status: "stopped",
      stop_reason: "start_terminated",
    });

    // 显式 auth keep-alive start 正常恢复并就绪
    const started = await command("auth", "keep-alive", "start");
    expect(started).toMatchObject({
      running: true,
      status: "running",
      stop_reason: null,
    });
    await waitForState("running");
  }, 20_000);

  it("独立 keep-alive-worker.mjs 与分包入口正常执行（缺参返回退出码 2，--version 快速早退一致，传递依赖零 cheerio/commander/protocol-write）", async () => {
    const distDir = resolve("apps/ztcli/dist");
    const workerEntry = join(distDir, "keep-alive-worker.mjs");

    // 递归遍历静态 ESM import（不含动态 import()），校验整个传递静态依赖树不含重依赖
    const visited = new Set<string>();
    const queue = [workerEntry];
    const staticImportRe = /(?:^|\n)\s*import\s+(?:[\s\S]*?\s+from\s+)?["'](\.\/[^"']+\.mjs)["']/g;
    while (queue.length > 0) {
      const current = queue.shift() as string;
      if (visited.has(current)) continue;
      visited.add(current);
      const source = await readFile(current, "utf8");
      expect(source, `静态传递依赖 ${current} 不应包含 CommanderError`).not.toContain(
        "CommanderError",
      );
      expect(source, `静态传递依赖 ${current} 不应包含 executeWrite`).not.toContain("executeWrite");
      expect(source, `静态传递依赖 ${current} 不应包含 cheerio`).not.toMatch(
        /\b(?:cheerio|htmlparser2)\b/i,
      );
      for (const match of source.matchAll(staticImportRe)) {
        const nextFile = resolve(distDir, match[1]);
        if (!visited.has(nextFile)) queue.push(nextFile);
      }
    }
    expect(visited.size).toBeGreaterThan(0);

    // 独立 worker 入口缺参时返回退出码 2 与标准 JSON 错误信封
    await expect(
      promisify(execFile)(process.execPath, [workerEntry], {
        cwd: dir,
        env: { ...process.env, HOME: home, USERPROFILE: home },
      }),
    ).rejects.toMatchObject({
      code: 2,
      stdout: expect.stringContaining('"code":"INVALID_ARGUMENT"'),
    });

    // --version 与 -V 快速早退输出与 package.json 一致
    const pkg = JSON.parse(await readFile(resolve("apps/ztcli/package.json"), "utf8")) as {
      version: string;
    };
    for (const flag of ["--version", "-V"]) {
      const res = await runCli([flag]);
      expect(res.stdout.trim()).toBe(pkg.version);
    }
  });
});
