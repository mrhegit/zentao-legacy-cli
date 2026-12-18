import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { failure, metadata, output } from "@ztcli/cli-shared";
import { CliError } from "@ztcli/domain";
import { Reader } from "@ztcli/protocol-read";
import { executeWrite } from "@ztcli/protocol-write";
import { ConfigSchema } from "@ztcli/security";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { query } from "../../apps/ztcli/src/read.js";

let workDir: string;
it("批量写入后结果文件无法保存时仍返回成功编号和未知结果", async () => {
  const meta = metadata("ztcli task edit", "write");
  meta.budget_bytes = 1;
  const data = { items: [{ id: 12 }], errors: [{ id: 13, code: "WRITE_RESULT_UNKNOWN" }] };
  const { envelope } = failure(meta, new CliError("WRITE_RESULT_UNKNOWN"));
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    await output(
      meta,
      data,
      undefined,
      async () => {
        throw new Error("ENOSPC");
      },
      envelope.error,
    );
    expect(JSON.parse(String(stdout.mock.calls[0][0]))).toMatchObject({
      ok: false,
      data,
      error: { code: "WRITE_RESULT_UNKNOWN" },
      meta: { spilled: false },
    });
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining("勿整批重试"));
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
});
beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), "ztcli-scope-"));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.resetModules();
  vi.doUnmock("node:os");
  await rm(workDir, { recursive: true, force: true, maxRetries: 5 });
});

describe("ztcli config show / set 配置管理", () => {
  it("支持初始化 base_url、一键切换 allow_write 及设置/清空产品项目白名单与 TLS 选项", async () => {
    const fakeHome = join(workDir, "home");
    await mkdir(fakeHome, { recursive: true });

    vi.resetModules();
    vi.doMock("node:os", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:os")>();
      return { ...actual, homedir: () => fakeHome };
    });

    const { showConfig, setConfigValue } = await import("../../apps/ztcli/src/config-cmd.js");

    const before = await showConfig();
    expect(before.initialized).toBe(false);
    expect(before.config).toBeNull();

    const init = await setConfigValue("base_url", "http://192.168.10.5:8080/zentao/");
    expect(init.config.base_url).toBe("http://192.168.10.5:8080/zentao");
    expect(init.config.allow_write).toBe(true);
    expect(init.config.allow_auto_relogin).toBe(true);

    const disableWrite = await setConfigValue("allow_write", "false");
    expect(disableWrite.config.allow_write).toBe(false);
    await setConfigValue("allow_auto_relogin", "false");

    const setProducts = await setConfigValue("allowed_products", "1, 2, 2, 8");
    expect(setProducts.config.allowed_products).toEqual([1, 2, 8]);

    const setProjects = await setConfigValue("allowed_projects", "11,22");
    expect(setProjects.config.allowed_projects).toEqual([11, 22]);

    const clearProjects = await setConfigValue("allowed_projects", "all");
    expect(clearProjects.config.allowed_projects).toEqual([]);

    for (const raw of ["NONE", "", "  ", ",", " , , ", "1,,2", "1,"]) {
      await expect(setConfigValue("allowed_products", raw)).rejects.toMatchObject({
        code: "INVALID_ARGUMENT",
      });
    }
    expect((await showConfig()).config?.allowed_products).toEqual([1, 2, 8]);
    expect((await setConfigValue("allowed_products", "[]")).config.allowed_products).toEqual([]);
    const resetProducts = await setConfigValue("allowed_products", "1, 2, 2, 8");
    expect(resetProducts.config.allowed_products).toEqual([1, 2, 8]);

    const setTls = await setConfigValue("allow_insecure_tls", "true");
    expect(setTls.config.allow_insecure_tls).toBe(true);

    const setOutput = await setConfigValue("default_output", "text");
    expect(setOutput.config.default_output).toBe("text");

    const after = await showConfig();
    expect(after.initialized).toBe(true);
    expect(after.text).toContain("allow_auto_relogin: false");
    expect(after.config).toMatchObject({
      base_url: "http://192.168.10.5:8080/zentao",
      allow_write: false,
      allow_auto_relogin: false,
      allowed_products: [1, 2, 8],
      allowed_projects: [],
      allow_insecure_tls: true,
      default_output: "text",
    });

    // 非法配置项或值明确报错
    await expect(setConfigValue("unknown_key", "1")).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
    await expect(setConfigValue("allow_write", "maybe")).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
    await expect(setConfigValue("allow_auto_relogin", "maybe")).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
    await expect(setConfigValue("base_url", "https://u:p@zentao.local")).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });

    await setConfigValue("default_account", "alice");
    const same = await setConfigValue("base_url", "http://192.168.10.5:8080/zentao///");
    expect(same.config.default_account).toBe("alice");
    expect(same.config.allow_insecure_tls).toBe(true);
    const changed = await setConfigValue("base_url", "http://192.168.10.5:8080/another");
    expect(changed.config.default_account).toBeUndefined();
    expect(changed.config.allow_insecure_tls).toBe(false);
    expect(changed.config.allow_write).toBe(false);
  });

  it("resolveOutputFormat 与 resolveWriteOutputFormat 遵循 CLI > .ztcli.json > config.json > json 优先级", async () => {
    const repoDir = join(workDir, "repo-output-prio");
    await mkdir(repoDir, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repoDir, windowsHide: true });

    const { resolveOutputFormat, resolveWriteOutputFormat } = await import(
      "../../apps/ztcli/src/config-cmd.js"
    );
    const prevCwd = process.cwd();
    process.chdir(repoDir);
    try {
      // 1. 无 .ztcli.json 时回退 config.json，再回退 json
      expect(resolveOutputFormat(undefined, "table")).toBe("table");
      expect(resolveOutputFormat(undefined, undefined)).toBe("json");
      expect(resolveWriteOutputFormat(undefined, "table")).toBe("json");
      expect(resolveWriteOutputFormat(undefined, "text")).toBe("text");

      // 2. .ztcli.json default_output 优先于 config.json，但低于 CLI --output
      await writeFile(join(repoDir, ".ztcli.json"), JSON.stringify({ default_output: "md" }));
      expect(resolveOutputFormat(undefined, "table")).toBe("md");
      expect(resolveOutputFormat("text", "table")).toBe("text");
      // 写命令未显式传 -o 且仓库配置为非写格式 md 时安全回退 json；显式传 -o md 仍报 INVALID_ARGUMENT
      expect(resolveWriteOutputFormat(undefined, "text")).toBe("json");
      expect(() => resolveWriteOutputFormat("md", "text")).toThrow(
        expect.objectContaining({ code: "INVALID_ARGUMENT" }),
      );
      expect(() => resolveWriteOutputFormat("xml", "text")).toThrow(
        expect.objectContaining({ code: "INVALID_ARGUMENT" }),
      );

      // 3. .ztcli.json default_output = text 对写命令生效
      await writeFile(join(repoDir, ".ztcli.json"), JSON.stringify({ default_output: "text" }));
      expect(resolveWriteOutputFormat(undefined, "json")).toBe("text");
      expect(resolveWriteOutputFormat("json", "text")).toBe("json");
    } finally {
      process.chdir(prevCwd);
    }
  });
});

describe("本地登录配置与会话", () => {
  beforeEach(async () => {
    const fakeHome = join(workDir, "home-auth-login");
    await mkdir(fakeHome, { recursive: true });
    const keyringStore = new Map<string, string>();
    const nativeKeyringPath = createRequire(
      new URL("../../packages/security/package.json", import.meta.url),
    ).resolve("@napi-rs/keyring");

    vi.resetModules();
    vi.doMock("node:os", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:os")>();
      return { ...actual, homedir: () => fakeHome };
    });
    vi.doMock(nativeKeyringPath, () => ({
      Entry: class MockEntry {
        #key: string;
        constructor(service: string, name: string) {
          this.#key = `${service}::${name}`;
        }
        getPassword() {
          return keyringStore.get(this.#key) ?? null;
        }
        setPassword(value: string) {
          keyringStore.set(this.#key, value);
        }
        deletePassword() {
          return keyringStore.delete(this.#key);
        }
      },
    }));
  });

  it("命令启动后关闭自动重新登录，锁内复查不再使用已保存密码", async () => {
    const sec = await import("@ztcli/security");
    const { createReader } = await import("../../apps/ztcli/src/auth.js");
    const config = await sec.initializeConfig("https://auth.example.invalid", {
      default_account: "alice",
      keep_alive: false,
    });
    await sec.saveSession(config.base_url, "alice", "expired");
    await sec.saveCredential(config.base_url, "alice", "example-only");
    const fetch = vi.fn(async () => new Response(null, { status: 401 }));
    vi.stubGlobal("fetch", fetch);
    const { reader } = await createReader(config, true);
    try {
      const disabled = await sec.saveConfig({ ...config, allow_auto_relogin: false });
      await expect(reader.check()).rejects.toMatchObject({ code: "SESSION_EXPIRED" });
      await sec.clearSession(config);
      await expect(createReader(disabled, true)).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
      await expect(createReader(config, false)).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
      expect(await sec.hasCredential(disabled)).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      await reader.close();
    }
  });

  it.each([false, true])(
    "allow_insecure_tls 从 %s 切换后，自动重新登录在发送密码前停止",
    async (initial) => {
      const sec = await import("@ztcli/security");
      const { createReader } = await import("../../apps/ztcli/src/auth.js");
      const config = await sec.initializeConfig("https://auth.example.invalid", {
        default_account: "alice",
        allow_insecure_tls: initial,
        keep_alive: false,
      });
      await sec.saveCredential(config.base_url, "alice", "example-only");
      await sec.saveConfig({ ...config, allow_insecure_tls: !initial });
      const request = vi.fn();
      vi.stubGlobal("fetch", request);
      await expect(createReader(config, true)).rejects.toMatchObject({ code: "SESSION_EXPIRED" });
      expect(request).not.toHaveBeenCalled();
      expect(await sec.hasCredential(config)).toBe(true);
    },
  );

  it("auth login --url 在登录失败或账号非法时不覆写已有 config.json，仅登录成功后统一落盘", async () => {
    const sec = await import("@ztcli/security");
    const { handleAuthLogin } = await import("../../apps/ztcli/src/auth.js");
    const originalUrl = "https://original.zentao.local/zentao";
    await sec.initializeConfig(originalUrl, {
      allow_write: false,
      keep_alive: false,
      allow_insecure_tls: true,
    });

    let shouldSucceed = false;
    vi.stubGlobal("fetch", async () => {
      if (!shouldSucceed) {
        return new Response(JSON.stringify({ status: "fail", message: "密码错误" }));
      }
      return new Response(JSON.stringify({ status: "success", data: "{}" }), {
        headers: { "set-cookie": "zentaosid=sid-new-999; HttpOnly" },
      });
    });

    const withFakeStdin = async (password: string, fn: () => Promise<void>) => {
      const originalDescriptor = Object.getOwnPropertyDescriptor(process, "stdin");
      Object.defineProperty(process, "stdin", {
        configurable: true,
        value: Readable.from([`${password}\n`]),
      });
      try {
        await fn();
      } finally {
        if (originalDescriptor) {
          Object.defineProperty(process, "stdin", originalDescriptor);
        }
      }
    };

    // 1. 登录失败不覆写原 base_url
    await withFakeStdin("wrong-pass", async () => {
      await expect(
        handleAuthLogin(metadata("ztcli auth login"), {
          url: "https://new.zentao.local/zentao",
          account: "alice",
          passwordStdin: true,
          savePassword: false,
        }),
      ).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
    });
    const afterFail = JSON.parse(await readFile(sec.configPath, "utf8")) as {
      base_url: string;
      allow_write: boolean;
      allow_insecure_tls: boolean;
    };
    expect(afterFail.base_url).toBe(originalUrl);
    expect(afterFail.allow_write).toBe(false);
    expect(afterFail.allow_insecure_tls).toBe(true);

    // 2. 含控制字符的账号被 accountSchema 拦截且不覆写原 base_url
    await withFakeStdin("any-pass", async () => {
      await expect(
        handleAuthLogin(metadata("ztcli auth login"), {
          url: "https://new.zentao.local/zentao",
          account: "alice\x07",
          passwordStdin: true,
          savePassword: false,
        }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    });
    const afterBadAccount = JSON.parse(await readFile(sec.configPath, "utf8")) as {
      base_url: string;
    };
    expect(afterBadAccount.base_url).toBe(originalUrl);

    // 3. 登录成功后才统一落盘 base_url、default_account 与 session_store
    shouldSucceed = true;
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await withFakeStdin("right-pass", async () => {
        await handleAuthLogin(metadata("ztcli auth login"), {
          url: "https://new.zentao.local/zentao/",
          account: "alice",
          passwordStdin: true,
          savePassword: false,
        });
      });
    } finally {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
    }
    const afterSuccess = JSON.parse(await readFile(sec.configPath, "utf8")) as {
      base_url: string;
      default_account: string;
      session_store: string;
      allow_write: boolean;
      allow_insecure_tls: boolean;
    };
    expect(afterSuccess.base_url).toBe("https://new.zentao.local/zentao");
    expect(afterSuccess.default_account).toBe("alice");
    expect(["keyring", "file"]).toContain(afterSuccess.session_store);
    expect(afterSuccess.allow_write).toBe(false);
    expect(afterSuccess.allow_insecure_tls).toBe(false);
  });
});

it("编辑和附件上传按最终表单校验项目与产品，允许合法改派和取消关联", async () => {
  const config = ConfigSchema.parse({
    base_url: "https://corp.local/zentao",
    allowed_projects: [11, 12],
    allowed_products: [8],
  });
  const reader = new Reader(config, "sid");
  vi.spyOn(reader, "detail").mockImplementation(async (kind, id) => ({
    [kind]: { id, project: 11, product: 8, status: kind === "task" ? "wait" : "active" },
  }));
  let project = 22;
  let product = 8;
  const posts: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (init.method === "POST") {
      posts.push(String(url));
      return Response.json({ result: "success" });
    }
    return new Response(`<form method="post" action="${new URL(url).pathname}">
      <input type="hidden" name="project" value="${project}">
      <input type="hidden" name="product" value="${product}">
      <input name="pri" value="1"></form>`);
  });
  const path = join(workDir, "example.txt");
  await writeFile(path, "example");
  const task = { action: "task.edit", entity_type: "task", entity_id: 55, pri: 3 } as const;
  const bug = { action: "bug.edit", entity_type: "bug", entity_id: 66, pri: 3 } as const;
  const args = [config, "alice", () => "sid", reader] as const;
  try {
    await expect(executeWrite(...args, task, { dryRun: true })).rejects.toMatchObject({
      code: "POLICY_DENIED",
      details: { project_id: 22 },
    });
    for (const project_id of [12, 0]) {
      const result = await executeWrite(...args, { ...bug, project_id }, { dryRun: true });
      expect(result.payload?.project).toBe(String(project_id));
    }
    project = 11;
    product = 77;
    await expect(executeWrite(...args, bug)).rejects.toMatchObject({
      code: "POLICY_DENIED",
      details: { product_id: 77 },
    });
    await expect(
      executeWrite(...args, {
        action: "file.upload",
        entity_type: "task",
        entity_id: 55,
        files: [{ path }],
      }),
    ).rejects.toMatchObject({ code: "POLICY_DENIED", details: { product_id: 77 } });
    expect(posts).toEqual([]);
  } finally {
    await reader.close();
  }
});

describe("只读查询链路：无客户端 read_scope 阻断、无 XML 污染、单次 probe", () => {
  const config = ConfigSchema.parse({
    base_url: "http://intranet.local/zentao",
    allow_write: false,
    allowed_products: [8],
    allowed_projects: [11],
  });

  it("页内筛选无匹配时提示继续翻页，保留原始总数和下一页的筛选条件", async () => {
    const reader = new Reader(config, "sid-1");
    const list = vi
      .spyOn(reader, "list")
      .mockResolvedValueOnce({
        tasks: [{ id: 9, status: "wait", project: 11 }],
        pager: { recTotal: 2 },
      })
      .mockResolvedValueOnce({
        tasks: [{ id: 8, status: "doing", project: 11 }],
        pager: { recTotal: 2 },
      });
    const opts = {
      refresh: false,
      role: "openedBy",
      limit: "1",
      fields: "id,status",
      status: "doing",
      project: "11",
    };
    try {
      const first = metadata("ztcli my tasks");
      const empty = await query(reader, config, first, "my tasks", [], opts, "json");
      expect(empty.data).toEqual([]);
      expect(first.pagination).toEqual({
        returned: 0,
        total: 2,
        fetched: 1,
        has_more: true,
        complete: false,
      });
      expect(first.warnings.join(" ")).toContain("--page 2 查询下一页");
      expect(first.next_command).toBe(
        'ztcli my tasks --page 2 --limit 1 --role openedBy --status doing --project 11 --fields "id,status" --no-refresh -o json',
      );
      expect(list).toHaveBeenCalledTimes(1);
      const last = metadata("ztcli my tasks");
      const hit = await query(reader, config, last, "my tasks", [], { ...opts, page: "2" }, "json");
      expect(hit.data).toEqual([{ id: 8, status: "doing" }]);
      expect(last.pagination).toEqual({
        returned: 1,
        total: 2,
        fetched: 1,
        has_more: false,
        complete: false,
      });
      expect(last.next_command).toBeNull();
      expect(last.warnings).toEqual([]);
    } finally {
      await reader.close();
    }
  });

  it("同页父任务嵌套的子任务计入总数，按编号倒序返回", async () => {
    const tasks = {
      112: {
        id: "112",
        name: "父任务",
        children: {
          2520: { id: "2520", name: "子任务甲", parent: "112" },
          2521: { id: "2521", name: "子任务乙", parent: "112" },
        },
      },
      200: { id: "200", name: "独立任务" },
    };
    const data = JSON.stringify({ project: { id: "11" }, tasks, pager: { recTotal: "4" } });
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ status: "success", data })));
    const reader = new Reader(config, "sid-1");
    try {
      const meta = metadata("ztcli task list");
      const opts = { project: "11", fields: "id", all: true };
      const result = await query(reader, config, meta, "task list", [], opts, "json");
      expect(result.data).toEqual([{ id: 2521 }, { id: 2520 }, { id: 200 }, { id: 112 }]);
      expect(meta.pagination).toMatchObject({ total: 4, fetched: 4, returned: 4, complete: true });
    } finally {
      await reader.close();
    }
  });

  it("产品需求按标题筛选时包含同页子需求", async () => {
    const reader = new Reader(config, "sid-1");
    vi.spyOn(reader, "browse").mockResolvedValue({
      productID: "8",
      stories: {
        305: { title: "支付", children: { 307: { title: "退款", parent: "305" } } },
      },
      pager: { recTotal: "2" },
    });
    try {
      const meta = metadata("ztcli story list");
      const opts = { product: "8", keyword: "退款", fields: "id,parent_id" };
      const result = await query(reader, config, meta, "story list", [], opts, "json");
      expect(result.data).toEqual([{ id: 307, parent_id: 305 }]);
      expect(meta.pagination).toMatchObject({ fetched: 2, returned: 1, complete: true });
    } finally {
      await reader.close();
    }
  });

  it("空列表也拒绝未知字段", async () => {
    const reader = new Reader(config, "sid-1");
    vi.spyOn(reader, "list").mockResolvedValue({ tasks: [], pager: { recTotal: 0 } });
    try {
      const meta = metadata("ztcli my tasks");
      const opts = { fields: "id,unknown_field" };
      await expect(query(reader, config, meta, "my tasks", [], opts, "json")).rejects.toMatchObject(
        {
          code: "INVALID_ARGUMENT",
        },
      );
    } finally {
      await reader.close();
    }
  });

  it("请求超出末页时，拒绝把服务端回退的末页误作目标页", async () => {
    const reader = new Reader(config, "sid-1");
    vi.spyOn(reader, "browse").mockResolvedValue({
      projectID: "11",
      tasks: [{ id: 1, name: "尾页任务" }],
      pager: JSON.stringify({ recTotal: "161", pageID: "9" }),
    });
    try {
      await expect(
        query(
          reader,
          config,
          metadata("ztcli task list"),
          "task list",
          [],
          { project: "11", page: "500" },
          "json",
        ),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    } finally {
      await reader.close();
    }
  });

  it.each([
    { recTotal: "2" },
    { recTotal: "2", recPerPage: "1" },
    { pageTotal: "2", recPerPage: "1" },
  ])("--all 按服务端页长与页数读完缩小后的页面 %o", async (pager) => {
    const reader = new Reader(config, "sid-1");
    vi.spyOn(reader, "list").mockImplementation(async (_, __, page) => ({
      tasks: [{ id: 3 - page }],
      pager: { ...pager, pageID: page },
    }));
    try {
      const meta = metadata("ztcli my tasks");
      const result = await query(
        reader,
        config,
        meta,
        "my tasks",
        [],
        { all: true, fields: "id" },
        "json",
      );
      expect(result.data).toEqual([{ id: 2 }, { id: 1 }]);
      expect(meta.pagination).toMatchObject({ fetched: 2, has_more: false, complete: true });
    } finally {
      await reader.close();
    }
  });

  it("--all 遇到末页回退时只保留已扫描的页面，并明确结果不完整", async () => {
    const reader = new Reader(config, "sid-1");
    vi.spyOn(reader, "list")
      .mockResolvedValueOnce({ tasks: [{ id: 2 }], pager: { recTotal: 2, pageID: 1 } })
      .mockResolvedValueOnce({ tasks: [{ id: 1 }], pager: { recTotal: 1, pageID: 1 } });
    try {
      const meta = metadata("ztcli my tasks");
      const opts = { all: true, limit: "1", fields: "id" };
      const result = await query(reader, config, meta, "my tasks", [], opts, "json");
      expect(result.data).toEqual([{ id: 2 }]);
      expect(meta.pagination).toMatchObject({ fetched: 1, has_more: false, complete: false });
      expect(meta.warnings.join(" ")).toContain("回退");
    } finally {
      await reader.close();
    }
  });

  it("--all 按筛选前原始条数限制 500 条，调高 --max-items 后可读完后续页", async () => {
    const reader = new Reader(config, "sid-1");
    const rows = Array.from({ length: 503 }, (_, i) => ({
      id: 503 - i,
      name: i >= 499 ? "目标任务" : "其他任务",
      project: 99,
    }));
    const browse = vi.spyOn(reader, "browse").mockImplementation(async (_, __, limit, page) => ({
      projectID: "99",
      tasks: rows.slice((page - 1) * limit, page * limit),
      pager: { recTotal: String(rows.length) },
    }));
    const opts = { project: "99", all: true, keyword: "目标", fields: "id" };
    try {
      for (const [max, ids] of [
        [500, [4]],
        [501, [4, 3]],
        [503, [4, 3, 2, 1]],
      ] as const) {
        browse.mockClear();
        const meta = metadata("ztcli task list");
        const flags = max === 500 ? opts : { ...opts, maxItems: String(max) };
        const result = await query(reader, config, meta, "task list", [], flags, "json");
        expect(result.data).toEqual(ids.map((id) => ({ id })));
        expect(meta.pagination).toEqual({
          total: 503,
          fetched: max,
          returned: ids.length,
          has_more: max < 503,
          complete: max === 503,
        });
        expect(browse).toHaveBeenCalledTimes(max === 500 ? 5 : 6);
      }
    } finally {
      await reader.close();
    }
  });

  it("--all 跨页去重，标题、状态、指派人与创建日同时筛选，日期含首尾", async () => {
    const reader = new Reader(config, "sid-1");
    const base = {
      name: "ABC 登录",
      status: "doing",
      assignedTo: "demo",
      openedDate: "2026-12-10 00:00:00",
    };
    const rows = [
      { ...base, id: 8, openedDate: "2026-12-11 23:59:59" },
      { ...base, id: 7, status: "wait" },
      { ...base, id: 6, assignedTo: "demo2" },
      { ...base, id: 5, name: "无关任务", desc: "abc" },
      { ...base, id: 4, openedDate: "2026-12-09 23:59:59", lastEditedDate: "2026-12-11" },
      { ...base, id: 3, openedDate: "2026-12-12 00:00:00" },
      { ...base, id: 2 },
    ];
    const list = vi
      .spyOn(reader, "list")
      .mockResolvedValueOnce({ tasks: rows.slice(0, 4), pager: { recTotal: 8 } })
      .mockResolvedValueOnce({ tasks: [rows[0], ...rows.slice(4)], pager: { recTotal: 8 } });
    try {
      const meta = metadata("ztcli my tasks");
      const result = await query(
        reader,
        config,
        meta,
        "my tasks",
        [],
        {
          all: true,
          limit: "4",
          role: "openedBy",
          keyword: "abc",
          status: "doing",
          assignedTo: "demo",
          since: "2026-12-10",
          until: "2026-12-11",
          fields: "id",
        },
        "json",
      );
      expect(result.data).toEqual([{ id: 8 }, { id: 2 }]);
      expect(meta.pagination).toMatchObject({
        total: 8,
        fetched: 8,
        returned: 2,
        has_more: false,
        complete: false,
      });
      expect(meta.warnings.join(" ")).toContain("不完整");
      expect(list).toHaveBeenCalledTimes(2);
      expect(meta.next_command).toBeNull();
    } finally {
      await reader.close();
    }
  });

  it.each(["project", "product"])("%s list 跨页按名称与状态筛选，下一页保留参数", async (kind) => {
    const reader = new Reader(config, "sid-1");
    const rows = [
      { id: 3, name: "ABC 旧版", status: "closed" },
      { id: 2, name: "外部", status: "normal" },
      { id: 1, name: "ABC 当前", status: "normal" },
    ];
    vi.spyOn(reader, "directory").mockImplementation(async (_, __, limit = 20, page = 1) => ({
      [`${kind}Stats`]: rows.slice((page - 1) * limit, page * limit),
      pager: { recTotal: rows.length, pageID: page },
    }));
    const action = `${kind} list`;
    const opts = { keyword: "abc", status: "normal", limit: "2" };
    try {
      const first = metadata(`ztcli ${action}`);
      const page = await query(reader, config, first, action, [], opts, "json");
      expect(page.data).toEqual([]);
      expect(first.next_command).toContain("--page 2 --limit 2 --status normal --keyword abc");
      const meta = metadata(`ztcli ${action}`);
      const result = await query(reader, config, meta, action, [], { ...opts, all: true }, "json");
      expect(result.data).toEqual([rows[2]]);
      expect(meta.pagination).toMatchObject({ total: 3, fetched: 3, returned: 1, complete: true });
    } finally {
      await reader.close();
    }
  });

  it("--date-field edited 按最后编辑日筛选，不用创建日补缺或按单号提前停止", async () => {
    const reader = new Reader(config, "sid-1");
    const rows = [
      { id: 3, openedDate: "2026-12-10", lastEditedDate: "2026-12-10" },
      { id: 2, openedDate: "2026-12-11" },
      { id: 1, openedDate: "2026-10-01", lastEditedDate: "2026-12-11 23:59:59" },
    ];
    vi.spyOn(reader, "list").mockImplementation(async (_, limit, page) => ({
      tasks: rows.slice((page - 1) * limit, page * limit),
      pager: { recTotal: 3 },
    }));
    const opts = {
      limit: "2",
      dateField: "edited",
      since: "2026-12-11",
      until: "2026-12-11",
      fields: "id",
    };
    try {
      const first = metadata("ztcli my tasks");
      await query(reader, config, first, "my tasks", [], opts, "json");
      expect(first.next_command).toContain("--date-field edited");
      const meta = metadata("ztcli my tasks");
      const result = await query(
        reader,
        config,
        meta,
        "my tasks",
        [],
        { ...opts, all: true },
        "json",
      );
      expect(result.data).toEqual([{ id: 1 }]);
      expect(meta.pagination?.complete).toBe(true);
      await expect(
        query(reader, config, meta, "my tasks", [], { dateField: "changed" }, "json"),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    } finally {
      await reader.close();
    }
  });

  it("需求只展开一层关联摘要，支持精简或字段投影，不请求关联详情", async () => {
    const reader = new Reader(config, "sid-1");
    const detail = vi.spyOn(reader, "detail").mockResolvedValue({
      story: {
        id: 10,
        title: "同步状态",
        tasks: {
          11: { 20: { id: "20", name: "恢复进度", status: "doing", children: [{ id: 21 }] } },
        },
      },
      bugs: [{ id: 30, title: "暂停失败", status: "active" }],
      cases: [{ id: 40, title: "暂停与恢复", status: "normal" }],
    });
    const meta = metadata("ztcli story view");
    try {
      const brief = await query(
        reader,
        config,
        meta,
        "story view",
        ["10"],
        { brief: true, related: true },
        "json",
      );
      const related = {
        tasks: [{ id: 20, title: "恢复进度", status: "doing" }],
        bugs: [{ id: 30, title: "暂停失败", status: "active" }],
        cases: [{ id: 40, title: "暂停与恢复", status: "normal" }],
        stories: [],
      };
      expect(brief.data).toMatchObject({ id: 10, related });
      expect(brief.data).not.toHaveProperty("history");
      const fields = await query(
        reader,
        config,
        meta,
        "story view",
        ["10"],
        { fields: "related" },
        "json",
      );
      expect(fields.data).toEqual({ related });
      await expect(
        query(reader, config, meta, "story view", ["10"], { fields: "id", related: true }, "json"),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      expect(detail).toHaveBeenCalledTimes(2);
    } finally {
      await reader.close();
    }
  });

  it.each(["task", "bug"])("effort list 读取 %s 的工时并按日志日期筛选", async (kind) => {
    const reader = new Reader(config, "sid-1");
    vi.spyOn(reader, "efforts").mockResolvedValue({
      [kind]: { id: 10 },
      [kind === "task" ? "estimates" : "efforts"]: [
        {
          id: 3,
          account: "demo",
          date: "2026-12-01",
          work: "<p>核对结果</p>",
          consumed: "1.5",
          left: "2",
        },
        { id: 4, account: "demo", date: "2026-12-02", work: "次日" },
      ],
    });
    const meta = metadata("ztcli effort list");
    try {
      const opts = { [kind]: "10", since: "2026-12-01", until: "2026-12-01" };
      const result = await query(reader, config, meta, "effort list", [], opts, "json");
      expect(result.data).toMatchObject([{ id: 3, work: "核对结果", consumed: 1.5, left: 2 }]);
      expect(meta.source_url).toContain(`/${kind}-view-10.json`);
      expect(meta.pagination).toMatchObject({ total: 2, returned: 1, complete: true });
    } finally {
      await reader.close();
    }
  });

  it("工时保留纯文本和每行自己的图片清单", async () => {
    const reader = new Reader(config, "sid-1");
    vi.spyOn(reader, "myEfforts").mockResolvedValue({
      efforts: [
        { id: 2, work: "List<User> 与 ticket_id" },
        { id: 1, work: "<p>复核 {22.png}</p>" },
        { id: 3, work: "List<User> {23.png} x < 8" },
      ],
    });
    try {
      const meta = metadata("ztcli effort list");
      const opts = { fields: "work,images" };
      const result = await query(reader, config, meta, "effort list", [], opts, "json");
      expect(result.data).toMatchObject([
        { work: "List<User> 与 ticket_id", images: [] },
        { work: expect.stringContaining("img-1"), images: [{ anchor_id: "img-1" }] },
        {
          work: expect.stringMatching(/^List<User> .*img-2.* x < 8$/),
          images: [{ anchor_id: "img-2" }],
        },
      ]);
    } finally {
      await reader.close();
    }
  });

  it("工时探测校验集合内容，区分空集合、接口缺失、无法确认和跨站跳转", async () => {
    // resetModules 后让 Reader 和懒加载的工时解析器共用同一个 CliError。
    const { Reader } = await import("@ztcli/protocol-read");
    const reader = new Reader(config, "sid-1");
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    try {
      for (const [response, expected] of [
        [Response.json({ status: "success", data: { efforts: [] } }), true],
        [Response.json({ status: "success", data: { tasks: [] } }), null],
        [Response.json({ status: "success", data: { efforts: [{ id: "bad" }] } }), null],
        [new Response(""), false],
        [new Response("", { status: 403 }), null],
      ] as const) {
        request.mockResolvedValueOnce(response);
        expect(await reader.probeCapabilities()).toEqual({ effort_module: expected });
      }
      request.mockRejectedValueOnce(new Error("网络中断"));
      expect(await reader.probeCapabilities()).toEqual({ effort_module: null });
      request.mockResolvedValueOnce(Response.redirect("https://elsewhere.invalid/"));
      await expect(reader.probeCapabilities()).rejects.toMatchObject({
        code: "SECURITY_CROSS_ORIGIN_REDIRECT",
      });
    } finally {
      await reader.close();
    }
  });

  it("个人工时保留关联单号，服务端缺少工时能力时不会误报空列表", async () => {
    const data = JSON.stringify({
      type: "all",
      efforts: [
        {
          id: 11,
          objectType: "task",
          objectID: "12",
          objectTitle: "恢复进度",
          date: "2026-12-01",
          work: "代码复核",
          consumed: "0.5",
        },
      ],
      pager: { recTotal: "2", pageID: "2" },
    });
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              status: "success",
              data: {
                type: "all",
                efforts: [{ id: 10, date: "2026-12-02" }],
                pager: { recTotal: "2", pageID: "1" },
              },
            }),
          ),
        )
        .mockResolvedValueOnce(new Response(JSON.stringify({ status: "success", data })))
        .mockResolvedValueOnce(new Response(""))
        .mockResolvedValueOnce(Response.json({ status: "success", data: { bug: { id: 1 } } }))
        .mockResolvedValueOnce(new Response("")),
    );
    const reader = new Reader(config, "sid-1");
    const meta = metadata("ztcli effort list");
    try {
      const opts = { all: true, limit: "1", since: "2026-12-01", until: "2026-12-01" };
      const result = await query(
        reader,
        config,
        meta,
        "effort list",
        [],
        { ...opts, fields: "object_type,object_id,object_title,consumed" },
        "json",
      );
      expect(result.data).toEqual([
        { object_type: "task", object_id: 12, object_title: "恢复进度", consumed: 0.5 },
      ]);
      expect(meta.source_url).toContain("/my-effort-all-date_desc-0-1-1.json");
      expect(meta.pagination).toMatchObject({ fetched: 2, returned: 1, complete: true });
      for (const opts of [{}, { bug: "1" }]) {
        await expect(
          query(reader, config, meta, "effort list", [], opts, "json"),
        ).rejects.toMatchObject({ code: "CAPABILITY_UNSUPPORTED" });
      }
    } finally {
      await reader.close();
    }
  });

  it("按产品列出用例和版本，详情保留测试步骤、预期与发布关联单据", async () => {
    const testCase = { id: 30, title: "登录验证", status: "normal", product: 8 };
    const build = { id: 50, name: "1.0", product: 8, project: 11 };
    const pages: Record<string, unknown> = {
      "/zentao/testcase-browse-8-0-all-0-id_desc-0-20-1.json": {
        productID: "8",
        cases: { 30: testCase },
        pager: { recTotal: 1 },
      },
      "/zentao/testcase-view-30.json": {
        case: {
          ...testCase,
          precondition: "<p>已注册</p>",
          steps: {
            31: {
              id: "31",
              desc: "提交 List<User> 字段 user_id",
              expect: "<p>看到首页 {33.png}</p>",
            },
          },
        },
      },
      "/zentao/product-build-8-0.json": { product: { id: 8 }, builds: { 50: build } },
    };
    vi.stubGlobal("fetch", async (input: string | URL) => {
      if (new URL(input).pathname === "/zentao/build-view-50.html") {
        return new Response(
          `<div id="mainContent"><div class="main-col">
          <a data-toggle="dropdown" class="btn"><span class="label label-id">50</span> 1.0 <span class="caret"></span></a>
          <form id="linkedStoriesForm"><table id="storyList"><tr><td><a href="/zentao/story-view-41.html?onlybody=yes" class="iframe" data-width="1000">新增登录</a></td></tr></table><ul class="pager" data-rec-total="2"></ul></form>
          <form id="linkedBugsForm"><table id="bugList"><tr><td><a href="/zentao/bug-view-42.html?onlybody=yes" class="iframe" data-width="1000">登录失败</a></td></tr></table></form>
        </div></div>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      const data = JSON.stringify(pages[new URL(input).pathname]);
      return new Response(JSON.stringify({ status: "success", data }));
    });
    const reader = new Reader(config, "sid-1");
    try {
      const cases = await query(
        reader,
        config,
        metadata("ztcli case list"),
        "case list",
        [],
        { product: "8", fields: "id,title" },
        "json",
      );
      expect(cases.data).toEqual([{ id: 30, title: "登录验证" }]);
      const steps = await query(
        reader,
        config,
        metadata("ztcli case view"),
        "case view",
        ["30"],
        {},
        "md",
      );
      expect(steps.data).toMatchObject({
        precondition: "已注册",
        steps: [
          { description: "提交 List<User> 字段 user_id", expect: expect.stringContaining("img-1") },
        ],
        images: [{ anchor_id: "img-1", source_field: "case.steps.expect" }],
      });
      expect(steps.text).toContain("看到首页");
      expect(steps.text).toContain("## 图片清单");
      const meta = metadata("ztcli build list");
      const builds = await query(reader, config, meta, "build list", [], { product: "8" }, "json");
      expect(builds.data).toEqual([{ id: 50, name: "1.0", product_id: 8 }]);
      expect(meta.container).toEqual({ product_id: 8, source: "cli" });
      const buildMeta = metadata("ztcli build view");
      const version = await query(reader, config, buildMeta, "build view", ["50"], {}, "md");
      expect(version.data).toMatchObject({
        name: "1.0",
        stories: [{ id: 41 }],
        bugs: [{ id: 42 }],
      });
      expect(version.text).toContain("登录失败");
      expect(buildMeta.warnings.join(" ")).toContain("部分关联");
      await expect(
        query(reader, config, meta, "build list", [], { product: "8", project: "11" }, "json"),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    } finally {
      await reader.close();
    }
  });

  it("按单据批量下载附件，重名不覆盖，后续失败时告知已保存数量", async () => {
    const reader = new Reader(config, "sid-1");
    vi.spyOn(reader, "detail").mockResolvedValue({
      bug: { id: 6, files: [{ id: 10 }, { id: 11 }] },
    });
    const open = vi.spyOn(reader, "openFile").mockImplementation(async (path) => {
      const response = new Response(path, {
        headers: { "content-disposition": "attachment; filename=report.log" },
      });
      return { body: response.body, headers: response.headers };
    });
    const meta = metadata("ztcli file download");
    const opts = { all: true, bug: "6", out: workDir };
    try {
      const result = await query(reader, config, meta, "file download", [], opts, "json");
      expect(result.data).toMatchObject([{ id: 10, name: "report.log" }, { id: 11 }]);
      expect(await readFile(join(workDir, "report.log"), "utf8")).toBe("/file-download-10.html");
      expect(await readFile(join(workDir, "report-2.log"), "utf8")).toBe("/file-download-11.html");
      await expect(
        query(reader, config, meta, "file download", ["10"], opts, "json"),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      open
        .mockResolvedValueOnce({ body: new Response("valid").body, headers: new Headers() })
        .mockRejectedValueOnce(new Error("download failed"));
      await expect(query(reader, config, meta, "file download", [], opts, "json")).rejects.toThrow(
        "download failed",
      );
      expect(meta.warnings.join(" ")).toContain("已保存前 1 个附件");
    } finally {
      await reader.close();
    }
  });

  it("占位符不会让根文本和段落中的转义图片标签重新成为图片，也不替换代码内的占位符", async () => {
    const reader = new Reader(config, "sid-1");
    const text = '&lt;img src="/file-read-13.png"&gt; {14.png}';
    vi.spyOn(reader, "detail").mockResolvedValue({
      task: { id: 1, desc: `${text}<p>${text}</p><code>{15.png}</code>` },
    });
    try {
      const meta = metadata("ztcli task view");
      const result = await query(reader, config, meta, "task view", ["1"], {}, "md");
      expect(result.data).toMatchObject({
        images: [{ anchor_id: "img-1" }, { anchor_id: "img-2" }],
      });
      expect(result.text).toContain("/file-read-13.png");
      expect(result.text).toContain("{15.png}");
    } finally {
      await reader.close();
    }
  });

  it("--fields images 保留历史评论中的图片，不输出历史正文", async () => {
    const reader = new Reader(config, "sid-1");
    vi.spyOn(reader, "detail").mockResolvedValue({
      task: { id: 1, name: "测试任务" },
      actions: [{ id: 10, comment: '<img src="/zentao/file-read-42.png" alt="现场截图">' }],
    });
    try {
      const meta = metadata("ztcli task view");
      const result = await query(
        reader,
        config,
        meta,
        "task view",
        ["1"],
        { fields: "images" },
        "json",
      );
      expect(result.data).toEqual({
        images: [
          expect.objectContaining({ source_field: "task.history.comment", alt: "现场截图" }),
        ],
      });
    } finally {
      await reader.close();
    }
  });

  it("my/view/raw-json/probe 返回干净纯 JSON，无 <untrusted_zentao_data> 标签且支持子路径", async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes("/my-task-")) {
        return new Response(
          JSON.stringify({
            status: "success",
            data: JSON.stringify({
              tasks: [
                { id: 1001, name: "任务A（project=11）", status: "wait", project: 11 },
                {
                  id: 1002,
                  name: "任务B（project=99，只读不受写范围限制）",
                  status: "doing",
                  project: 99,
                },
              ],
              pager: { recTotal: 2 },
            }),
          }),
        );
      }
      if (url.includes("/task-view-1002.json")) {
        return new Response(
          JSON.stringify({
            status: "success",
            data: JSON.stringify({
              task: {
                id: 1002,
                name: "任务B标题",
                status: "doing",
                project: 99,
                story: 2001,
                storyVersion: 1,
                desc: "<p>详情含 token=abc123 与 zentaosid=secret999</p>",
                files: [{ id: 501, title: "规格.pdf", extension: "pdf", size: 128 }],
              },
            }),
          }),
        );
      }
      if (url.includes("/story-view-2001.json")) {
        return new Response(
          JSON.stringify({
            status: "success",
            data: JSON.stringify({
              story: {
                id: 2001,
                title: "关联需求",
                status: "active",
                version: 2,
                product: 99,
                spec: "<p>需求说明</p>",
              },
            }),
          }),
        );
      }
      if (url.includes("/task-start-1002.html")) {
        return new Response(
          '<form id="ajaxForm"><input name="consumed" value="1"><input name="customReq" required></form>',
        );
      }
      return new Response("not found", { status: 404 });
    });

    const reader = new Reader(config, "sid-1");
    try {
      // 1. my tasks 放行全部账号可见任务（即使 project=99 不在 allowed_projects）且无 XML 包裹
      const myMeta = metadata("ztcli my tasks");
      const myRes = await query(reader, config, myMeta, "my tasks", [], {}, "json");
      expect(myMeta.source_url).toBe(
        "http://intranet.local/zentao/my-task-assignedTo-id_desc-0-20-1.json",
      );
      expect(myRes.data).toHaveLength(2);
      expect((myRes.data as Array<{ title: string }>)[0]?.title).toBe("任务A（project=11）");
      expect(JSON.stringify(myRes.data)).not.toContain("<untrusted_zentao_data");

      // 2. task view --full -o raw-json：保留正常业务 token，脱敏 zentaosid，核对关联需求版本
      const viewMeta = metadata("ztcli task view");
      const viewRes = await query(
        reader,
        config,
        viewMeta,
        "task view",
        ["1002"],
        { full: true },
        "raw-json",
      );
      expect(viewMeta.source_url).toBe("http://intranet.local/zentao/task-view-1002.json");
      expect(viewMeta.warnings.some((w) => w.includes("STORY_VERSION_DRIFT"))).toBe(true);
      const viewData = viewRes.data as { title: string; description: string; raw?: unknown };
      expect(viewData.title).toBe("任务B标题");
      expect(viewData.description).toContain("token=abc123");
      expect(viewData.description).not.toContain("secret999");
      expect(viewData.raw).toBeTruthy();
      expect(JSON.stringify(viewData)).not.toContain("<untrusted_zentao_data");

      // 3. probe 仅请求表单自身（不做多余的 detail 预读），自定义必填字段仅输出 warning
      requestedUrls.length = 0;
      const probeMeta = metadata("ztcli probe");
      const probeRes = await query(
        reader,
        config,
        probeMeta,
        "probe",
        ["task", "start", "1002"],
        {},
        "json",
      );
      expect(requestedUrls).toEqual([
        "http://intranet.local/zentao/task-start-1002.html?onlybody=yes",
      ]);
      expect(probeMeta.warnings.some((w) => w.includes("customReq"))).toBe(true);
      expect(JSON.stringify(probeRes.data)).not.toContain("<untrusted_zentao_data");
    } finally {
      await reader.close();
    }
  });

  it("--fields 报错包含非法字段列表、完整允许字段与别名建议", async () => {
    const reader = new Reader(config, "sid-1");
    try {
      await expect(
        query(
          reader,
          config,
          metadata("ztcli my tasks"),
          "my tasks",
          [],
          { fields: "id,pri,assignedTo,assignedTo" },
          "json",
        ),
      ).rejects.toMatchObject({
        code: "INVALID_ARGUMENT",
        message: expect.stringContaining("assignedTo -> assigned_to"),
        details: {
          invalid_fields: ["pri", "assignedTo"],
          allowed_fields: expect.arrayContaining(["id", "title", "priority", "assigned_to"]),
        },
      });

      await expect(
        query(
          reader,
          config,
          metadata("ztcli task view"),
          "task view",
          ["1001"],
          { fields: "id,desc,name" },
          "json",
        ),
      ).rejects.toMatchObject({
        code: "INVALID_ARGUMENT",
        message: expect.stringContaining("desc -> description"),
        details: {
          invalid_fields: ["desc", "name"],
          allowed_fields: expect.arrayContaining(["id", "title", "description", "children"]),
        },
      });
    } finally {
      await reader.close();
    }
  });
});

describe("仓库只读配置展示与多客户端 Skill 扫描导出", () => {
  it("showConfig 展示有效 .ztcli.json 覆盖项，损坏时仅记录告警不阻断", async () => {
    const fakeHome = join(workDir, "home-repo-cfg");
    const repoDir = join(workDir, "repo-cfg-show");
    await mkdir(fakeHome, { recursive: true });
    await mkdir(repoDir, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repoDir, windowsHide: true });

    vi.resetModules();
    vi.doMock("node:os", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:os")>();
      return { ...actual, homedir: () => fakeHome };
    });

    const { showConfig, setConfigValue } = await import("../../apps/ztcli/src/config-cmd.js");
    const prevCwd = process.cwd();
    process.chdir(repoDir);
    try {
      await setConfigValue("base_url", "http://intranet.local/zentao");
      await writeFile(
        join(repoDir, ".ztcli.json"),
        JSON.stringify({ default_project: 11, default_product: 8 }),
      );
      const valid = await showConfig();
      expect(valid.warnings).toEqual([]);
      expect(valid.repo_config).toMatchObject({ default_project: 11, default_product: 8 });
      expect(valid.text).toContain("default_project=11");
      expect(valid.text).toContain("default_product=8");

      await writeFile(join(repoDir, ".ztcli.json"), "{broken");
      const broken = await showConfig();
      expect(broken.initialized).toBe(true);
      expect(broken.repo_config).toBeNull();
      expect(broken.warnings).toHaveLength(1);
      expect(broken.warnings[0]).toContain(".ztcli.json");
    } finally {
      process.chdir(prevCwd);
    }
  });

  it("配套 Skill 支持最低版本及同主版本内更高的 CLI", async () => {
    const { evaluateInstalledSkill, skillManifest } = await import("../../apps/ztcli/src/skill.js");
    const manifest = await skillManifest();
    expect(evaluateInstalledSkill(manifest, "1.0.1").compatible).toBe(false);
    expect(evaluateInstalledSkill(manifest, "1.0.2").compatible).toBe(true);
    expect(evaluateInstalledSkill(manifest, "1.1.0").compatible).toBe(true);
    expect(evaluateInstalledSkill(manifest, "2.0.0").compatible).toBe(false);
  });

  it("扫描用户级与工作区多客户端 Skill 并去重", async () => {
    const fakeHome = join(workDir, "home-skill");
    const repoDir = join(workDir, "repo-skill");
    await mkdir(fakeHome, { recursive: true });
    await mkdir(repoDir, { recursive: true });

    vi.resetModules();
    vi.doMock("node:os", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:os")>();
      return { ...actual, homedir: () => fakeHome };
    });

    const { exportSkill, scanInstalledSkills } = await import("../../apps/ztcli/src/local.js");
    await expect(exportSkill({ target: "gemini" })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
    await exportSkill({ target: "agents" });

    // 在工作区下同步导出 .claude / .cursor / .codex，验证多目录扫描与去重
    const wsClaude = join(repoDir, ".claude", "skills", "zentao-legacy-cli");
    const wsCursor = join(repoDir, ".cursor", "skills", "zentao-legacy-cli");
    const wsCodex = join(repoDir, ".codex", "skills", "zentao-legacy-cli");
    await exportSkill({ to: wsClaude });
    await exportSkill({ to: wsCursor });
    await exportSkill({ to: wsCodex });

    const scanned = await scanInstalledSkills(repoDir);
    const targets = scanned.map((item) => item.target);
    expect(targets).toEqual(
      expect.arrayContaining(["agents", "workspace_claude", "workspace_cursor", "workspace_codex"]),
    );
    expect(scanned.every((item) => item.compatible)).toBe(true);

    // 当 cwd === fakeHome 时，用户级与工作区级指向同一路径应被去重
    await exportSkill({ target: "claude" });
    const deduped = await scanInstalledSkills(fakeHome);
    const claudePaths = deduped.filter((item) =>
      item.path
        .toLowerCase()
        .endsWith(join(".claude", "skills", "zentao-legacy-cli").toLowerCase()),
    );
    expect(claudePaths).toHaveLength(1);
    expect(claudePaths[0]?.target).toBe("claude");
  });
});
