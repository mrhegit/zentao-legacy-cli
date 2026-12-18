import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { shouldQuietAutoReloginSuccess } from "../../apps/ztcli/src/auth.js";
import { inspectBundledSkill, skillManifest } from "../../apps/ztcli/src/local.js";
import { parseZenTaoItemUrl, resolveEntityViewTarget } from "../../apps/ztcli/src/url.js";
import { startZenTaoMockServer, type ZenTaoMockServer } from "./helpers/zentao-mock-server.js";

const cli = resolve("apps/ztcli/dist/ztcli.mjs");

let workDir: string;
let homeDir: string;
let keyringFile: string;
let preloadHref: string;
let server: ZenTaoMockServer;

type RunOptions = {
  expectExit?: number;
  stdin?: string;
  keyringFail?: boolean;
  credentialReadOnly?: boolean;
  sessionReadOnly?: boolean;
  expectJson?: boolean;
  cwd?: string;
};

type CliJsonEnvelope = {
  ok: boolean;
  meta: Record<string, unknown>;
  // biome-ignore lint/suspicious/noExplicitAny: 端到端测试按各子命令断言异构 JSON data 字段
  data: any;
  error: {
    code: string;
    message: string;
    retryable: boolean;
    details: Record<string, unknown>;
  };
};

async function runCli(args: string[], options: RunOptions = {}) {
  const { expectExit = 0, stdin, keyringFail = false, expectJson = true, cwd = homeDir } = options;
  const cleanEnv = { ...process.env };
  delete cleanEnv.HTTP_PROXY;
  delete cleanEnv.http_proxy;
  delete cleanEnv.HTTPS_PROXY;
  delete cleanEnv.https_proxy;
  delete cleanEnv.ALL_PROXY;
  delete cleanEnv.all_proxy;
  return new Promise<{ code: number; stdout: string; stderr: string; json: CliJsonEnvelope }>(
    (resolveRun, rejectRun) => {
      const command = ["--import", preloadHref, cli, "--no-keep-alive", ...args];
      const child = spawn(process.execPath, command, {
        cwd,
        windowsHide: true,
        env: {
          ...cleanEnv,
          HOME: homeDir,
          USERPROFILE: homeDir,
          TMPDIR: homeDir,
          TEMP: homeDir,
          TMP: homeDir,
          ZTCLI_E2E_KEYRING_FILE: keyringFile,
          ZTCLI_E2E_KEYRING_FAIL: keyringFail ? "1" : "0",
          ZTCLI_E2E_CREDENTIAL_READ_ONLY: options.credentialReadOnly ? "1" : "0",
          ZTCLI_E2E_SESSION_READ_ONLY: options.sessionReadOnly ? "1" : "0",
        },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += String(chunk);
      });
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.on("error", rejectRun);
      child.on("close", (code) => {
        const exitCode = code ?? -1;
        if (exitCode !== expectExit) {
          rejectRun(
            new Error(
              `命令退出码不符: ztcli ${args.join(" ")} 期望 ${expectExit} 实际 ${exitCode}\nstdout: ${stdout}\nstderr: ${stderr}`,
            ),
          );
          return;
        }
        resolveRun({
          code: exitCode,
          stdout,
          stderr,
          json: (expectJson && stdout.trim() ? JSON.parse(stdout) : null) as CliJsonEnvelope,
        });
      });
      if (stdin !== undefined) {
        child.stdin.end(stdin);
      } else {
        child.stdin.end();
      }
    },
  );
}

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), "ztcli-e2e-"));
  homeDir = join(workDir, "home");
  await mkdir(homeDir, { recursive: true });
  keyringFile = join(workDir, "mock-keyring.json");

  // 构造仅拦截 @napi-rs/keyring 的轻量子进程预加载桩，网络请求直连真实本地 Mock Server。
  const mockKeyringPath = join(workDir, "keyring-stub.mjs");
  const preloadPath = join(workDir, "preload.mjs");
  await writeFile(
    mockKeyringPath,
    `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const file = () => process.env.ZTCLI_E2E_KEYRING_FILE;
const shouldFail = () => process.env.ZTCLI_E2E_KEYRING_FAIL === "1";
const load = () => (existsSync(file()) ? JSON.parse(readFileSync(file(), "utf8")) : {});
export class Entry {
  constructor(service, name) {
    this.service = service;
    this.name = name;
    this.readOnly =
      (service === "ztcli.credential.v1" && process.env.ZTCLI_E2E_CREDENTIAL_READ_ONLY === "1") ||
      (service === "ztcli.session.v1" && process.env.ZTCLI_E2E_SESSION_READ_ONLY === "1");
  }
  getPassword() {
    if (shouldFail()) throw new Error("keyring unavailable");
    const store = load();
    return store[this.service]?.[this.name] ?? null;
  }
  setPassword(val) {
    if (shouldFail() || this.readOnly) throw new Error("keyring unavailable");
    const store = load();
    store[this.service] ??= {};
    store[this.service][this.name] = val;
    writeFileSync(file(), JSON.stringify(store, null, 2));
  }
  deletePassword() {
    if (shouldFail() || this.readOnly) throw new Error("keyring unavailable");
    const store = load();
    if (!store[this.service] || !(this.name in store[this.service])) return false;
    delete store[this.service][this.name];
    writeFileSync(file(), JSON.stringify(store, null, 2));
    return true;
  }
}
`,
  );
  await writeFile(
    preloadPath,
    `
import { registerHooks } from "node:module";
const stubUrl = ${JSON.stringify(pathToFileURL(mockKeyringPath).href)};
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@napi-rs/keyring") return { shortCircuit: true, url: stubUrl };
    return next(specifier, context);
  },
});
`,
  );
  preloadHref = pathToFileURL(preloadPath).href;

  execFileSync("git", ["init", "-q", "-b", "feat/zt-1001-e2e"], {
    cwd: homeDir,
    windowsHide: true,
  });
  await writeFile(join(homeDir, "README.txt"), "init\n");
  execFileSync(
    "git",
    ["-c", "user.name=Demo", "-c", "user.email=demo@example.invalid", "add", "README.txt"],
    { cwd: homeDir, windowsHide: true },
  );
  execFileSync(
    "git",
    ["-c", "user.name=Demo", "-c", "user.email=demo@example.invalid", "commit", "-q", "-m", "init"],
    { cwd: homeDir, windowsHide: true },
  );

  server = await startZenTaoMockServer({
    profile: "oss125",
    nextLoginSid: "sid-e2e-001",
    currentAccount: "demo",
  });
});

afterAll(async () => {
  await server.stop();
  await rm(workDir, { recursive: true, force: true, maxRetries: 5 });
});

beforeEach(async () => {
  server.reset({ profile: "oss125", nextLoginSid: "sid-e2e-001", currentAccount: "demo" });
  await rm(join(homeDir, ".config"), { recursive: true, force: true });
  await rm(keyringFile, { force: true });
});

describe("单包 ztcli 端到端全链路（配置、认证、只读、写入、附件与草稿）", () => {
  it("非业务写命令拒绝 --dry-run，不能修改配置或发起登录", async () => {
    const result = await runCli(["config", "set", "base_url", server.baseUrl, "--dry-run"], {
      expectExit: 2,
    });
    expect(result.json.error.code).toBe("INVALID_ARGUMENT");
    const login = await runCli(
      [
        "--dry-run",
        "auth",
        "login",
        "--url",
        server.baseUrl,
        "--account",
        "demo",
        "--password-stdin",
      ],
      { stdin: "example-only\n", expectExit: 2 },
    );
    expect(login.json.error.code).toBe("INVALID_ARGUMENT");
    expect(existsSync(keyringFile)).toBe(false);
    expect(existsSync(join(homeDir, ".config", "ztcli", "config.json"))).toBe(false);
  });

  it("完成 config -> auth login(--password-stdin) -> doctor -> my -> view -> comment -> task start(--dry-run/直写) -> file download/upload -> auth logout 完整闭环", async () => {
    // 1. config set / show
    const setUrl = await runCli(["config", "set", "base_url", server.baseUrl]);
    expect(setUrl.json.ok).toBe(true);
    expect(setUrl.json.data.config.base_url).toBe(server.baseUrl);
    expect(setUrl.json.data.config.allow_write).toBe(true);

    const shown = await runCli(["config", "show"]);
    expect(shown.json.data.initialized).toBe(true);
    expect(shown.json.data.config.base_url).toBe(server.baseUrl);

    // 2. 禁止明文 --password 参数，支持 --password-stdin 登录
    const badFlag = await runCli(["auth", "login", "--password", "secret"], { expectExit: 2 });
    expect(badFlag.json.error.code).toBe("INVALID_ARGUMENT");

    const loginRes = await runCli(["auth", "login", "--account", "demo", "--password-stdin"], {
      stdin: "example-only\n",
    });
    expect(loginRes.json.ok).toBe(true);
    expect(loginRes.json.data).toMatchObject({
      account: "demo",
      session_store: "keyring",
      credential_saved: true,
      auto_relogin_enabled: true,
    });

    // 3. auth status / check / doctor
    const statusRes = await runCli(["auth", "status"]);
    expect(statusRes.json.data.logged_in).toBe(true);
    expect(statusRes.json.data.auto_relogin_enabled).toBe(true);

    const checkRes = await runCli(["auth", "check"]);
    expect(checkRes.json.data.online).toBe(true);

    const doctorRes = await runCli(["doctor"]);
    expect(doctorRes.json.data).toMatchObject({
      config_valid: true,
      allow_write: true,
      session_present: true,
      session_store: "keyring",
    });

    // 4. my tasks / task view（分支自动推断单号 1001 + 联查关联需求 --full，纯干净 JSON 无 XML）
    const myTasks = await runCli(["my", "tasks"]);
    expect(myTasks.json.ok).toBe(true);
    expect(myTasks.json.data.length).toBeGreaterThan(0);
    expect(myTasks.stdout).not.toContain("<untrusted_zentao_data");

    const taskView = await runCli(["task", "view", "--full"]);
    expect(taskView.json.meta.inferred_from_branch).toBe("feat/zt-1001-e2e");
    expect(taskView.json.data.id).toBe(1001);
    expect(taskView.json.data.story.id).toBe(3001);
    expect(taskView.stdout).not.toContain("<untrusted_zentao_data");

    // 5. probe 正常探测且无多余预读
    const probeRes = await runCli(["probe", "task", "start", "1001"]);
    expect(probeRes.json.ok).toBe(true);
    expect(probeRes.json.data.fields.length).toBeGreaterThan(0);

    // 6. 单包内置写命令：--dry-run 退出码 0 且不发写 POST；直写立刻更新服务端状态
    server.clearLogs();
    const dryRun = await runCli(["task", "start", "1001", "--left", "4", "--dry-run"]);
    expect(dryRun.json.ok).toBe(true);
    expect(dryRun.json.meta.mode).toBe("dry-run");
    expect(dryRun.json.data.dry_run).toBe(true);
    expect(server.postLog).toHaveLength(0);
    expect(server.getState().tasks[1001].status).toBe("wait");

    const started = await runCli(["task", "start", "1001", "--left", "4", "--text", "开始联调"]);
    expect(started.json.ok).toBe(true);
    expect(started.json.meta.mode).toBe("write");
    expect(started.json.data.dry_run).toBe(false);
    expect(server.getState().tasks[1001].status).toBe("doing");

    const commented = await runCli(["comment", "task", "1001", "--text", "补充联调日志"]);
    expect(commented.json.ok).toBe(true);
    expect(
      server
        .getState()
        .actions.some((a) => a.objectID === 1001 && a.comment.includes("补充联调日志")),
    ).toBe(true);

    // 7. config.allow_write = false 一键阻断所有写操作，开启后恢复
    await runCli(["config", "set", "allow_write", "false"]);
    const blockedWrite = await runCli(["comment", "task", "1001", "--text", "应被拦截"], {
      expectExit: 4,
    });
    expect(blockedWrite.json.error.code).toBe("POLICY_DENIED");
    expect(blockedWrite.json.error.retryable).toBe(false);
    await runCli(["config", "set", "allow_write", "true"]);

    // 8. file upload（允许含 token 文件名，拦截 .env）-> file list -> file download（流式干净文件名）
    const safeUpload = join(workDir, "oauth-token-bug.txt");
    await writeFile(safeUpload, "bug repro steps\n");
    const upRes = await runCli(["file", "upload", "task", "1001", "--attach", safeUpload]);
    expect(upRes.json.ok).toBe(true);

    const envFile = join(workDir, ".env");
    await writeFile(envFile, "SECRET=123\n");
    const blockedUp = await runCli(["file", "upload", "task", "1001", "--attach", envFile], {
      expectExit: 4,
    });
    expect(blockedUp.json.error.code).toBe("POLICY_DENIED");

    const fileList = await runCli(["file", "list", "task", "1001"]);
    const uploadedFile = fileList.json.data.find((f: { title: string }) =>
      f.title.includes("oauth-token-bug"),
    );
    expect(uploadedFile).toBeTruthy();

    const dlDir = join(workDir, "downloads");
    const dlRes = await runCli(["file", "download", String(uploadedFile.id), "--out", dlDir]);
    expect(dlRes.json.ok).toBe(true);
    expect(basename(dlRes.json.data.path)).not.toMatch(/^ztcli-[a-f0-9-]{36}-/);
    expect(await readFile(dlRes.json.data.path, "utf8")).toBe("bug repro steps\n");

    // 9. draft --out 无需 .gitignore 直接写入，skill export 正常导出
    const draftPath = join(homeDir, "my-bug-draft.md");
    const draftRes = await runCli([
      "draft",
      "bug",
      "--product",
      "8",
      "--title",
      "测试草稿",
      "--out",
      draftPath,
    ]);
    expect(draftRes.json.data.output_path).toBe(draftPath);
    expect(await readFile(draftPath, "utf8")).toContain("测试草稿");

    const skillDir = join(workDir, "exported-skill");
    const skillRes = await runCli(["skill", "export", "--to", skillDir]);
    expect(skillRes.json.data.files).toContain("SKILL.md");

    // 10. auth logout 清理会话与凭据
    const logoutRes = await runCli(["auth", "logout"]);
    expect(logoutRes.json.data.session_cleared).toBe(true);
    expect(logoutRes.json.data.credential_cleared).toBe(true);

    const afterLogout = await runCli(["auth", "status"]);
    expect(afterLogout.json.data.logged_in).toBe(false);
  }, 30_000);

  it("Keyring 不可用时自动降级到 0600 session.json，不存明文密码且后续查询正常", async () => {
    await runCli(["config", "set", "base_url", server.baseUrl]);
    const loginRes = await runCli(["auth", "login", "--account", "demo", "--password-stdin"], {
      stdin: "example-only\n",
      keyringFail: true,
    });
    expect(loginRes.json.data).toMatchObject({
      session_store: "file",
      credential_saved: false,
      allow_auto_relogin: false,
      auto_relogin_enabled: false,
    });

    const sessionPath = join(homeDir, ".config", "ztcli", "session.json");
    expect(existsSync(sessionPath)).toBe(true);
    const content = await readFile(sessionPath, "utf8");
    expect(content).toContain("sid-e2e-001");
    expect(content).not.toContain("example-only");
    if (process.platform !== "win32") {
      expect((await stat(sessionPath)).mode & 0o777).toBe(0o600);
    }

    const myRes = await runCli(["my", "tasks"], { keyringFail: true });
    expect(myRes.json.ok).toBe(true);
    await runCli(["config", "set", "default_account", "demo2"]);
    await runCli(["config", "set", "default_account", "demo"]);
    expect((await runCli(["auth", "status"])).json.data.allow_auto_relogin).toBe(false);
  }, 15_000);

  it.each(["跳过保存密码", "更新密码失败", "退出登录"])(
    "%s 时旧密码无法删除，提示用户并禁用自动重新登录",
    async (action) => {
      const login = [
        "auth",
        "login",
        "--url",
        server.baseUrl,
        "--account",
        "demo",
        "--password-stdin",
      ];
      await runCli(login, { stdin: "example-only\n" });
      const logout = action === "退出登录";
      if (action === "跳过保存密码") login.push("--no-save-password");
      const result = await runCli(logout ? ["auth", "logout"] : login, {
        credentialReadOnly: true,
        stdin: "new-example-only\n",
      });
      expect(result.stderr).toContain("无法确认旧密码已清除");
      expect(result.stderr).toContain("allow_auto_relogin");
      if (logout) {
        expect(result.json.data.credential_cleared).toBe(false);
      } else {
        expect(result.json.data).toMatchObject({
          credential_saved: false,
          allow_auto_relogin: false,
        });
      }
      const status = await runCli(["auth", "status"]);
      expect(status.json.data).toMatchObject({
        logged_in: !logout,
        credential_saved: true,
        allow_auto_relogin: false,
        auto_relogin_enabled: false,
      });
      server.setEnforceSid("sid-after-expiry");
      server.setNextLoginSid("sid-after-expiry");
      const query = await runCli(["my", "tasks"], { expectExit: 3 });
      expect(query.json.error.code).toBe(logout ? "AUTH_REQUIRED" : "SESSION_EXPIRED");
    },
    15_000,
  );

  it("配置或 --no-refresh 可禁止读写、草稿和创建回查自动重新登录", async () => {
    let logins = 0;
    let created = 0;
    const site = createServer((req, res) => {
      if (req.url === "/user-login.json" && req.method === "POST") {
        logins++;
        res.setHeader("Set-Cookie", "zentaosid=sid-auth-test; HttpOnly");
        res.end(JSON.stringify({ status: "success", data: "{}" }));
        return;
      }
      if (req.url?.startsWith("/task-create-11")) {
        if (req.method === "POST") {
          created++;
          res.end(JSON.stringify({ result: "success", id: 42 }));
        } else {
          res.end('<form method="post"><input name="name"></form>');
        }
        return;
      }
      if (!created && req.url?.startsWith("/my-task-openedBy-")) {
        res.end(JSON.stringify({ status: "success", data: JSON.stringify({ tasks: [] }) }));
        return;
      }
      res.writeHead(302, { Location: "/user-login.html" });
      res.end();
    });
    await new Promise<void>((done) => site.listen(0, "127.0.0.1", done));
    try {
      const address = site.address();
      if (!address || typeof address === "string") throw new Error("测试站点未启动");
      await runCli(["config", "set", "base_url", `http://127.0.0.1:${address.port}`]);
      await runCli(["config", "set", "allow_auto_relogin", "false"]);
      const manual = await runCli(["auth", "login", "--account", "demo", "--password-stdin"], {
        stdin: "example-only\n",
      });
      expect(manual.json.data.note).toContain("禁用自动重新登录");
      for (const result of [manual, await runCli(["auth", "status"]), await runCli(["doctor"])]) {
        expect(result.json.data).toMatchObject({
          allow_auto_relogin: false,
          credential_saved: true,
          auto_relogin_enabled: false,
        });
      }
      const edit = ["task", "edit", "1001", "--pri", "3"];
      for (const args of [["my", "tasks"], edit]) {
        const result = await runCli(args, { expectExit: 3 });
        expect(result.json.error.code).toBe("SESSION_EXPIRED");
      }
      await runCli(["config", "set", "allow_auto_relogin", "true"]);
      for (const args of [
        ["auth", "check", "--no-refresh"],
        ["--no-refresh", "my", "tasks"],
        ["draft", "effort", "--id", "1001", "--check-story", "--no-refresh"],
        [...edit, "--dry-run", "--no-refresh"],
      ]) {
        const result = await runCli(args, { expectExit: 3 });
        expect(result.json.error.code).toBe("SESSION_EXPIRED");
      }
      const readback = await runCli(
        ["task", "create", "--project", "11", "--title", "回查时会话过期", "--no-refresh"],
        { expectExit: 8 },
      );
      expect(readback.json.error).toMatchObject({
        code: "WRITE_RESULT_UNKNOWN",
        details: { reason: "readback_failed" },
      });
      expect(created).toBe(1);
      expect(logins).toBe(1);
      const expired = await runCli(["auth", "check"], { expectExit: 3 });
      expect(expired.json.meta.session_refreshed).toBe(true);
      expect(logins).toBe(2);
    } finally {
      await new Promise<void>((done) => site.close(() => done()));
    }
  }, 30_000);

  it("会话失效时通过系统凭据库自动重新登录，认证失败时清除保存的密码", async () => {
    await runCli(["config", "set", "base_url", server.baseUrl]);
    await runCli(["auth", "login", "--account", "demo", "--password-stdin"], {
      stdin: "example-only\n",
    });

    // 1. 服务端要求新 sid，自动重新登录成功（JSON/非 TTY 模式静默成功提示，不污染 stderr）
    server.setEnforceSid("sid-e2e-002");
    server.setNextLoginSid("sid-e2e-002");
    const refreshed = await runCli(["my", "tasks"]);
    expect(refreshed.json.ok).toBe(true);
    expect(refreshed.json.meta.session_refreshed).toBe(true);
    expect(refreshed.stderr).not.toContain("已使用系统凭据库中的密码自动重新登录");

    // 2. 服务端失效且密码变更（登录被拒）-> 立即清除已保存密码防锁号
    let rejectLogin = false;
    const authServer = createServer((req, res) => {
      if (req.url === "/user-login.json" && req.method === "POST") {
        if (rejectLogin) {
          res.end(JSON.stringify({ status: "fail", message: "账号或密码错误" }));
          return;
        }
        res.setHeader("Set-Cookie", "zentaosid=sid-auth-1; HttpOnly");
        res.end(JSON.stringify({ status: "success", data: "{}" }));
        return;
      }
      res.writeHead(302, { Location: "/user-login.html" });
      res.end();
    });
    await new Promise<void>((done) => authServer.listen(0, "127.0.0.1", done));
    try {
      const addr = authServer.address();
      if (!addr || typeof addr === "string") throw new Error("authServer 未启动");
      await runCli(["config", "set", "base_url", `http://127.0.0.1:${addr.port}`]);
      await runCli(["auth", "login", "--account", "demo", "--password-stdin"], {
        stdin: "example-only\n",
      });
      rejectLogin = true;
      await rm(join(homeDir, ".config", "ztcli", "run", "relogin-cooldown.json"), { force: true });
      const authFail = await runCli(["my", "tasks"], { expectExit: 3 });
      expect(authFail.json.error.code).toBe("AUTH_REQUIRED");
      expect(authFail.json.error.details.credential_cleared).toBe(true);

      const status = await runCli(["auth", "status"]);
      expect(status.json.data.credential_saved).toBe(false);
      expect(status.json.data.logged_in).toBe(false);
    } finally {
      await new Promise<void>((done) => authServer.close(() => done()));
    }
  }, 20_000);

  it("内置 Skill 清单读取与缺失优雅降级校验", async () => {
    const manifest = await skillManifest();
    expect(manifest.name).toBe("zentao-legacy-cli");
    const missingBase = pathToFileURL(join(workDir, "nonexistent", "dist", "entry.mjs"));
    const status = await inspectBundledSkill(missingBase);
    expect(status.status).toBe("manifest_missing");
    expect(status.available).toBe(false);
  });

  it("仓库 .ztcli.json default_output 生效且写命令安全降级，auth login --url 失败不覆写原 base_url", async () => {
    await runCli(["config", "set", "base_url", server.baseUrl]);
    await runCli(["auth", "login", "--account", "demo", "--password-stdin"], {
      stdin: "example-only\n",
    });

    // 1. auth login --url 失败时不覆写原 base_url
    const failedLogin = await runCli(
      [
        "auth",
        "login",
        "--url",
        "http://127.0.0.1:1/zentao",
        "--account",
        "demo",
        "--password-stdin",
      ],
      { stdin: "example-only\n", expectExit: 7 },
    );
    expect(failedLogin.json.error.code).toBe("NETWORK_ERROR");
    const shown = await runCli(["config", "show"]);
    expect(shown.json.data.config.base_url).toBe(server.baseUrl);

    // 2. .ztcli.json default_output 生效：读命令生效，CLI -o 覆盖，写命令对非写格式安全回退 json、显式传入报错
    const repoCfgPath = join(homeDir, ".ztcli.json");
    await writeFile(repoCfgPath, JSON.stringify({ default_output: "md" }));
    try {
      const mdView = await runCli(["task", "view", "1001"], { expectJson: false });
      expect(mdView.stdout).toContain("# task #1001");

      const jsonView = await runCli(["task", "view", "1001", "-o", "json"]);
      expect(jsonView.json.ok).toBe(true);
      expect(jsonView.json.data.id).toBe(1001);

      const writeFallback = await runCli(["task", "start", "1001", "--left", "4", "--dry-run"]);
      expect(writeFallback.json.ok).toBe(true);
      expect(writeFallback.json.data.dry_run).toBe(true);

      const writeBadFormat = await runCli(
        ["task", "start", "1001", "--left", "4", "--dry-run", "-o", "md"],
        { expectExit: 2 },
      );
      expect(writeBadFormat.json.error.code).toBe("INVALID_ARGUMENT");
    } finally {
      await rm(repoCfgPath, { force: true });
    }
  }, 20_000);
});

describe("只读检索与输出裁剪", () => {
  beforeEach(async () => {
    await runCli(
      ["auth", "login", "--url", server.baseUrl, "--account", "demo", "--password-stdin"],
      {
        stdin: "example-only\n",
      },
    );
    server.clearLogs();
  });

  it("多编号按输入顺序保留成功和错误，超长结果可从文件完整读取", async () => {
    const args = ["task", "view", "1002", "99999", "1001", "--fields", "id,related"];
    const result = await runCli(args, { expectExit: 5 });
    expect(result.json).toMatchObject({
      ok: false,
      error: { code: "NOT_FOUND", retryable: false },
      data: {
        items: [
          { id: 1002, data: { id: 1002, related: { stories: [{ id: 3001 }] } } },
          { id: 1001, data: { id: 1001 } },
        ],
        errors: [{ id: 99999, code: "NOT_FOUND" }],
        summary: { requested: 3, succeeded: 2, failed: 1 },
      },
    });
    const spilled = await runCli([...args, "--max-stdout-bytes", "200"], { expectExit: 5 });
    expect(spilled.json.meta.spilled).toBe(true);
    expect(spilled.json.data.summary).toEqual(result.json.data.summary);
    expect(JSON.parse(await readFile(String(spilled.json.meta.spill_path), "utf8"))).toEqual(
      result.json.data,
    );
    expect(server.postLog).toHaveLength(0);
  });

  it("批量参数无效时不读取单据或尝试重新登录，报告具体子命令", async () => {
    const list = Array.from({ length: 101 }, (_, i) => String(i + 1));
    for (const args of [
      ["task", "view", "1001", "0"],
      ["task", "view", "1001", "1002", "--fields"],
      ["task", "view", "1001", "1001"],
      ["story", "view", "3001", "3002", "--fields", "id,unknown"],
      ["bug", "view", ...list],
      ["task", "edit", ...list, "--pri", "3"],
      ["task", "edit", "1001", "0", "--pri", "3"],
      ["task", "assign", "1001", "1002", "--id", "1001"],
    ]) {
      const invalid = await runCli(args, { expectExit: 2 });
      expect(invalid.json.meta.command).toBe(`ztcli ${args[0]} ${args[1]}`);
    }
    expect(server.getLog).toHaveLength(0);
    expect(server.postLog).toHaveLength(0);
  }, 15000);

  it("通过 HTTP 核对个人工时、用例、产品版本和版本转存摘要", async () => {
    const missing = await runCli(["effort", "list"], { expectExit: 2 });
    expect(missing.json.error.code).toBe("CAPABILITY_UNSUPPORTED");
    server.setProfile("biz413");
    const efforts = await runCli(["effort", "list", "--fields", "object_id,work,images"]);
    expect(efforts.json.data).toMatchObject([
      {
        object_id: 1001,
        work: expect.stringContaining("List<User>"),
        images: [{ anchor_id: "img-1" }],
      },
    ]);
    const cases = await runCli(["case", "list", "--product", "8", "--fields", "id"]);
    expect(cases.json.data).toEqual([{ id: 41 }]);
    const steps = await runCli(["case", "view", "41"]);
    expect(steps.json.data).toMatchObject({
      steps: [{ description: "提交订单" }],
      images: [{ source_field: "case.steps.expect" }],
    });
    const builds = await runCli(["build", "list", "--product", "8"]);
    expect(builds.json.data).toEqual([{ id: 12, name: "v1.2.0", product_id: 8 }]);
    const build = await runCli(["build", "view", "12", "--max-stdout-bytes", "100"]);
    expect(build.json.meta.spilled).toBe(true);
    expect(build.json.data).toMatchObject({ id: 12, name: "v1.2.0", story_total: 1, bug_total: 0 });
    expect(server.postLog).toHaveLength(0);
  }, 15000);

  it("会话过期立即停止批量请求，区分失败编号和未执行编号", async () => {
    server.setEnforceSid("expired-for-test");
    const result = await runCli(["task", "view", "1001", "1002", "1003", "--no-refresh"], {
      expectExit: 3,
    });
    expect(result.json.data).toMatchObject({
      summary: { requested: 3, succeeded: 0, failed: 1 },
      errors: [{ id: 1001, code: "SESSION_EXPIRED" }],
      skipped_ids: [1002, 1003],
    });
    expect(server.getLog).toHaveLength(1);
    expect(server.postLog).toHaveLength(0);
  });

  it("多编号文本显示汇总，Markdown 的需求版本差异只提示一次", async () => {
    server.mutateTask(1001, { storyVersion: 1 });
    const read = await runCli(["task", "view", "1001", "1002", "--full", "-o", "md"], {
      expectJson: false,
    });
    expect(read.stdout.match(/STORY_VERSION_DRIFT/g)).toHaveLength(1);
    const preview = await runCli(
      ["task", "edit", "1001", "1002", "--pri", "4", "--dry-run", "-o", "text"],
      { expectJson: false },
    );
    expect(preview.stdout).toContain("共 2 项，成功 2 项，失败 0 项");
    expect(server.postLog).toHaveLength(0);
  });

  it("批量编辑先校验全部编号，预览不提交，单项失败不重复写其他单据", async () => {
    const edit = ["task", "edit", "1001"];
    for (const id of ["0", "1001"]) {
      await runCli([...edit, id, "--pri", "4"], { expectExit: 2 });
    }
    const preview = await runCli([...edit, "1002", "--pri", "4", "--dry-run"]);
    expect(preview.json.data.items).toMatchObject([
      { data: { dry_run: true } },
      { data: { dry_run: true } },
    ]);
    expect(server.postLog).toHaveLength(0);
    const result = await runCli([...edit, "99999", "1002", "--pri", "4"], { expectExit: 5 });
    expect(result.json.data.summary).toEqual({ requested: 3, succeeded: 2, failed: 1 });
    expect(server.postLog).toHaveLength(2);
    expect(server.getState().tasks[1001].pri).toBe(4);
    expect(server.getState().tasks[1002].pri).toBe(4);
    server.setRouteResponseMode(/^\/task-edit-1002/, "http_302", {
      redirectLocation: "/maintenance.html",
      once: true,
    });
    const uncertain = await runCli([...edit, "99999", "1002", "--pri", "3"], { expectExit: 8 });
    expect(uncertain.json.data).toMatchObject({
      items: [{ id: 1001 }],
      errors: [
        { id: 99999, code: "NOT_FOUND" },
        { id: 1002, code: "WRITE_RESULT_UNKNOWN" },
      ],
    });
    expect(uncertain.json.error.retryable).toBe(false);
    expect(server.postLog).toHaveLength(4);
  }, 15000);

  it("三类详情 --brief 省略正文、附件与历史，--fields 只输出指定属性", async () => {
    for (const [kind, id, status] of [
      ["task", 1002, "doing"],
      ["bug", 2001, "active"],
      ["story", 3001, "active"],
    ] as const) {
      const view = [kind, "view", String(id)];
      const brief = await runCli([...view, "--brief"]);
      expect(brief.json.data).toMatchObject({ id, title: expect.any(String), status });
      for (const key of ["description", "steps", "spec", "verify", "history", "files", "raw"]) {
        expect(brief.json.data).not.toHaveProperty(key);
      }
      const projected = await runCli([...view, "--fields", "id,status"]);
      expect(projected.json.data).toEqual({ id, status });
    }
  }, 15_000);

  it("关联需求版本区分未核对、一致和不一致，批量和完整文件保留判断结果", async () => {
    const normal = await runCli(["task", "view", "1001"]);
    expect(normal.json.data.story_version_drift).toBeNull();
    expect(server.getLog.some(({ pathname }) => pathname.startsWith("/story-view"))).toBe(false);
    server.mutateTask(1001, { storyVersion: 1 });
    const drift = await runCli(["task", "view", "1001", "--fields", "story_version_drift"]);
    expect(drift.json.data).toEqual({ story_version_drift: true });
    const multi = await runCli([
      "task",
      "view",
      "1001",
      "1002",
      "--full",
      "--max-stdout-bytes",
      "200",
    ]);
    expect(multi.json.meta.spilled).toBe(true);
    const full = JSON.parse(await readFile(String(multi.json.meta.spill_path), "utf8"));
    expect(full.items).toMatchObject([
      { id: 1001, data: { story_version_drift: true } },
      { id: 1002, data: { story_version_drift: false } },
    ]);
    const checked = await runCli(["draft", "effort", "--id", "1001", "--check-story"]);
    expect(checked.json.data.story_check).toEqual({
      story_id: 3001,
      story_version: 1,
      latest_version: 2,
      story_version_drift: true,
    });
    expect(checked.json.data.markdown).toContain("请核对需求内容");
    server.mutateTask(1001, { storyVersion: 0 });
    const unknown = await runCli(["task", "view", "1001", "--full", "--max-stdout-bytes", "200"]);
    expect(unknown.json.meta.spilled).toBe(true);
    expect(unknown.json.data.story_version_drift).toBeNull();
    expect(unknown.json.meta.warnings).not.toContainEqual(
      expect.stringContaining("STORY_VERSION_DRIFT"),
    );
    expect(server.postLog).toHaveLength(0);
  }, 15_000);

  it("全局列表使用仓库默认容器，显式参数优先，列表不推断分支单号", async () => {
    const repoPath = join(homeDir, ".ztcli.json");
    await writeFile(repoPath, JSON.stringify({ default_project: 11, default_product: 8 }));
    try {
      for (const [kind, id] of [
        ["task", 1001],
        ["bug", 2001],
        ["story", 3001],
      ] as const) {
        const rows = await runCli([kind, "list", "--keyword", "订单", "--fields", "id"]);
        expect(rows.json.data).toEqual([{ id }]);
        expect(rows.json.meta.inferred_from_branch).toBeNull();
        expect(rows.json.meta.container).toEqual(
          kind === "task" ? { project_id: 11, source: "repo" } : { product_id: 8, source: "repo" },
        );
      }
      const override = await runCli(["task", "list", "--project", "99", "--fields", "id"]);
      expect(override.json.data).toEqual([{ id: 9001 }]);
      expect(override.json.meta.container).toEqual({ project_id: 99, source: "cli" });
      await writeFile(repoPath, "{");
      const invalid = await runCli(["task", "list", "-o", "json"], { expectExit: 4 });
      expect(invalid.json.error.code).toBe("CONFIG_INVALID");
      expect(server.postLog).toHaveLength(0);
    } finally {
      await rm(repoPath, { force: true });
    }
  }, 15_000);

  it("全局检索支持已关闭单据与组合筛选，指派人和创建日都按原始字段判断", async () => {
    const bugs = await runCli([
      "bug",
      "list",
      "--product",
      "8",
      "--all",
      "--status",
      "closed",
      "--assigned-to",
      "demo",
      "--since",
      "2026-12-10",
      "--until",
      "2026-12-10",
      "--fields",
      "id,status",
    ]);
    expect(bugs.json.data).toEqual([{ id: 2004, status: "closed" }]);
    const stories = await runCli([
      "story",
      "list",
      "--product",
      "8",
      "--limit",
      "1",
      "--page",
      "2",
      "--fields",
      "id",
    ]);
    expect(stories.json.data).toEqual([{ id: 3001 }]);
    expect(server.postLog).toHaveLength(0);
  }, 10_000);

  it("项目与产品支持分页，模块去除根占位，分组版本保留所属产品", async () => {
    const projects = await runCli(["project", "list", "--limit", "1", "--page", "2"]);
    expect(projects.json.data).toEqual([{ id: 12, name: "核心交付迭代-2", status: "doing" }]);
    expect(projects.json.meta.pagination).toMatchObject({ total: 3, returned: 1, has_more: true });
    const products = await runCli(["product", "list", "--limit", "1"]);
    expect(products.json.data).toEqual([{ id: 99, name: "越界产品", status: "normal" }]);
    const modules = await runCli(["module", "list", "--product", "8"]);
    expect(modules.json.data).toEqual([
      { id: 2, name: "/订单模块" },
      { id: 3, name: "/支付模块" },
    ]);
    const builds = await runCli(["build", "list", "--project", "11"]);
    expect(builds.json.data).toEqual([
      { id: 12, name: "v1.2.0", product_id: 8 },
      { id: 13, name: "v1.3.0", product_id: 99 },
    ]);
    expect(server.postLog).toHaveLength(0);
  }, 10_000);

  it("成员按姓名或账号查找，原始格式和溢出文件均只含公开字段，无权时明确失败", async () => {
    const list = ["user", "list", "--project", "11", "--keyword"];
    const name = await runCli([...list, "演示", "-o", "raw-json"]);
    expect(name.json.data).toEqual([{ account: "demo", realname: "演示用户" }]);
    expect(name.stdout + name.stderr).not.toMatch(/@example\.invalid|mock-mobile/);
    const byAccount = await runCli([...list, "QA", "--max-stdout-bytes", "100"]);
    expect(byAccount.json.data).toMatchObject({ entity: "user", count: 1 });
    const saved = await readFile(String(byAccount.json.meta.spill_path), "utf8");
    expect(JSON.parse(saved)).toEqual([{ account: "qa1", realname: "测试工程师" }]);
    const denied = await runCli(["user", "list", "--project", "99"], { expectExit: 4 });
    expect(denied.json.error.code).toBe("FORBIDDEN");
    expect(server.getLog.some(({ pathname }) => pathname.startsWith("/company-browse"))).toBe(
      false,
    );
    expect(server.postLog).toHaveLength(0);
  }, 10_000);

  it("冲突参数、无效日期或未知字段返回参数错误", async () => {
    for (const args of [
      ["task", "list"],
      ["task", "view", "1001", "--brief", "--fields", "id"],
      ["task", "view", "1001", "--brief", "--images"],
      ["task", "view", "1001", "--fields", "title", "--images"],
      ["story", "view", "3001", "--fields", "id,unknown_field"],
      ["task", "list", "--project", "11", "--all", "--page", "2"],
      ["task", "list", "--project", "11", "--max-items", "5"],
      ["bug", "list", "--product", "8", "--since", "2026-02-29"],
      ["story", "list", "--product", "8", "--since", "2026-12-11", "--until", "2026-12-10"],
    ]) {
      const invalid = await runCli(args, { expectExit: 2 });
      expect(invalid.json.error.code).toBe("INVALID_ARGUMENT");
    }
    expect(server.postLog).toHaveLength(0);
  }, 15_000);

  it("超大任务列表返回实体和数量，溢出文件保留完整投影", async () => {
    const title = "联调".repeat(3000);
    server.mutateTask(9001, { name: title });
    const result = await runCli(["task", "list", "--project", "99", "--fields", "id,title"]);
    expect(result.json.meta.spilled).toBe(true);
    expect(result.json.data).toMatchObject({ entity: "task", count: 1 });
    expect(Buffer.byteLength(result.stdout)).toBeLessThan(3072);
    const saved = await readFile(String(result.json.meta.spill_path), "utf8");
    expect(JSON.parse(saved)).toEqual([{ id: 9001, title }]);
  });
});

describe("诊断能力探测、仓库配置容错与 CAPABILITY_UNSUPPORTED 修复建议", () => {
  beforeEach(async () => {
    await runCli(
      ["auth", "login", "--url", server.baseUrl, "--account", "demo", "--password-stdin"],
      { stdin: "example-only\n" },
    );
    server.clearLogs();
  });

  it("auth check 与 doctor --online 探测企业版与开源版工时能力，不带 --online 零网络请求", async () => {
    // 1. 纯本地 doctor 不发送任何 HTTP 请求
    const localDoctor = await runCli(["doctor"]);
    expect(localDoctor.json.data).toMatchObject({
      config_valid: true,
      repo_config: expect.any(Object),
    });
    expect(localDoctor.json.data).not.toHaveProperty("online");
    expect(server.getLog).toHaveLength(0);

    // 2. 开源版 profile：effort_module === false
    server.setProfile("oss125");
    const ossCheck = await runCli(["auth", "check"]);
    expect(ossCheck.json.data).toMatchObject({
      online: true,
      capabilities: { effort_module: false },
    });
    const ossText = await runCli(["auth", "check", "-o", "text"], { expectJson: false });
    expect(ossText.stdout).toContain("站点能力：个人工时接口不可用");
    const ossDoctor = await runCli(["doctor", "--online"]);
    expect(ossDoctor.json.data).toMatchObject({
      online: true,
      capabilities: { effort_module: false },
    });

    // 3. 企业版 profile：effort_module === true，文本输出包含能力摘要
    server.setProfile("biz413");
    const bizCheckText = await runCli(["auth", "check", "-o", "text"], { expectJson: false });
    expect(bizCheckText.stdout).toContain("站点能力：支持日志工时");
    const bizDoctor = await runCli(["doctor", "--online"]);
    expect(bizDoctor.json.data).toMatchObject({
      online: true,
      capabilities: { effort_module: true },
    });

    // 4. 会话过期时 doctor --online 不崩溃，返回 online: false 与 online_error
    server.setEnforceSid("sid-expired-check");
    const expiredDoctor = await runCli(["doctor", "--online", "--no-refresh"]);
    expect(expiredDoctor.json.ok).toBe(true);
    expect(expiredDoctor.json.data).toMatchObject({
      config_valid: true,
      online: false,
      capabilities: null,
      online_error: { code: "SESSION_EXPIRED" },
    });
    expect(
      expiredDoctor.json.meta.warnings.some((w: string) => w.includes("SESSION_EXPIRED")),
    ).toBe(true);
  }, 20_000);

  it("任务检查成功后工时探测返回 401，报告会话过期且不触发重登", async () => {
    server.expireOnMyEfforts = true;
    const check = await runCli(["auth", "check"], { expectExit: 3 });
    expect(check.json.error.code).toBe("SESSION_EXPIRED");
    expect(server.getLog.map((request) => request.pathname)).toEqual([
      "/my-task-assignedTo-id_desc-0-1-1.json",
      "/my-effort-all-date_desc-0-1-1.json",
    ]);
    const doctor = await runCli(["doctor", "--online", "--no-refresh"]);
    expect(doctor.json.data).toMatchObject({
      online: false,
      online_error: { code: "SESSION_EXPIRED" },
      capabilities: null,
      session_present: true,
      credential_saved: true,
    });
  });

  it("doctor 与 config show 面对损坏 .ztcli.json 不崩溃，仅记入告警", async () => {
    const repoCfgPath = join(homeDir, ".ztcli.json");
    await writeFile(repoCfgPath, "{invalid-json");
    try {
      const doctorRes = await runCli(["doctor"]);
      expect(doctorRes.json.ok).toBe(true);
      expect(doctorRes.json.data.repo_config).toBeNull();
      expect(doctorRes.json.meta.warnings.some((w: string) => w.includes(".ztcli.json"))).toBe(
        true,
      );

      const showRes = await runCli(["config", "show"]);
      expect(showRes.json.ok).toBe(true);
      expect(showRes.json.data.repo_config).toBeNull();
      expect(showRes.json.meta.warnings.some((w: string) => w.includes(".ztcli.json"))).toBe(true);
    } finally {
      await rm(repoCfgPath, { force: true });
    }
  });

  it("CAPABILITY_UNSUPPORTED 返回带目标命令的精准 remediation", async () => {
    // 企业版调用 task estimate -> 提示 effort add --task 1001
    server.setProfile("biz413");
    const estOnBiz = await runCli(
      ["task", "estimate", "1001", "--hours", "1", "--left", "2", "--work", "开发"],
      { expectExit: 2 },
    );
    expect(estOnBiz.json.error).toMatchObject({
      code: "CAPABILITY_UNSUPPORTED",
      remediation: expect.stringContaining("ztcli effort add --task 1001"),
    });

    // 开源版调用 effort add --task 1001 -> 提示 task estimate 1001
    server.setProfile("oss125");
    const effortTaskOnOss = await runCli(
      ["effort", "add", "--task", "1001", "--hours", "1", "--left", "2", "--work", "开发"],
      { expectExit: 2 },
    );
    expect(effortTaskOnOss.json.error).toMatchObject({
      code: "CAPABILITY_UNSUPPORTED",
      remediation: expect.stringContaining("ztcli task estimate 1001"),
    });

    // 开源版调用 effort add --bug 2001 -> 提示 comment bug 2001
    const effortBugOnOss = await runCli(
      ["effort", "add", "--bug", "2001", "--hours", "1", "--work", "排查"],
      { expectExit: 2 },
    );
    expect(effortBugOnOss.json.error).toMatchObject({
      code: "CAPABILITY_UNSUPPORTED",
      remediation: expect.stringContaining("ztcli comment bug 2001"),
    });
  }, 20_000);
});

describe("禅道详情 URL 直查与自动重登 stderr 降噪", () => {
  beforeEach(async () => {
    await runCli(
      ["auth", "login", "--url", server.baseUrl, "--account", "demo", "--password-stdin"],
      { stdin: "example-only\n" },
    );
    server.clearLogs();
  });

  it("parseZenTaoItemUrl 与 resolveEntityViewTarget 覆盖路径形式、子路径、查询参数及跨站/实体不匹配拒绝", () => {
    const rootBase = "https://zentao.example.internal";
    const subBase = "https://zentao.example.internal/zentao";

    expect(parseZenTaoItemUrl(`${rootBase}/task-view-1001.html`, rootBase)).toEqual({
      kind: "task",
      id: 1001,
    });
    expect(
      parseZenTaoItemUrl(`${rootBase}/bug-view-2001.json?onlybody=yes#history`, rootBase),
    ).toEqual({
      kind: "bug",
      id: 2001,
    });
    expect(parseZenTaoItemUrl(`${subBase}/story-view-3001.html`, subBase)).toEqual({
      kind: "story",
      id: 3001,
    });
    expect(parseZenTaoItemUrl(`${subBase}/index.php?m=task&f=view&taskID=1002`, subBase)).toEqual({
      kind: "task",
      id: 1002,
    });
    expect(parseZenTaoItemUrl(`${rootBase}/?m=bug&f=view&bugID=2002`, rootBase)).toEqual({
      kind: "bug",
      id: 2002,
    });
    expect(parseZenTaoItemUrl(`${rootBase}/index.php?m=story&f=view&id=3002`, rootBase)).toEqual({
      kind: "story",
      id: 3002,
    });

    // 跨源与子路径不匹配拒绝（含前缀相似子路径 /zt vs /zt2）
    expect(() =>
      parseZenTaoItemUrl("https://other.example.internal/task-view-1001.html", rootBase),
    ).toThrow(expect.objectContaining({ code: "POLICY_DENIED" }));
    expect(() => parseZenTaoItemUrl(`${rootBase}/other/task-view-1001.html`, subBase)).toThrow(
      expect.objectContaining({ code: "POLICY_DENIED" }),
    );
    expect(() => parseZenTaoItemUrl(`${rootBase}/zt2/task-view-1.html`, `${rootBase}/zt`)).toThrow(
      expect.objectContaining({ code: "POLICY_DENIED" }),
    );
    expect(() =>
      parseZenTaoItemUrl("https://user:pass@zentao.example.internal/task-view-1001.html", rootBase),
    ).toThrow(expect.objectContaining({ code: "POLICY_DENIED" }));

    // 查询参数模式拒绝非 / 与 /index.php 路径
    expect(() =>
      parseZenTaoItemUrl(`${rootBase}/other.php?m=task&f=view&taskID=1001`, rootBase),
    ).toThrow(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
    expect(() =>
      parseZenTaoItemUrl(`${subBase}/api/index.php?m=bug&f=view&bugID=2001`, subBase),
    ).toThrow(expect.objectContaining({ code: "INVALID_ARGUMENT" }));

    // 非法单号（0、负数、超长 11 位数字）在路径与查询参数模式下均拒绝
    for (const badId of ["0", "-1", "12345678901"]) {
      expect(() => parseZenTaoItemUrl(`${rootBase}/task-view-${badId}.html`, rootBase)).toThrow(
        expect.objectContaining({ code: "INVALID_ARGUMENT" }),
      );
      expect(() =>
        parseZenTaoItemUrl(`${rootBase}/index.php?m=task&f=view&taskID=${badId}`, rootBase),
      ).toThrow(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
    }

    // 实体不匹配拒绝
    expect(() =>
      resolveEntityViewTarget(`${rootBase}/bug-view-2001.html`, "task", rootBase),
    ).toThrow(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
  });

  it("支持 ztcli view <url> 与 task|bug|story view <id_or_url...>（含子路径、混合批量、跨站与实体校验）", async () => {
    // 1. 顶层 ztcli view <url> 支持 task/bug/story 标准路径与传统查询参数
    const viaTaskUrl = await runCli(["view", `${server.baseUrl}/task-view-1001.html`, "--brief"]);
    expect(viaTaskUrl.json.ok).toBe(true);
    expect(viaTaskUrl.json.meta.command).toBe("ztcli view");
    expect(viaTaskUrl.json.data).toMatchObject({ id: 1001 });

    const viaBugQuery = await runCli([
      "view",
      `${server.baseUrl}/index.php?m=bug&f=view&bugID=2001`,
      "--fields",
      "id,status",
    ]);
    expect(viaBugQuery.json.data).toEqual({ id: 2001, status: "active" });

    const viaStoryUrl = await runCli([
      "view",
      `${server.baseUrl}/story-view-3001.json#spec`,
      "--brief",
    ]);
    expect(viaStoryUrl.json.data).toMatchObject({ id: 3001 });

    // ztcli view 传入需求链接时自动忽略 --full，且所有 view 拒绝 --dry-run
    const storyWithFull = await runCli([
      "view",
      `${server.baseUrl}/story-view-3001.html`,
      "--full",
    ]);
    expect(storyWithFull.json.ok).toBe(true);
    expect(storyWithFull.json.data).toMatchObject({ id: 3001 });

    const viewDryRun = await runCli(
      ["view", `${server.baseUrl}/task-view-1001.html`, "--dry-run"],
      { expectExit: 2 },
    );
    expect(viewDryRun.json.error.code).toBe("INVALID_ARGUMENT");

    // 2. task view 支持单条 URL 与混合批量（数字 + URL）
    const mixedBatch = await runCli([
      "task",
      "view",
      "1001",
      `${server.baseUrl}/task-view-1002.html`,
      "--fields",
      "id",
    ]);
    expect(mixedBatch.json.data.items).toMatchObject([{ id: 1001 }, { id: 1002 }]);

    // 重复编号（数字与 URL 指向同一单号）拒绝
    const dupRes = await runCli(["task", "view", "1001", `${server.baseUrl}/task-view-1001.html`], {
      expectExit: 2,
    });
    expect(dupRes.json.error.code).toBe("INVALID_ARGUMENT");

    // 3. 实体不匹配拒绝且不发请求
    server.clearLogs();
    const mismatch = await runCli(["task", "view", `${server.baseUrl}/bug-view-2001.html`], {
      expectExit: 2,
    });
    expect(mismatch.json.error.code).toBe("INVALID_ARGUMENT");
    expect(mismatch.json.error.message).toContain("bug view 2001");
    expect(server.getLog).toHaveLength(0);

    // 4. 跨站链接拒绝且不发请求
    const crossSite = await runCli(["view", "https://evil.example.invalid/task-view-1001.html"], {
      expectExit: 4,
    });
    expect(crossSite.json.error.code).toBe("POLICY_DENIED");
    expect(server.getLog).toHaveLength(0);

    // 5. ztcli view 传入纯数字给出清晰指引
    const bareId = await runCli(["view", "1001"], { expectExit: 2 });
    expect(bareId.json.error.code).toBe("INVALID_ARGUMENT");
    expect(bareId.json.error.message).toContain("task|bug|story view");

    // 6. 子路径站点直查验证
    const subProxy = createServer((req, res) => {
      const reqUrl = req.url ?? "/";
      if (!reqUrl.startsWith("/zentao/")) {
        res.writeHead(404);
        res.end();
        return;
      }
      const forwarded = `${server.baseUrl}${reqUrl.slice("/zentao".length)}`;
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", async () => {
        const upstream = await fetch(forwarded, {
          method: req.method,
          headers: {
            ...(req.headers.cookie ? { cookie: req.headers.cookie } : {}),
            ...(req.headers["content-type"]
              ? { "content-type": String(req.headers["content-type"]) }
              : {}),
          },
          body: chunks.length ? Buffer.concat(chunks) : undefined,
        });
        const setCookie = upstream.headers.getSetCookie();
        if (setCookie.length) res.setHeader("Set-Cookie", setCookie);
        res.writeHead(upstream.status, {
          "Content-Type": upstream.headers.get("content-type") ?? "application/json; charset=utf-8",
        });
        res.end(Buffer.from(await upstream.arrayBuffer()));
      });
    });
    await new Promise<void>((done) => subProxy.listen(0, "127.0.0.1", done));
    try {
      const addr = subProxy.address();
      if (!addr || typeof addr === "string") throw new Error("subProxy 未启动");
      const subBaseUrl = `http://127.0.0.1:${addr.port}/zentao`;
      await runCli(
        ["auth", "login", "--url", subBaseUrl, "--account", "demo", "--password-stdin"],
        { stdin: "example-only\n" },
      );
      const subView = await runCli(["view", `${subBaseUrl}/task-view-1001.html`, "--fields", "id"]);
      expect(subView.json.data).toEqual({ id: 1001 });

      const wrongSubPath = await runCli(
        ["view", `http://127.0.0.1:${addr.port}/other/task-view-1001.html`],
        { expectExit: 4 },
      );
      expect(wrongSubPath.json.error.code).toBe("POLICY_DENIED");
    } finally {
      await new Promise<void>((done) => subProxy.close(() => done()));
    }
  }, 20_000);

  it("shouldQuietAutoReloginSuccess 判定 JSON/非 TTY 静默，密钥环写入降级告警仍输出至 stderr", async () => {
    const origIsTTY = process.stderr.isTTY;
    try {
      Object.defineProperty(process.stderr, "isTTY", { value: true, configurable: true });
      expect(shouldQuietAutoReloginSuccess("json")).toBe(true);
      expect(shouldQuietAutoReloginSuccess("raw-json")).toBe(true);
      expect(shouldQuietAutoReloginSuccess("text")).toBe(false);
      expect(shouldQuietAutoReloginSuccess("md")).toBe(false);

      Object.defineProperty(process.stderr, "isTTY", { value: false, configurable: true });
      expect(shouldQuietAutoReloginSuccess("text")).toBe(true);
      expect(shouldQuietAutoReloginSuccess("md")).toBe(true);
    } finally {
      Object.defineProperty(process.stderr, "isTTY", { value: origIsTTY, configurable: true });
    }

    // 非 TTY 文本模式下自动重登成功也不污染 stderr
    await rm(join(homeDir, ".config", "ztcli", "run", "relogin-cooldown.json"), { force: true });
    server.setEnforceSid("sid-e2e-quiet-text");
    server.setNextLoginSid("sid-e2e-quiet-text");
    const textRefreshed = await runCli(["task", "view", "1001", "--brief", "-o", "text"], {
      expectJson: false,
    });
    expect(textRefreshed.stdout).toContain("1001");
    expect(textRefreshed.stderr).not.toContain("已使用系统凭据库中的密码自动重新登录");

    // 当密钥环在保存新会话时降级为 file 模式（sessionReadOnly），降级告警必须仍输出至 stderr
    await rm(join(homeDir, ".config", "ztcli", "run", "relogin-cooldown.json"), { force: true });
    server.setEnforceSid("sid-e2e-degraded-file");
    server.setNextLoginSid("sid-e2e-degraded-file");
    const degraded = await runCli(["my", "tasks"], { sessionReadOnly: true });
    expect(degraded.json.ok).toBe(true);
    expect(degraded.json.meta.session_refreshed).toBe(true);
    expect(degraded.stderr).toContain("密钥环无法保存新会话");
    expect(degraded.stderr).not.toContain("已使用系统凭据库中的密码自动重新登录");
  }, 20_000);
});
