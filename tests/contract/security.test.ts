import { execFileSync } from "node:child_process";
import { link, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, toNamespacedPath } from "node:path";
import { failure, inferId, metadata, repoConfig } from "@ztcli/cli-shared";
import { CliError, exitCodes } from "@ztcli/domain";
import {
  assertNotSensitivePath,
  assertSafeLocalFilePath,
  assertSafeOutputPath,
  buildSiteUrl,
  ConfigSchema,
  cleanFileName,
  configDir,
  getBasePath,
  getBaseUrlOrigin,
  normalizeBaseUrl,
  sanitize,
  sanitizeValue,
  stripBasePath,
  tryImageInfo,
} from "@ztcli/security";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkSince, draft, exportSkill } from "../../apps/ztcli/src/local.js";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const GIF_1X1 = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");

const mockState = vi.hoisted(() => ({
  keyringAvailable: true,
  keyringStore: new Map<string, string>(),
  homeDir: null as string | null,
}));

const nativeKeyringPath = createRequire(
  new URL("../../packages/security/package.json", import.meta.url),
).resolve("@napi-rs/keyring");

class MockKeyringEntry {
  #key: string;
  constructor(service: string, name: string) {
    this.#key = `${service}::${name}`;
  }
  getPassword() {
    if (!mockState.keyringAvailable) throw new Error("D-Bus secret service unavailable");
    return mockState.keyringStore.get(this.#key) ?? null;
  }
  setPassword(value: string) {
    if (!mockState.keyringAvailable) throw new Error("D-Bus secret service unavailable");
    mockState.keyringStore.set(this.#key, value);
  }
  deletePassword() {
    if (!mockState.keyringAvailable) throw new Error("D-Bus secret service unavailable");
    return mockState.keyringStore.delete(this.#key);
  }
}

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return {
    ...actual,
    homedir: () => mockState.homeDir ?? actual.homedir(),
  };
});

let workDir: string;
beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), "ztcli-sec-"));
  mockState.homeDir = null;
  mockState.keyringAvailable = true;
  mockState.keyringStore.clear();
});
afterEach(async () => {
  mockState.homeDir = null;
  vi.unstubAllGlobals();
  vi.resetModules();
  await rm(workDir, { recursive: true, force: true, maxRetries: 5 });
});

describe("统一配置 config.json 与 URL 解析底线", () => {
  it("允许 http/https、内网 IP、单标签域名、回环地址与可选子路径，并规范化尾斜杠", () => {
    const cases = [
      ["https://zentao.example.invalid/", "https://zentao.example.invalid"],
      ["http://192.168.1.10:8080/zentao/", "http://192.168.1.10:8080/zentao"],
      ["http://127.0.0.1:9000", "http://127.0.0.1:9000"],
      ["http://localhost:8080/zt", "http://localhost:8080/zt"],
      ["http://zentao-internal/biz/", "http://zentao-internal/biz"],
    ] as const;

    for (const [input, expected] of cases) {
      const cfg = ConfigSchema.parse({ base_url: input });
      expect(cfg.base_url).toBe(expected);
      expect(cfg.allow_write).toBe(true);
      expect(cfg.allowed_products).toEqual([]);
      expect(cfg.allowed_projects).toEqual([]);
      expect(cfg.allow_insecure_tls).toBe(false);
    }
  });

  it("拒绝 URL 内嵌用户名/密码、查询参数、片段、通配符与非 http(s) 协议", () => {
    const invalidUrls = [
      "https://user:pass@zentao.local",
      "https://user@zentao.local",
      "https://zentao.local/?zentaosid=abc",
      "https://zentao.local/#section",
      "https://*.zentao.local",
      "ftp://zentao.local",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "not-a-url",
    ];
    for (const bad of invalidUrls) {
      expect(ConfigSchema.safeParse({ base_url: bad }).success, bad).toBe(false);
    }
  });

  it("buildSiteUrl 与 stripBasePath 正确处理根路径与子路径站点", () => {
    expect(normalizeBaseUrl("https://corp.local/zentao///")).toBe("https://corp.local/zentao");
    expect(getBaseUrlOrigin("https://corp.local/zentao")).toBe("https://corp.local");
    expect(getBasePath("https://corp.local/zentao")).toBe("/zentao");
    expect(getBasePath("https://corp.local")).toBe("");

    expect(buildSiteUrl("https://corp.local/zentao", "/task-view-1.json")).toBe(
      "https://corp.local/zentao/task-view-1.json",
    );
    expect(buildSiteUrl("https://corp.local/zentao", "/zentao/task-view-1.json")).toBe(
      "https://corp.local/zentao/task-view-1.json",
    );
    expect(stripBasePath("/zentao/user-login.html", "https://corp.local/zentao")).toBe(
      "/user-login.html",
    );
    expect(stripBasePath("/user-login.html", "https://corp.local")).toBe("/user-login.html");
  });

  it("支持显式配置 allow_write、allowed_products、allowed_projects 与 allow_insecure_tls", () => {
    const cfg = ConfigSchema.parse({
      base_url: "https://intranet.local/zentao",
      default_account: "alice",
      default_output: "text",
      allow_write: false,
      allowed_products: [1, 2],
      allowed_projects: [10],
      allow_insecure_tls: true,
    });
    expect(cfg).toMatchObject({
      base_url: "https://intranet.local/zentao",
      default_account: "alice",
      default_output: "text",
      allow_write: false,
      allowed_products: [1, 2],
      allowed_projects: [10],
      allow_insecure_tls: true,
    });
  });
});

describe("会话存储：Keyring 优先与无 Keyring 时自动降级 0600 session.json", () => {
  beforeEach(() => {
    mockState.homeDir = join(workDir, "home-session");
    vi.resetModules();
    vi.doMock(nativeKeyringPath, () => ({ Entry: MockKeyringEntry }));
  });

  it("根路径复用已有会话，同域不同子路径的会话和密码各自独立", async () => {
    const sec = await import("@ztcli/security");
    const root = sec.ConfigSchema.parse({
      base_url: "https://corp.local/",
      default_account: "alice",
    });
    const a = sec.ConfigSchema.parse({ ...root, base_url: "https://corp.local/a/" });
    const b = sec.ConfigSchema.parse({ ...root, base_url: "https://corp.local/b" });
    mockState.keyringStore.set(
      "ztcli.session.v1::https://corp.local|alice",
      JSON.stringify({
        v: 1,
        origin: root.base_url,
        account: "alice",
        cookie_name: "zentaosid",
        sid: "sid-root",
        issued_at: new Date().toISOString(),
        last_refreshed_at: null,
      }),
    );
    expect((await sec.getSession(root))?.sid).toBe("sid-root");
    expect(await sec.getSession(a)).toBeNull();
    await sec.saveSession(a.base_url, "alice", "sid-a");
    await sec.saveCredential(a.base_url, "alice", "pw-a");
    expect(await sec.getSession(b)).toBeNull();
    expect(await sec.hasCredential(b)).toBe(false);
    await sec.saveSession(b.base_url, "alice", "sid-b");
    await sec.saveCredential(b.base_url, "alice", "pw-b");
    expect((await sec.getSession(a))?.sid).toBe("sid-a");
    expect((await sec.getCredential(a))?.password).toBe("pw-a");
    expect((await sec.getSession(b))?.sid).toBe("sid-b");
    expect((await sec.getCredential(b))?.password).toBe("pw-b");
    await sec.clearSession(b);
    await sec.clearCredential(b);
    expect(await sec.getSession(b)).toBeNull();
    expect(await sec.getCredential(b)).toBeNull();
    expect((await sec.getSession(a))?.sid).toBe("sid-a");
    expect((await sec.getCredential(a))?.password).toBe("pw-a");
    expect((await sec.getSession(root))?.sid).toBe("sid-root");
  });

  it("能确认无旧密码时保留配置，无法核实时禁用自动重新登录", async () => {
    const sec = await import("@ztcli/security");
    const { clearLoginCredential, createReader } = await import("../../apps/ztcli/src/auth.js");
    const config = await sec.initializeConfig("https://auth.example.invalid", {
      default_account: "alice",
      session_store: "keyring",
      keep_alive: false,
    });
    const deletion = vi
      .spyOn(MockKeyringEntry.prototype, "deletePassword")
      .mockImplementation(() => {
        throw new Error("credential read-only");
      });
    try {
      const empty = await clearLoginCredential(config);
      expect(empty).toMatchObject({ cleared: false, warning: "" });
      expect((await sec.loadConfig()).allow_auto_relogin).toBe(true);
      await sec.saveCredential(config.base_url, "alice", "example-only");
      mockState.keyringAvailable = false;
      const unconfirmed = await clearLoginCredential(config);
      expect(unconfirmed.warning).toContain("allow_auto_relogin");
      mockState.keyringAvailable = true;
      const current = await sec.loadConfig();
      expect(current.allow_auto_relogin).toBe(false);
      expect(await sec.hasCredential(current)).toBe(true);
      const request = vi.fn();
      vi.stubGlobal("fetch", request);
      await expect(createReader(current, true)).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
      expect(request).not.toHaveBeenCalled();
    } finally {
      deletion.mockRestore();
    }
  });

  it("Keyring 不可用时文件只保存会话，恢复后缺失或过期的文件会话都不触发自动登录", async () => {
    const sec = await import("@ztcli/security");
    const { createReader } = await import("../../apps/ztcli/src/auth.js");
    const baseUrl = "http://127.0.0.1:8080/zentao";
    const currentCfg = await sec.initializeConfig(baseUrl, {
      default_account: "alice",
      keep_alive: false,
    });

    // 1. Keyring 正常路径与非法 saveConfig 统一返回 CONFIG_INVALID（退出码 4）
    await expect(
      sec.saveConfig({ ...currentCfg, base_url: "https://user:pass@invalid.local" }),
    ).rejects.toMatchObject({ code: "CONFIG_INVALID", exitCode: 4 });
    const saved = await sec.saveSession(baseUrl, "alice", "sid-keyring-123");
    expect(saved.store).toBe("keyring");
    expect((await sec.getSession(currentCfg))?.sid).toBe("sid-keyring-123");
    expect(await sec.saveCredential(baseUrl, "alice", "super-secret-pass")).toBe(true);

    // 2. 拒绝非法 Cookie 字符（防 HTTP 头注入）
    await expect(sec.saveSession(baseUrl, "alice", "bad;injected=1")).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
    });
    await expect(sec.saveSession(baseUrl, "alice", "bad\r\nX-Inject: 1")).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
    });

    // 3. Keyring 不可用时自动降级到 0600 session.json，且密码绝不落盘
    mockState.keyringAvailable = false;
    expect(await sec.clearSession(currentCfg)).toBeNull();
    const fallback = await sec.saveSession(baseUrl, "alice", "sid-file-456");
    expect(fallback.store).toBe("file");
    const config = await sec.saveConfig({ ...currentCfg, session_store: fallback.store });
    expect((await sec.getSession(config))?.sid).toBe("sid-file-456");
    expect(await sec.saveCredential(baseUrl, "alice", "super-secret-pass")).toBe(false);
    expect(await sec.clearCredential(config)).toBeNull();
    const other = { ...config, base_url: "http://127.0.0.1:8080/other" };
    expect(await sec.getSession(other)).toBeNull();
    expect(await sec.clearSession(other)).toBeNull();

    const sessionFileContent = await readFile(sec.sessionFilePath, "utf8");
    expect(sessionFileContent).toContain("sid-file-456");
    expect(sessionFileContent).not.toContain("super-secret-pass");
    if (process.platform !== "win32") {
      expect((await stat(sec.sessionFilePath)).mode & 0o777).toBe(0o600);
    }

    mockState.keyringAvailable = true;
    expect(await sec.hasCredential(config)).toBe(true);
    const request = vi.fn(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "/zentao/user-login.html" },
        }),
    );
    vi.stubGlobal("fetch", request);
    const { reader } = await createReader(config, true);
    try {
      expect(reader.currentSid).toBe("sid-file-456");
      await expect(reader.check()).rejects.toMatchObject({ code: "SESSION_EXPIRED" });
    } finally {
      await reader.close();
    }
    expect(await sec.clearSession(config)).toBe(true);
    expect(await sec.getSession(config)).toBeNull();
    await expect(createReader(config, true)).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("自动重新登录的时间记录损坏时不阻止使用 CLI", async () => {
    const fakeHome = join(workDir, "home-runtime");
    await mkdir(join(fakeHome, ".config", "ztcli", "run"), { recursive: true });
    await writeFile(
      join(fakeHome, ".config", "ztcli", "run", "relogin-cooldown.json"),
      "{broken-json",
    );

    mockState.homeDir = fakeHome;
    vi.resetModules();
    const sec = await import("@ztcli/security");
    expect(await sec.checkAutoReloginCooldown(30)).toEqual({ allowed: true });
    await sec.recordAutoRelogin();
    const blocked = await sec.checkAutoReloginCooldown(30);
    expect(blocked.allowed).toBe(false);
    await sec.clearAutoReloginCooldown();
    expect(await sec.checkAutoReloginCooldown(30)).toEqual({ allowed: true });

    // 锁可重入
    const nested = await sec.withSessionLock(async () => sec.withSessionLock(async () => "ok"));
    expect(nested).toBe("ok");
  });
});

describe("凭据脱敏 sanitize（护底线且不误伤业务正文）", () => {
  it("剥离终端 ANSI 序列、内联图，并脱敏本工具凭据（zentaosid/Cookie/Authorization/URL 凭据）", () => {
    expect(sanitize("\u001b[31m红字\u001b[0m\x00正文\t保留\n换行")).toBe("红字正文\t保留\n换行");
    expect(sanitize("前缀 data:image/png;base64,iVBORw0KGgoAAAANS 后缀")).toBe(
      "前缀 [已剥离内联图] 后缀",
    );
    expect(sanitize("https://alice:topsecret@zentao.local/path")).toBe(
      "https://[已脱敏]@zentao.local/path",
    );
    expect(sanitize("Cookie: zentaosid=abc123; keepLogin=on")).toBe("[已脱敏]");
    expect(sanitize("Authorization: Bearer eyJhbGciOi.payload.sig")).toBe("[已脱敏]");
    expect(sanitize("zentaosid=abc123456 verifyRand=998877")).toBe("[已脱敏] [已脱敏]");
  });

  it("不误伤研发单据正文与 JSON 字段中正常的 token / secret / password / sid 业务讨论", () => {
    const devText =
      '接口文档：请求头需携带 token=demo_abc，配置项 secret="app-key"，字段 password: string，表主键 sid=42';
    expect(sanitize(devText)).toBe(devText);

    const payload = sanitizeValue({
      title: "修复 OAuth token 刷新逻辑",
      token: "sample-field-value",
      secret: "docs-example",
      password: "placeholder-field",
      cookie: "zentaosid=real-cookie",
      zentaosid: "real-sid",
      authorization: "Bearer real-jwt",
    });
    expect(payload.title).toBe("修复 OAuth token 刷新逻辑");
    expect(payload.token).toBe("sample-field-value");
    expect(payload.secret).toBe("docs-example");
    expect(payload.password).toBe("placeholder-field");
    expect(payload.cookie).toBe("[已脱敏]");
    expect(payload.zentaosid).toBe("[已脱敏]");
    expect(payload.authorization).toBe("[已脱敏]");
  });
});

describe("文件安全底线：文件名净化、高危私钥防呆与输出路径保护", () => {
  it("cleanFileName 拦截路径穿越与 Windows 保留名，且 160 字符内完整保留扩展名", () => {
    expect(cleanFileName("../../evil/..\\demo.pdf")).toBe("demo.pdf");
    expect(cleanFileName("NUL.txt")).toBe("_NUL.txt");
    expect(cleanFileName("CON")).toBe("_CON");
    expect(cleanFileName(`CON${" ".repeat(160)}x.txt`)).toBe("_CON.txt");
    const longBase = "很长的需求规格文档名称".repeat(20);
    const cleaned = cleanFileName(`${longBase}.docx`);
    expect(Array.from(cleaned).length).toBeLessThanOrEqual(160);
    expect(cleaned.endsWith(".docx")).toBe(true);
  });

  it("tryImageInfo 正确识别 PNG 与 GIF 文件头尺寸", () => {
    expect(tryImageInfo(PNG_1X1)).toEqual({ mime: "image/png", width: 1, height: 1 });
    expect(tryImageInfo(GIF_1X1)).toEqual({ mime: "image/gif", width: 1, height: 1 });
    expect(tryImageInfo(Buffer.from("plain text"))).toBeNull();
  });

  it("拦截高危敏感目录与私钥/环境文件，同时放行普通业务文件名（含 token/secret/credential）", async () => {
    const fakeHome = join(workDir, "fake-home");
    const externalDir = join(workDir, "outside-downloads");
    await mkdir(join(fakeHome, ".ssh"), { recursive: true });
    await mkdir(join(fakeHome, ".aws"), { recursive: true });
    await mkdir(join(fakeHome, ".gnupg"), { recursive: true });
    await mkdir(join(fakeHome, ".config", "ztcli"), { recursive: true });
    await mkdir(externalDir, { recursive: true });

    const blockedFiles = [
      join(fakeHome, ".ssh", "id_rsa"),
      join(fakeHome, ".aws", "credentials"),
      join(fakeHome, ".gnupg", "secring.gpg"),
      join(fakeHome, ".config", "ztcli", "config.json"),
      join(externalDir, ".env"),
      join(externalDir, ".env.production"),
      join(externalDir, "tls.pem"),
      join(externalDir, "private.key"),
      join(externalDir, "id_ed25519"),
    ];
    for (const file of blockedFiles) {
      await writeFile(file, "sensitive");
      await expect(
        assertSafeLocalFilePath(file, { homeDir: fakeHome, cwd: workDir }),
        file,
      ).rejects.toMatchObject({ code: "POLICY_DENIED" });
      await expect(
        assertNotSensitivePath(file, { homeDir: fakeHome, cwd: workDir }),
        file,
      ).rejects.toMatchObject({ code: "POLICY_DENIED" });
    }

    // 放行任意外部目录中的普通业务文件，即使名称含 token / secret / credential
    const allowedFiles = [
      join(externalDir, "oauth-token-bug.png"),
      join(externalDir, "secret-management-spec.md"),
      join(externalDir, "credential-flow.log"),
      join(externalDir, "report.pdf"),
    ];
    for (const file of allowedFiles) {
      await writeFile(file, "safe business content");
      const verified = await assertSafeLocalFilePath(file, { homeDir: fakeHome, cwd: workDir });
      expect(verified.size).toBe("safe business content".length);
    }

    // 指向高危私钥的符号链接会被 realpath 二次拦截；指向安全文件的软链正常放行
    const safeTarget = join(externalDir, "report.pdf");
    const safeLink = join(workDir, "safe-link.pdf");
    const badLink = join(workDir, "evil-link.txt");
    try {
      await symlink(safeTarget, safeLink);
      await symlink(join(fakeHome, ".ssh", "id_rsa"), badLink);
      const ok = await assertSafeLocalFilePath(safeLink, { homeDir: fakeHome, cwd: workDir });
      expect(ok.fileName).toBe("report.pdf");
      await expect(
        assertSafeLocalFilePath(badLink, { homeDir: fakeHome, cwd: workDir }),
      ).rejects.toMatchObject({ code: "POLICY_DENIED" });
    } catch (error) {
      // Windows 无开发者模式/管理员权限时可能返回 EPERM 无法创建软链，跳过软链子断言
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    }
  });

  it("强制导出 Skill 在覆盖任何文件前拒绝目录链接和共享文件", async () => {
    const outside = join(workDir, "outside");
    const original = join(outside, "read-workflow.md");
    await mkdir(outside);
    await writeFile(original, "original");
    for (const mode of ["dir", "file"]) {
      const to = join(workDir, mode);
      await mkdir(to);
      await writeFile(join(to, "SKILL.md"), "old");
      const refs = join(to, "references");
      if (mode === "dir") {
        await symlink(outside, refs, process.platform === "win32" ? "junction" : "dir");
      } else {
        await mkdir(refs);
        await link(original, join(refs, "read-workflow.md"));
      }
      await expect(exportSkill({ to, force: true })).rejects.toMatchObject({
        code: "POLICY_DENIED",
      });
      expect(await readFile(original, "utf8")).toBe("original");
      expect(await readFile(join(to, "SKILL.md"), "utf8")).toBe("old");
    }
  });

  it("输出路径不允许指向当前用户的密钥目录，包含尚未创建的文件", async () => {
    mockState.homeDir = workDir;
    for (const dir of [".ssh", ".aws", ".gnupg"]) {
      const target = toNamespacedPath(join(workDir, dir, "new-file"));
      expect(() => assertSafeOutputPath(target)).toThrow(CliError);
      await expect(assertNotSensitivePath(target)).rejects.toMatchObject({ code: "POLICY_DENIED" });
    }
  });

  it("assertSafeOutputPath 零子进程禁止写入 .git 与工具配置目录（含符号链接祖先展开），放行普通路径", async () => {
    expect(() => assertSafeOutputPath(join(workDir, ".git", "hooks", "pre-commit"))).toThrow(
      CliError,
    );
    expect(() => assertSafeOutputPath(join(configDir, "evil.json"))).toThrow(CliError);
    expect(assertSafeOutputPath(join(workDir, "output", "draft.md"))).toContain("draft.md");

    // 符号链接祖先目录指向 .git 或 configDir 时，realpathSync 展开后同样必须被拦截
    const fakeHome = join(workDir, "fake-home-out");
    mockState.homeDir = fakeHome;
    vi.resetModules();
    const { CliError: ReloadedCliError } = await import("@ztcli/domain");
    const sec = await import("@ztcli/security");
    const realGitDir = join(workDir, "repo", ".git");
    await mkdir(realGitDir, { recursive: true });
    await mkdir(sec.configDir, { recursive: true });
    const linkType = process.platform === "win32" ? "junction" : "dir";
    const gitLink = join(workDir, "safe-looking-git-link");
    const cfgLink = join(workDir, "safe-looking-cfg-link");
    try {
      await symlink(realGitDir, gitLink, linkType);
      await symlink(sec.configDir, cfgLink, linkType);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") return;
      throw error;
    }
    const assertPolicyDenied = (fn: () => unknown) => {
      let caught: unknown;
      try {
        fn();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ReloadedCliError);
      expect(caught).toMatchObject({ code: "POLICY_DENIED" });
    };
    assertPolicyDenied(() => sec.assertSafeOutputPath(join(gitLink, "hooks", "pre-commit")));
    assertPolicyDenied(() => sec.assertSafeOutputPath(join(cfgLink, "sub", "evil.json")));
  });
});

describe("本地 Git 防注入与错误信封", () => {
  it("工时和解决草稿按基线或提交范围列出文件统计，区分工作区且不推测工时", async () => {
    const run = (...args: string[]) =>
      execFileSync(
        "git",
        [
          "-c",
          "user.name=ztcli-test",
          "-c",
          "user.email=ztcli@example.invalid",
          "-c",
          "core.hooksPath=",
          "-c",
          "commit.gpgSign=false",
          "-c",
          "core.autocrlf=false",
          ...args,
        ],
        { cwd: workDir, encoding: "utf8", windowsHide: true },
      ).trim();
    run("init", "-q");
    const file = join(workDir, "进度 说明.txt");
    await writeFile(file, "a\nb\n");
    run("add", ".");
    run("commit", "-qm", "初始状态");
    const base = run("rev-parse", "HEAD");
    await writeFile(file, "a\nc\nd\n");
    await writeFile(join(workDir, "icon.bin"), Buffer.from([0, 1, 2]));
    run("add", ".");
    run("commit", "-qm", "修复同步 zentaosid=synthetic123");
    const head = run("rev-parse", "HEAD");
    await writeFile(file, "a\nc\nd\ne\n");
    const cwd = process.cwd();
    process.chdir(workDir);
    try {
      const effort = await draft("https://zentao.local", "effort", { id: "101", base: "HEAD~1" });
      await expect(
        draft("https://zentao.local", "effort", {
          id: "101",
          base: "HEAD~1",
          since: "2001-01-01",
        }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      expect(effort.evidence).toEqual({
        base,
        since: null,
        commits: [{ hash: head, subject: "修复同步 [已脱敏]" }],
        committed: expect.arrayContaining([
          { path: "进度 说明.txt", additions: 2, deletions: 1 },
          { path: "icon.bin", additions: null, deletions: null },
        ]),
        working_tree: [{ path: "进度 说明.txt", additions: 1, deletions: 0 }],
      });
      expect(effort.markdown).toContain("本次工时：待核对");
      expect(effort.markdown).toContain("进度 说明.txt");
      expect(JSON.stringify(effort)).not.toContain("synthetic123");
      const resolve = await draft("https://zentao.local", "resolve", {
        id: "102",
        since: "2001-01-01",
      });
      expect(resolve.evidence?.commits.map((commit) => commit.hash)).toEqual([head, base]);
      expect(resolve.evidence?.committed).toContainEqual({
        path: "进度 说明.txt",
        additions: 4,
        deletions: 1,
      });
      expect(resolve.markdown).toContain("验证结果：待核对");
    } finally {
      process.chdir(cwd);
    }
  });

  it("checkSince 与 draft 阻断 Git 参数注入，且错误信封不含 XML 包裹", async () => {
    expect(checkSince("2026-01-01")).toBe("2026-01-01");
    expect(checkSince("7 days ago")).toBe("7 days ago");
    expect(() => checkSince("--exec=calc")).toThrow(CliError);
    await expect(
      draft("https://zentao.local", "effort", { id: "1001", base: "--upload-pack=evil" }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

    // failure() 保持干净 server_excerpt 与正确 retryable
    const readErr = failure(
      metadata("ztcli task view", "read"),
      new CliError("NETWORK_ERROR", "超时", { server_excerpt: "提示 zentaosid=xyz" }),
    );
    expect(readErr.exit).toBe(exitCodes.NETWORK_ERROR);
    expect(readErr.envelope.error.retryable).toBe(true);
    expect(readErr.envelope.error.server_excerpt).toBe("提示 [已脱敏]");
    expect(readErr.envelope.error.server_excerpt).not.toContain("<untrusted_zentao_data");

    const writeErr = failure(
      metadata("ztcli task start", "write"),
      new CliError("NETWORK_ERROR", "超时"),
    );
    expect(writeErr.envelope.error.retryable).toBe(false);
  });

  it("仓库级 .ztcli.json 支持常用默认字段，推断单号时拒绝无效正则", async () => {
    const repoDir = join(workDir, "repo");
    await mkdir(repoDir, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repoDir, windowsHide: true });
    await writeFile(
      join(repoDir, ".ztcli.json"),
      JSON.stringify({
        base_url: "http://192.168.1.20/zentao/",
        default_project: 11,
        default_product: 8,
        default_output: "md",
      }),
    );
    const prevCwd = process.cwd();
    process.chdir(repoDir);
    try {
      const cfg = repoConfig();
      expect(cfg.base_url).toBe("http://192.168.1.20/zentao");
      expect(cfg.default_project).toBe(11);
      expect(cfg.default_product).toBe(8);
      expect(cfg.default_output).toBe("md");
      await writeFile(
        join(repoDir, ".ztcli.json"),
        JSON.stringify({ branch_patterns: [{ regex: "(", entity: "task" }] }),
      );
      expect(() => inferId("task")).toThrowError(
        expect.objectContaining({ code: "CONFIG_INVALID" }),
      );
    } finally {
      process.chdir(prevCwd);
    }
  });
});
