import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CliError, storyVersionDrift } from "@ztcli/domain";
import { afterRequest, beforeRequest, type Policy } from "@ztcli/security";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureGitIgnoredIfInsideRepo } from "../../packages/protocol-read/src/cache.js";
import {
  createSafeDispatcher,
  formPath,
  listPath,
  login,
  Reader,
} from "../../packages/protocol-read/src/client.js";
import { parseDetail, parseList } from "../../packages/protocol-read/src/entities.js";
import { assertKnownFields, parseForm } from "../../packages/protocol-read/src/probe.js";
import {
  normalizeResponse,
  phpBool,
  phpFloat,
  phpInt,
  phpIntOptional,
  phpMapOrEmptyArray,
  phpNullableDate,
  phpString,
} from "../../packages/protocol-read/src/wire.js";

// 单元测试隔离运行时限流状态文件，避免触碰宿主机真实用户配置目录。
vi.mock("@ztcli/security", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@ztcli/security")>();
  return {
    ...actual,
    beforeRequest: vi.fn(async () => {}),
    afterRequest: vi.fn(async () => {}),
  };
});

const taskText = readFileSync(
  new URL("../fixtures/legacy413/wire-task.json", import.meta.url),
  "utf8",
);
const probeText = readFileSync(
  new URL("../fixtures/legacy413/probe-form.html", import.meta.url),
  "utf8",
);

const testPolicy: Policy = {
  schema_version: 1,
  allowed_host: "https://zentao.example.invalid",
  allow_private_host: false,
  read_scope: { blocked_products: [], blocked_projects: [] },
  write_scope: {
    enabled: false,
    allowed_products: [],
    allowed_projects: [],
    only_assigned_to_me: true,
    allowed_write_actions: [],
  },
  rate_limit: {
    min_interval_ms: 1000,
    max_writes_per_10min: 10,
    max_writes_per_day: 50,
    max_consecutive_auth_failures: 2,
  },
  session_refresh: {
    enabled: true,
    min_interval_seconds: 60,
  },
  dlp: {
    enabled: true,
    max_text_bytes: 4096,
    max_code_block_bytes: 1536,
    entropy_threshold: 4.5,
    custom_blocked_patterns: [],
  },
  plan_ttl_seconds: 300,
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.mocked(beforeRequest).mockReset();
  vi.mocked(beforeRequest).mockResolvedValue(undefined);
  vi.mocked(afterRequest).mockReset();
  vi.mocked(afterRequest).mockResolvedValue(undefined);
});

describe("旧协议边界", () => {
  it("PHP 数字、布尔、空白串、零日期及非空数组字典", () => {
    expect([true, 1, "1", "yes", "true", " TRUE "].map((v) => phpBool().parse(v))).toEqual([
      true,
      true,
      true,
      true,
      true,
      true,
    ]);
    expect([false, 0, "0", "no", "", "   ", null].map((v) => phpBool().parse(v))).toEqual([
      false,
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
    expect(phpBool(true).parse("   ")).toBe(true);
    expect(phpInt().parse(" 12 ")).toBe(12);
    expect(phpInt().safeParse(" ").success).toBe(false);
    expect(phpIntOptional().parse(false)).toBeNull();
    expect(phpIntOptional().parse("   ")).toBeNull();
    expect(phpIntOptional(3).parse("  ")).toBe(3);
    expect(phpFloat().parse("1.25")).toBe(1.25);
    expect(phpFloat(2.5).parse("   ")).toBe(2.5);
    expect(phpFloat().safeParse("1.2h").success).toBe(false);
    expect(phpString().parse(null)).toBe("");
    expect(phpNullableDate().parse("0000-00-00 00:00:00")).toBeNull();
    expect(phpMapOrEmptyArray(phpString()).parse([])).toEqual({});
    expect(phpMapOrEmptyArray(phpString()).parse(["/", "/模块甲"])).toEqual({
      "0": "/",
      "1": "/模块甲",
    });
  });

  it("校验原始 UTF-8 字符串，篡改和错误内层 JSON 不能放行", () => {
    const data = ' { "示例" : 1 } ';
    const md5 = createHash("md5").update(data).digest("hex");
    const envelope = { status: "success", data, md5 };
    expect(normalizeResponse(JSON.stringify(envelope))).toEqual({ 示例: 1 });
    expect(() => normalizeResponse(JSON.stringify({ ...envelope, data: data.trim() }))).toThrow(
      "PROTOCOL_INTEGRITY_ERROR",
    );
    expect(() => normalizeResponse(JSON.stringify({ status: "success", data: "INVALID" }))).toThrow(
      expect.objectContaining({ code: "PROTOCOL_PARSE_ERROR" }),
    );
    expect(normalizeResponse(JSON.stringify({ status: "success", data: { bugs: [] } }))).toEqual({
      bugs: [],
    });
  });

  it("鉴权失败优先于解析 HTML，放行合法表单页脚本并正确解包转义引号报错", () => {
    for (const html of [
      '<form id="login"></form>',
      '<script>self.location="/user-login.html"</script>',
      '<script>parent.location="/"</script>',
    ]) {
      expect(() => normalizeResponse(html, "html")).toThrow(
        expect.objectContaining({
          code: "SESSION_EXPIRED",
          details: expect.objectContaining({ login_redirect: true }),
        }),
      );
    }
    // 合法表单页内包含普通位置检测脚本时不得误判为会话过期。
    const validFormHtml =
      '<form id="ajaxForm"><input name="work" value="ok"></form>' +
      "<script>if (self.location !== top.location) { parent.location.hash = ''; }</script>";
    expect(normalizeResponse(validFormHtml, "html")).toBe(validFormHtml);
    expect(() =>
      normalizeResponse(JSON.stringify({ result: "fail", message: { work: ["必填"] } })),
    ).toThrow(
      expect.objectContaining({
        code: "VALIDATION_ERROR",
        details: expect.objectContaining({ fields: ["work"] }),
      }),
    );
    expect(() => normalizeResponse("<script>alert('状态冲突')</script>")).toThrow("STATE_CONFLICT");
    expect(() =>
      normalizeResponse(String.raw`<script>alert('字段\'备注\'不能为空')</script>`),
    ).toThrow(
      expect.objectContaining({
        code: "VALIDATION_ERROR",
        details: expect.objectContaining({
          server_excerpt: expect.stringContaining("字段'备注'不能为空"),
        }),
      }),
    );
    expect(() => normalizeResponse("<script>location.reload()</script>")).toThrow(
      expect.objectContaining({ code: "PROTOCOL_PARSE_ERROR" }),
    );
  });

  it("注销接口同源 302 或登录脚本均视为服务端已吊销，跨源重定向仍阻断", async () => {
    const reader = new Reader(testPolicy, "synthetic-sid");

    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () => new Response(null, { status: 302, headers: { location: "/user-login.html" } }),
      ),
    );
    await expect(reader.logout()).resolves.toBe(true);

    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response('<script>self.location="/user-login.html"</script>', {
            status: 200,
            headers: { "content-type": "text/html" },
          }),
      ),
    );
    await expect(reader.logout()).resolves.toBe(true);

    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(null, {
            status: 302,
            headers: { location: "https://other.example.invalid/user-login.html" },
          }),
      ),
    );
    await expect(reader.logout()).rejects.toMatchObject({
      code: "SECURITY_CROSS_ORIGIN_REDIRECT",
    });
    await reader.close();
  });

  it("识别 /user-deny 与 ?m=user&f=deny 重定向/脚本并立即返回 FORBIDDEN（退出码 4）", async () => {
    const onSessionExpired = vi.fn(async () => ({ sid: "never", refreshed: true }));
    for (const location of [
      "/user-deny-action-comment.json",
      "/index.php?m=user&f=deny&module=task&method=finish",
    ]) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(null, { status: 302, headers: { location } })),
      );
      const reader = new Reader(testPolicy, "valid-sid", { onSessionExpired });
      await expect(reader.detail("task", 1001)).rejects.toMatchObject({
        code: "FORBIDDEN",
        exitCode: 4,
      });
      await reader.close();
    }
    expect(onSessionExpired).not.toHaveBeenCalled();

    for (const body of [
      '<script>self.location="/user-deny-task-view.html"</script>',
      '<script>window.location="/index.php?m=user&f=deny&module=bug&method=view"</script>',
      JSON.stringify({ status: "fail", locate: "/user-deny-task-finish.json" }),
    ]) {
      expect(() => normalizeResponse(body, body.startsWith("<") ? "html" : "json")).toThrow(
        expect.objectContaining({ code: "FORBIDDEN", exitCode: 4 }),
      );
    }
  });

  it("Reader 实例级复用同一个 dispatcher 连接池并支持 close() 释放，代理模式下使用 EnvHttpProxyAgent", async () => {
    const prevProxy = process.env.HTTPS_PROXY;
    try {
      process.env.HTTPS_PROXY = "http://127.0.0.1:18080";
      const seenDispatchers: unknown[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, opts?: RequestInit & { dispatcher?: unknown }) => {
          seenDispatchers.push(opts?.dispatcher);
          return new Response(JSON.stringify({ status: "success", data: { task: { id: 1001 } } }), {
            status: 200,
          });
        }),
      );
      const reader = new Reader(testPolicy, "valid-sid");
      await reader.detail("task", 1001);
      await reader.detail("task", 1001);
      await reader.check();
      expect(seenDispatchers).toHaveLength(3);
      expect(seenDispatchers[0]).toBeDefined();
      expect(seenDispatchers[0]).toBe(seenDispatchers[1]);
      expect(seenDispatchers[1]).toBe(seenDispatchers[2]);
      expect(seenDispatchers[0]?.constructor?.name).toBe("EnvHttpProxyAgent");
      await reader.close();

      delete process.env.HTTPS_PROXY;
      const directDispatcher = await createSafeDispatcher(testPolicy);
      expect(directDispatcher).toBeDefined();
      expect(directDispatcher?.constructor?.name).toBe("Agent");
      await directDispatcher?.destroy();
    } finally {
      if (prevProxy === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = prevProxy;
    }
  });
});

describe("脱敏实体合成夹具", () => {
  it("移除全局字典，保留工时、变更、关联版本与富文本", () => {
    const task = parseDetail("task", normalizeResponse(taskText), 1001);
    expect(task).toMatchObject({
      id: 1001,
      deadline: null,
      consumed: 0.5,
      story_id: 1002,
      story_version: 2,
      deleted: false,
      assigned_to: { account: "u1", realname: "用户甲" },
      opened_by: { account: "u2", realname: "用户乙" },
      project: { id: 11, name: "测试项目" },
      product: { id: 8, name: "测试产品" },
      module: { id: 2, name: "测试模块" },
      files: [{ id: 5, size: 234 }],
      efforts: [{ id: 4, work: "占位记录" }],
      description: "<p>说明</p>",
    });
    expect(JSON.stringify(task)).not.toContain("未引用名称");
    expect(task.history[0]).toMatchObject({
      id: 18,
      comment: "<p>备注占位</p>",
      changes: [{ field: "status", old: "wait", new: "doing" }],
    });
    const story = parseDetail("story", {
      story: {
        id: "1002",
        version: "3",
        title: "示例需求",
        spec: "<table></table>",
        verify: "验收条件",
      },
    });
    expect(story.spec).toBe("<table></table>");
    expect(storyVersionDrift(task, story)).toBe(true);
    expect(storyVersionDrift(task, { ...story, version: 2 })).toBe(false);
    expect(storyVersionDrift(task, { ...story, version: null })).toBe(false);
    expect(() => parseDetail("story", { story: { id: "1002" } }, 1001)).toThrow(
      expect.objectContaining({ code: "PROTOCOL_INTEGRITY_ERROR" }),
    );
  });

  it("兼容 PHP 非空数组字典、空值字典项、历史 diff 及顶层空数组不覆盖实体集合", () => {
    const detail = parseDetail(
      "task",
      {
        task: {
          id: "2001",
          name: "顺序字典任务",
          module: 1,
          project: 1,
          product: 1,
          assignedTo: "u1",
          files: [{ id: 9, title: "需求附件", extension: "pdf", size: "120" }],
          efforts: [{ id: 7, account: "u1", consumed: "1.5", left: "2", work: "联调" }],
          actions: [
            {
              id: 30,
              actor: "u1",
              action: "changed",
              date: "2026-01-03",
              history: [{ field: "spec", old: "", new: "", diff: "+新增规则" }],
            },
          ],
        },
        users: { u1: "开发甲", u2: null, u3: false, u4: 123 },
        modules: ["/", "/基础模块"],
        projects: [null, "示例项目"],
        products: [false, { name: "示例产品", realname: "" }],
        files: [],
        efforts: [],
        actions: [],
      },
      2001,
    );
    expect(detail.module).toEqual({ id: 1, name: "/基础模块" });
    expect(detail.project).toEqual({ id: 1, name: "示例项目" });
    expect(detail.product).toEqual({ id: 1, name: "示例产品" });
    expect(detail.files).toEqual([{ id: 9, title: "需求附件", extension: "pdf", size: 120 }]);
    expect(detail.efforts).toHaveLength(1);
    expect(detail.history[0]?.changes[0]).toMatchObject({
      field: "spec",
      diff: "+新增规则",
    });
  });

  it("兼容数组、稀疏 ID 字典及空列表，拒收无效对象", () => {
    expect(parseList("bug", { bugs: [], users: [], pager: { recTotal: "0" } })).toEqual({
      items: [],
      total: 0,
    });
    expect(
      parseList("task", { tasks: { "1001": { name: "示例" } }, pager: '{"recTotal":"4"}' }),
    ).toMatchObject({ items: [{ id: 1001, title: "示例" }], total: 4 });
    expect(
      parseDetail("bug", {
        bug: { id: 1003, severity: "1", steps: "步骤" },
        actions: [],
        files: [],
      }),
    ).toMatchObject({ id: 1003, severity: 1, steps: "步骤", files: [], history: [] });
    expect(() => parseList("bug", {})).toThrow(
      expect.objectContaining({ code: "PROTOCOL_PARSE_ERROR" }),
    );
    expect(() => parseDetail("task", { task: { id: "-1" } })).toThrow(
      expect.objectContaining({ code: "PROTOCOL_PARSE_ERROR" }),
    );
  });
});

it("识别主表单、默认值、合法枚举、企业版工时字段与双列表格必填归属", () => {
  expect(parseForm("<form></form>")).toBeNull();
  const form = parseForm(probeText);
  if (!form) throw new Error("缺少表单");
  expect(form.unknown_required).toEqual(["customField"]);
  expect(form.fields.find((field) => field.name === "resolution")).toMatchObject({
    required: true,
    default_value: "fixed",
    options: [{ value: "fixed" }, { value: "duplicate" }],
  });
  expect(form.fields.find((field) => field.name === "version")?.default_value).toBe("2");
  expect(JSON.stringify(form)).not.toContain("placeholder-");
  expect(() => assertKnownFields(form)).toThrow("UNKNOWN_REQUIRED_CUSTOM_FIELD");

  // 验证企业版工时数组字段与双列 tr 精准必填归属，避免同排非必填字段连坐误报。
  const multiCol = parseForm(`
    <form id="ajaxForm">
      <table>
        <tr>
          <th class="required">日期</th>
          <td><input name="dates[]" value="2026-01-01"></td>
          <th>备注</th>
          <td><input name="comment" value=""></td>
        </tr>
        <tr>
          <th class="required">编号</th>
          <td><input name="id[]" value="1"></td>
        </tr>
      </table>
    </form>
  `);
  expect(multiCol?.unknown_required).toEqual([]);
  expect(multiCol?.fields.find((f) => f.name === "dates[]")?.required).toBe(true);
  expect(multiCol?.fields.find((f) => f.name === "comment")?.required).toBe(false);
  expect(formPath("effort", "createForObject", 1001)).toBe(
    "/effort-createForObject-task-1001.html",
  );
  expect(formPath("effort", "createForObject", 1001, undefined, "bug")).toBe(
    "/effort-createForObject-bug-1001.html",
  );

  // comment / view 页面优先匹配 action-comment 表单，避免误选更大的搜索或附件表单。
  const viewHtml = `
    <form id="mainForm" action="/task-search.html">
      <input name="q" required>
      <input name="customSearch" required>
      <input name="status">
      <input name="owner">
    </form>
    <form action="/action-comment-task-1001.html">
      <textarea name="comment"></textarea>
    </form>
  `;
  const viewForm = parseForm(viewHtml, { action: "view" });
  expect(viewForm?.unknown_required).toEqual([]);
  expect(viewForm?.fields.map((f) => f.name)).toEqual(["comment"]);
  const commentForm = parseForm(viewHtml, { action: "comment" });
  expect(commentForm?.fields.map((f) => f.name)).toEqual(["comment"]);
});

describe("自动刷新拦截与三态登录归因", () => {
  it("仅对 SESSION_EXPIRED 触发单次自动刷新，更新 Cookie 并重试原请求", async () => {
    const cookies: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, opts?: RequestInit) => {
        const cookie = (opts?.headers as Record<string, string>)?.Cookie ?? "";
        cookies.push(cookie);
        if (cookie === "zentaosid=expired-sid") {
          return new Response('<script>self.location="/user-login.html"</script>', {
            status: 200,
            headers: { "content-type": "text/html" },
          });
        }
        return new Response(JSON.stringify({ status: "success", data: { task: { id: 1001 } } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );

    const onSessionExpired = vi.fn(async () => ({ sid: "fresh-sid", refreshed: true }));
    const reader = new Reader(testPolicy, "expired-sid", { onSessionExpired });
    expect(reader.sessionRefreshed).toBe(false);

    const payload = await reader.detail("task", 1001);
    expect(payload).toEqual({ task: { id: 1001 } });
    expect(onSessionExpired).toHaveBeenCalledTimes(1);
    expect(onSessionExpired).toHaveBeenCalledWith("expired-sid");
    expect(cookies).toEqual(["zentaosid=expired-sid", "zentaosid=fresh-sid"]);
    expect(reader.sessionRefreshed).toBe(true);
  });

  it("并发复用刷新会话不置 sessionRefreshed，重试仍失效或 alreadyRefreshed 时绝不二次刷新", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, opts?: RequestInit) => {
        const cookie = (opts?.headers as Record<string, string>)?.Cookie ?? "";
        if (cookie === "zentaosid=reused-sid") {
          return new Response(JSON.stringify({ status: "success", data: { stories: [] } }), {
            status: 200,
          });
        }
        return new Response(null, { status: 401 });
      }),
    );

    const onReuse = vi.fn(async () => ({ sid: "reused-sid", refreshed: false }));
    const reusedReader = new Reader(testPolicy, "expired-sid", { onSessionExpired: onReuse });
    await expect(reusedReader.list("story", 20, 1)).resolves.toEqual({ stories: [] });
    expect(reusedReader.sessionRefreshed).toBe(false);
    expect(onReuse).toHaveBeenCalledTimes(1);

    // 同一 Reader 实例再次遇到 401 时已达进程级单次上限，直接抛出。
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 401 })),
    );
    await expect(reusedReader.check()).rejects.toMatchObject({ code: "SESSION_EXPIRED" });
    expect(onReuse).toHaveBeenCalledTimes(1);

    // 重试仍返回 401 时不陷入循环。
    const onStillExpired = vi.fn(async () => ({ sid: "bad-sid", refreshed: true }));
    const failReader = new Reader(testPolicy, "expired-sid", {
      onSessionExpired: onStillExpired,
    });
    await expect(failReader.check()).rejects.toMatchObject({ code: "SESSION_EXPIRED" });
    expect(onStillExpired).toHaveBeenCalledTimes(1);

    // 构造时声明 alreadyRefreshed 为真时不再调用刷新回调。
    const onSkipped = vi.fn(async () => ({ sid: "unused", refreshed: true }));
    const preRefreshed = new Reader(testPolicy, "fresh-sid", {
      onSessionExpired: onSkipped,
      alreadyRefreshed: true,
    });
    expect(preRefreshed.sessionRefreshed).toBe(true);
    await expect(preRefreshed.check()).rejects.toMatchObject({ code: "SESSION_EXPIRED" });
    expect(onSkipped).not.toHaveBeenCalled();
  });

  it("probe、file 受自动刷新保护，logout 与 403/404/503/完整性错误绝不触发刷新", async () => {
    let attempts = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        attempts++;
        if (attempts === 1) return new Response(null, { status: 401 });
        if (url.includes("/file-read-10.png")) {
          return new Response(new Uint8Array([1, 2, 3]), {
            status: 200,
            headers: { "content-type": "image/png" },
          });
        }
        return new Response(probeText, { status: 200, headers: { "content-type": "text/html" } });
      }),
    );

    const onProbeRefresh = vi.fn(async () => ({ sid: "fresh-1", refreshed: true }));
    const probeReader = new Reader(testPolicy, "old-1", { onSessionExpired: onProbeRefresh });
    await expect(probeReader.probe("task", "start", 1001)).resolves.toMatchObject({
      unknown_required: ["customField"],
    });
    expect(onProbeRefresh).toHaveBeenCalledTimes(1);

    attempts = 0;
    const onFileRefresh = vi.fn(async () => ({ sid: "fresh-2", refreshed: true }));
    const fileReader = new Reader(testPolicy, "old-2", { onSessionExpired: onFileRefresh });
    await expect(fileReader.file("/file-read-10.png", 1024)).resolves.toMatchObject({
      bytes: Buffer.from([1, 2, 3]),
    });
    expect(onFileRefresh).toHaveBeenCalledTimes(1);

    // logout 绝不触发自动刷新。
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 401 })),
    );
    const onLogoutRefresh = vi.fn(async () => ({ sid: "never", refreshed: true }));
    const logoutReader = new Reader(testPolicy, "old-3", { onSessionExpired: onLogoutRefresh });
    await expect(logoutReader.logout()).rejects.toMatchObject({ code: "SESSION_EXPIRED" });
    expect(onLogoutRefresh).not.toHaveBeenCalled();

    // 403、404、503 与完整性校验失败绝不触发自动刷新。
    for (const [status, expectedCode] of [
      [403, "FORBIDDEN"],
      [404, "NOT_FOUND"],
      [503, "SERVER_ERROR"],
    ] as const) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(null, { status })),
      );
      const onErrorRefresh = vi.fn(async () => ({ sid: "never", refreshed: true }));
      const reader = new Reader(testPolicy, "valid-sid", { onSessionExpired: onErrorRefresh });
      await expect(reader.detail("task", 1001)).rejects.toMatchObject({ code: expectedCode });
      expect(onErrorRefresh).not.toHaveBeenCalled();
    }

    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ status: "success", data: "{}", md5: "0000" }), {
            status: 200,
          }),
      ),
    );
    const onIntegrityRefresh = vi.fn(async () => ({ sid: "never", refreshed: true }));
    const integrityReader = new Reader(testPolicy, "valid-sid", {
      onSessionExpired: onIntegrityRefresh,
    });
    await expect(integrityReader.detail("task", 1001)).rejects.toMatchObject({
      code: "PROTOCOL_INTEGRITY_ERROR",
    });
    expect(onIntegrityRefresh).not.toHaveBeenCalled();
  });

  it("login 三态归因：成功重置、认证拒绝累加 auth_failures、网络与 5xx/429/403 不累加", async () => {
    const afterMock = vi.mocked(afterRequest);
    const beforeMock = vi.mocked(beforeRequest);

    // 1. 登录成功 -> afterRequest(false, true)
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ status: "success" }), {
            status: 200,
            headers: { "set-cookie": "zentaosid=login-ok; HttpOnly; Secure" },
          }),
      ),
    );
    await expect(login(testPolicy, "demo", "pw")).resolves.toBe("login-ok");
    expect(afterMock).toHaveBeenLastCalledWith(false, true);

    // 2. 服务端认证拒绝（口令错误 / 401 / 缺少有效 zentaosid）-> afterRequest(false, false)
    for (const makeRes of [
      () =>
        new Response(JSON.stringify({ result: "fail", message: "用户名或密码错误" }), {
          status: 200,
        }),
      () => new Response(null, { status: 401 }),
      () => new Response(JSON.stringify({ status: "success" }), { status: 200 }),
    ]) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => makeRes()),
      );
      await expect(login(testPolicy, "demo", "wrong")).rejects.toMatchObject({
        code: "AUTH_REQUIRED",
      });
      expect(afterMock).toHaveBeenLastCalledWith(false, false);
    }

    // 3. 5xx / 429 / 403 / 网络异常 -> afterRequest(true, undefined)，绝不累加 auth_failures
    for (const [status, expectedCode] of [
      [503, "SERVER_ERROR"],
      [429, "RATE_LIMITED"],
      [403, "FORBIDDEN"],
    ] as const) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(null, { status })),
      );
      await expect(login(testPolicy, "demo", "pw")).rejects.toMatchObject({ code: expectedCode });
      expect(afterMock).toHaveBeenLastCalledWith(true, undefined);
    }

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      }),
    );
    await expect(login(testPolicy, "demo", "pw")).rejects.toMatchObject({ code: "NETWORK_ERROR" });
    expect(afterMock).toHaveBeenLastCalledWith(true, undefined);

    // 4. 熔断开启时直接上抛 CIRCUIT_OPEN，不调用 afterRequest
    afterMock.mockClear();
    beforeMock.mockRejectedValueOnce(new CliError("CIRCUIT_OPEN", "熔断中"));
    await expect(login(testPolicy, "demo", "pw")).rejects.toMatchObject({ code: "CIRCUIT_OPEN" });
    expect(afterMock).not.toHaveBeenCalled();
  });
});

describe("协议诊断、我的需求与关联实体解析", () => {
  it("decode 字段校验失败输出最多 8 条 invalid_fields 且绝不泄漏原始字段值", () => {
    const secret = "SECRET_RAW_VALUE_999";
    let caught: unknown;
    try {
      parseDetail("story", {
        story: {
          id: secret,
          pri: secret,
          severity: secret,
          estimate: secret,
          consumed: secret,
          left: secret,
          story: secret,
          storyVersion: secret,
          version: secret,
          deleted: secret,
        },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CliError);
    const err = caught as CliError;
    expect(err.code).toBe("PROTOCOL_PARSE_ERROR");
    expect(err.exitCode).toBe(1);
    const invalidFields = err.details.invalid_fields as string[];
    expect(Array.isArray(invalidFields)).toBe(true);
    expect(invalidFields.length).toBeGreaterThan(0);
    expect(invalidFields.length).toBeLessThanOrEqual(8);
    expect(invalidFields[0]).toMatch(/^story\.id: /);
    expect(JSON.stringify(err.details)).not.toContain(secret);
    expect(err.message).not.toContain(secret);
  });

  it("支持 my stories 路由与数组/字典集合解析", async () => {
    expect(listPath("story", 20, 1)).toBe("/my-story-assignedTo-id_desc-0-20-1.json");
    const parsed = parseList("story", {
      stories: {
        "3001": {
          title: "需求甲",
          status: "active",
          product: 8,
          assignedTo: "u1",
          version: "2",
        },
      },
      users: { u1: "产品甲" },
      products: { "8": "核心产品" },
      pager: { recTotal: "1" },
    });
    expect(parsed).toMatchObject({
      total: 1,
      items: [
        {
          id: 3001,
          title: "需求甲",
          status: "active",
          product: { id: 8, name: "核心产品" },
          assigned_to: { account: "u1", realname: "产品甲" },
          version: 2,
        },
      ],
    });

    const requestedUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        requestedUrls.push(url);
        return new Response(
          JSON.stringify({ status: "success", data: { stories: [{ id: 3002, title: "需求乙" }] } }),
          { status: 200 },
        );
      }),
    );
    const reader = new Reader(testPolicy, "valid-sid");
    const raw = await reader.list("story", 15, 2);
    expect(requestedUrls).toEqual([
      "https://zentao.example.invalid/my-story-assignedTo-id_desc-0-15-2.json",
    ]);
    expect(parseList("story", raw).items[0]).toMatchObject({ id: 3002, title: "需求乙" });
  });

  it("Task 解析数组和字典格式子任务 children，Bug 解析关联 story_id 与 task_id", () => {
    const taskWithArrayChildren = parseDetail(
      "task",
      {
        task: {
          id: 4001,
          name: "父任务",
          children: [
            {
              id: "4011",
              name: "子任务一",
              status: "doing",
              assignedTo: "u1",
              consumed: "1.5",
              left: "2",
            },
          ],
        },
        users: { u1: "开发甲" },
      },
      4001,
    );
    expect(taskWithArrayChildren.children).toEqual([
      {
        id: 4011,
        name: "子任务一",
        status: "doing",
        assigned_to: { account: "u1", realname: "开发甲" },
        consumed: 1.5,
        left: 2,
      },
    ]);

    const taskWithMapChildren = parseDetail(
      "task",
      {
        task: {
          id: 4002,
          name: "父任务二",
          children: {
            "4021": {
              name: "字典子任务",
              status: "done",
              assignedTo: "u2",
              consumed: 3,
              left: 0,
            },
          },
        },
        users: { u2: "测试乙" },
      },
      4002,
    );
    expect(taskWithMapChildren.children).toEqual([
      {
        id: 4021,
        name: "字典子任务",
        status: "done",
        assigned_to: { account: "u2", realname: "测试乙" },
        consumed: 3,
        left: 0,
      },
    ]);

    const bugFromZenTao = parseDetail(
      "bug",
      {
        bug: { id: 5001, title: "缺陷甲", story: "1002", storyVersion: "2", task: "4001" },
      },
      5001,
    );
    expect(bugFromZenTao).toMatchObject({
      id: 5001,
      story_id: 1002,
      story_version: 2,
      task_id: 4001,
    });

    const bugWithSnakeAndZero = parseDetail(
      "bug",
      {
        bug: { id: 5002, title: "缺陷乙", story: "0", story_id: 1009, task: 0, task_id: "4099" },
      },
      5002,
    );
    expect(bugWithSnakeAndZero).toMatchObject({
      id: 5002,
      story_id: 1009,
      task_id: 4099,
    });
  });

  it("GITIGNORE_MISSING 错误在 details 中返回脱敏后的 target_path", async () => {
    const repo = await mkdtemp(join(tmpdir(), "ztcli-cache-ignore-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: repo });
      const target = join(repo, "unignored-dir");
      await expect(ensureGitIgnoredIfInsideRepo(target, true)).rejects.toMatchObject({
        code: "GITIGNORE_MISSING",
        details: { target_path: resolve(target) },
      });
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
});
