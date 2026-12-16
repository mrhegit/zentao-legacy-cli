import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { inspectWriteResponse } from "@ztcli/protocol-write";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startZenTaoMockServer, type ZenTaoMockServer } from "./helpers/zentao-mock-server.js";

const home = await mkdtemp(join(tmpdir(), "ztcli-write-cli-home-"));
const workDir = await mkdtemp(join(tmpdir(), "ztcli-write-cli-ws-"));
const outsideDir = await mkdtemp(join(tmpdir(), "ztcli-write-cli-out-"));
const configDir = join(home, ".config", "ztcli");
const configPath = join(configDir, "config.json");
const sessionPath = join(configDir, "session.json");
const keyringFile = join(home, "mock-keyring.json");
const keyringPreloadPath = join(home, "keyring-preload.mjs");
const cli = resolve("apps/ztcli/dist/ztcli.mjs");
const validSid = "sid-cli-write-valid";
const SAMPLE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

let mock: ZenTaoMockServer;

async function createKeyringPreload() {
  const mockModulePath = join(home, "local-keyring-mock.mjs");
  const mockModuleUrl = pathToFileURL(mockModulePath).href;
  await writeFile(
    mockModulePath,
    `import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

function filePath() {
  return process.env.ZTCLI_MOCK_KEYRING_FILE;
}
function loadStore() {
  const f = filePath();
  if (!f || !existsSync(f)) return {};
  return JSON.parse(readFileSync(f, "utf8"));
}
function saveStore(data) {
  const f = filePath();
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, JSON.stringify(data, null, 2), "utf8");
}

export class Entry {
  constructor(service, name) {
    this.service = service;
    this.name = name;
  }
  getPassword() {
    const store = loadStore();
    return store[this.service]?.[this.name] ?? null;
  }
  setPassword(value) {
    const store = loadStore();
    store[this.service] = store[this.service] ?? {};
    store[this.service][this.name] = value;
    saveStore(store);
  }
  deletePassword() {
    const store = loadStore();
    if (!store[this.service] || !(this.name in store[this.service])) return false;
    delete store[this.service][this.name];
    saveStore(store);
    return true;
  }
}
`,
    "utf8",
  );
  await writeFile(
    keyringPreloadPath,
    `import { registerHooks } from "node:module";
const stubUrl = ${JSON.stringify(mockModuleUrl)};
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@napi-rs/keyring") {
      return { shortCircuit: true, url: stubUrl };
    }
    return next(specifier, context);
  },
});
`,
    "utf8",
  );
}

async function writeConfig(overrides: Record<string, unknown> = {}) {
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  const cfg = {
    base_url: mock.baseUrl,
    default_account: "demo",
    allow_write: true,
    allowed_products: [],
    allowed_projects: [],
    allow_insecure_tls: false,
    session_store: "file",
    ...overrides,
  };
  await writeFile(configPath, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
}

async function seedFileSession(sid = validSid) {
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  const now = new Date().toISOString();
  await writeFile(
    sessionPath,
    JSON.stringify({
      v: 1,
      origin: mock.baseUrl,
      account: "demo",
      cookie_name: "zentaosid",
      sid,
      issued_at: now,
      last_refreshed_at: null,
    }),
    { mode: 0o600 },
  );
}

async function seedKeyringSession(sid: string, password: string) {
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  const now = new Date().toISOString();
  const origin = mock.baseUrl;
  const entryKey = `${origin}|demo`;
  const store = {
    "ztcli.session.v1": {
      [entryKey]: JSON.stringify({
        v: 1,
        origin,
        account: "demo",
        cookie_name: "zentaosid",
        sid,
        issued_at: now,
        last_refreshed_at: now,
      }),
    },
    "ztcli.credential.v1": {
      [entryKey]: JSON.stringify({
        v: 1,
        origin,
        account: "demo",
        password,
        saved_at: now,
      }),
    },
  };
  await writeFile(keyringFile, JSON.stringify(store, null, 2), { mode: 0o600 });
  await rm(sessionPath, { force: true });
}

interface CliRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  json: Record<string, unknown> | null;
}

function runCli(
  args: string[],
  options: { stdin?: string; cwd?: string; useKeyringMock?: boolean } = {},
): Promise<CliRunResult> {
  const nodeArgs = options.useKeyringMock
    ? ["--import", pathToFileURL(keyringPreloadPath).href]
    : [];
  nodeArgs.push(cli, "--no-keep-alive", ...args);
  const cleanEnv = { ...process.env };
  delete cleanEnv.HTTP_PROXY;
  delete cleanEnv.http_proxy;
  delete cleanEnv.HTTPS_PROXY;
  delete cleanEnv.https_proxy;
  delete cleanEnv.ALL_PROXY;
  delete cleanEnv.all_proxy;
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, nodeArgs, {
      cwd: options.cwd ?? workDir,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...cleanEnv,
        HOME: home,
        USERPROFILE: home,
        ZTCLI_MOCK_KEYRING_FILE: keyringFile,
        NO_COLOR: "1",
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", rejectPromise);
    child.on("close", (status) => {
      let json: Record<string, unknown> | null = null;
      try {
        json = JSON.parse(stdout.trim()) as Record<string, unknown>;
      } catch {
        json = null;
      }
      resolvePromise({ status, stdout, stderr, json });
    });
    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin);
    }
    child.stdin.end();
  });
}

function expectOkData(res: CliRunResult): {
  meta: Record<string, unknown>;
  data: Record<string, unknown>;
} {
  expect(res.status, `stderr=${res.stderr}\nstdout=${res.stdout}`).toBe(0);
  expect(res.json).not.toBeNull();
  expect(res.json?.ok).toBe(true);
  return {
    meta: res.json?.meta as Record<string, unknown>,
    data: res.json?.data as Record<string, unknown>,
  };
}

function expectErr(
  res: CliRunResult,
  expectedExit: number,
  expectedCode: string,
): Record<string, unknown> {
  expect(res.status, `stderr=${res.stderr}\nstdout=${res.stdout}`).toBe(expectedExit);
  expect(res.json).not.toBeNull();
  expect(res.json?.ok).toBe(false);
  const error = res.json?.error as Record<string, unknown>;
  expect(error.code).toBe(expectedCode);
  return error;
}

beforeAll(async () => {
  await createKeyringPreload();
  mock = await startZenTaoMockServer({ profile: "oss125" });
});

afterAll(async () => {
  await mock.stop();
  await rm(home, { recursive: true, force: true });
  await rm(workDir, { recursive: true, force: true });
  await rm(outsideDir, { recursive: true, force: true });
});

beforeEach(async () => {
  mock.reset({ profile: "oss125" });
  await rm(join(configDir, "run"), { recursive: true, force: true });
  await writeConfig();
  await seedFileSession();
});

describe("写入后的旧版禅道响应判定", () => {
  it.each([
    [503, "Unavailable", "server_error"],
    [200, "  ", "empty_response"],
    [200, '{"result":', "invalid_response"],
    [200, '{"status":"success","data":"{}","md5":"invalid"}', "integrity_error"],
    [302, "", "missing_location"],
  ] as const)("HTTP %i 的 %s 无法证明提交结果时要求核查（%s）", (status, body, reason) => {
    expect(() => inspectWriteResponse(new Response(null, { status }), body, mock.baseUrl)).toThrow(
      expect.objectContaining({
        code: "WRITE_RESULT_UNKNOWN",
        exitCode: 8,
        details: expect.objectContaining({
          http_status: status,
          reason,
          retryable: false,
          requires_human: true,
        }),
      }),
    );
  });

  it.each([
    ["task", "Task has the same title as a file existed."],
    ["bug", "Bug has the same title as a file existed."],
    ["story", "Story has the same title as a file existed."],
    ["task", "已有相同标题的任务"],
    ["story", "已有相同標題的需求"],
  ] as const)("12.5.3 的 %s 同名跳转不能当作新建成功（%s）", (kind, message) => {
    const body = JSON.stringify({ result: "success", message, locate: `/${kind}-view-167.json` });
    expect(() => inspectWriteResponse(new Response(), body, mock.baseUrl, kind)).toThrow(
      expect.objectContaining({
        code: "STATE_CONFLICT",
        details: expect.objectContaining({ reason: "existing_record", server_excerpt: message }),
      }),
    );
  });

  it("业务校验失败在单层和双层 JSON 中均保留原分类", () => {
    const failure = JSON.stringify({ result: "fail", message: "标题不能为空" });
    for (const body of [failure, JSON.stringify({ status: "success", data: failure })]) {
      expect(() => inspectWriteResponse(new Response(), body, mock.baseUrl)).toThrow(
        expect.objectContaining({ code: "VALIDATION_ERROR" }),
      );
    }
  });
});

describe("ztcli 统一写命令端到端测试", () => {
  it("正文图片仅显式上传，预检不 POST，同图复用且与主表单共享 uid", async () => {
    const dir = await mkdtemp(join(workDir, "images-"));
    const md = join(dir, "notes.md");
    await writeFile(join(dir, "test pic.png"), SAMPLE_PNG);
    await writeFile(
      md,
      [
        "    ![缩进示例](indented.png)",
        '![步骤"一](test%20pic.png "标题 & 细节") ![二](<test pic.png>)',
        "\\![转义示例](escaped.png)",
        "``代码 ` ![示例](inline.png)``",
        "`![示例](missing.png)`",
        "~~~",
        "![示例](other.png)",
        "~~~",
        "> ```md",
        "> ![引用示例](quoted.png)",
        "> ```",
        "`跨行代码",
        "![示例](multiline.png)`",
        "- 列表",
        "- ~~~md",
        "  ![示例](list.png)",
        "  ~~~",
      ].join("\n"),
    );
    const edit = ["task", "edit", "1001", "--desc-file", md];
    const plain = expectOkData(await runCli([...edit, "--dry-run"])).data;
    expect(plain).not.toHaveProperty("inline_images");
    const preview = expectOkData(await runCli([...edit, "--upload-images", "--dry-run"])).data;
    expect(preview.inline_images).toEqual([
      { name: "test pic.png", mime: "image/png", bytes: SAMPLE_PNG.length },
    ]);
    expect(mock.postLog).toHaveLength(0);
    for (const [field, args] of [
      ["desc", edit],
      ["desc", ["task", "create", "--project", "11", "--title", "图文任务", "--file", md]],
      ["steps", ["bug", "edit", "2001", "--steps-file", md]],
      [
        "steps",
        [
          "bug",
          "create",
          "--product",
          "8",
          "--title",
          "图文缺陷",
          "--opened-build",
          "trunk",
          "--file",
          md,
        ],
      ],
      ["spec", ["story", "create", "--product", "8", "--title", "图文需求", "--file", md]],
      ["spec", ["story", "change", "3001", "--spec-file", md]],
    ] as const) {
      mock.clearLogs();
      const result = expectOkData(await runCli([...args, "--upload-images"])).data;
      expect(result.inline_images).toEqual(preview.inline_images);
      expect(mock.postLog).toHaveLength(2);
      const [upload, submit] = mock.postLog;
      expect(upload.path).toBe(`/file-ajaxUpload-${submit.fields.uid}.html?dir=image`);
      expect(upload.files[0]).toMatchObject({ fieldName: "imgFile", bytes: SAMPLE_PNG });
      const html = String(submit.fields[field]);
      expect(html.match(/<img src="\/file-read-\d+\.png"/g)).toHaveLength(2);
      expect(html).toContain('alt="步骤&quot;一"');
      expect(html).toContain('title="标题 &amp; 细节"');
      expect(html).not.toContain("ztcli-image:");
    }
  }, 20_000);

  it("正文图片校验所有引用后再上传，拒绝越界、伪造文件头和非 Markdown 输入", async () => {
    const dir = await mkdtemp(join(workDir, "images-"));
    const md = join(dir, "notes.md");
    await writeFile(join(dir, "valid.png"), SAMPLE_PNG);
    await writeFile(join(dir, "bad.png"), "不是图片");
    await writeFile(join(outsideDir, "outside.png"), SAMPLE_PNG);
    const deniedPaths = ["../outside.png", "id_rsa"];
    try {
      await symlink(outsideDir, join(dir, "external"), "junction");
      deniedPaths.push("external/outside.png");
    } catch (error) {
      // Windows 受限环境可能不允许创建目录联接，保留其他路径校验。
      if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM")
        throw error;
    }
    const edit = ["task", "edit", "1001", "--upload-images", "--desc-file", md];
    for (const path of deniedPaths) {
      await writeFile(md, `![图片](${path})`);
      expectErr(await runCli(edit), 4, "POLICY_DENIED");
    }
    await writeFile(md, "![正确](valid.png) ![无效](bad.png)");
    expectErr(await runCli(edit), 2, "VALIDATION_ERROR");
    await writeFile(md, "![无效](含空格 图片.png)");
    expectErr(await runCli(edit), 2, "INVALID_ARGUMENT");
    expectErr(await runCli([...edit, "--body-format", "plain"]), 2, "INVALID_ARGUMENT");
    expectErr(
      await runCli(["task", "edit", "1001", "--desc-append", "文字", "--upload-images"]),
      2,
      "INVALID_ARGUMENT",
    );
    expect(mock.postLog).toHaveLength(0);
  }, 15_000);

  it("正文图片上传中断或主表单失败时提示孤儿风险，不重试也不继续提交", async () => {
    const dir = await mkdtemp(join(workDir, "images-"));
    const md = join(dir, "notes.md");
    await writeFile(join(dir, "a.png"), SAMPLE_PNG);
    await writeFile(join(dir, "b.png"), SAMPLE_PNG);
    await writeFile(md, "![甲](a.png) ![乙](b.png)");
    const edit = ["task", "edit", "1001", "--desc-file", md, "--upload-images"];
    const imageRoute = /^\/file-ajaxUpload-/;
    mock.setRouteResponseMode(imageRoute, "ajax_json", { once: true });
    mock.setRouteResponseMode(imageRoute, "disconnect", { once: true });
    const failure = expectErr(await runCli(edit), 8, "WRITE_RESULT_UNKNOWN");
    expect(failure.details).toMatchObject({
      orphan_images_possible: true,
      uploaded_images: ["/file-read-501.png"],
    });
    expect(mock.postLog).toHaveLength(2);
    mock.clearLogs();
    mock.setRouteResponseMode(/task-edit-/, "user_deny");
    const denied = expectErr(await runCli(edit), 4, "FORBIDDEN");
    expect(denied.message).toContain("未绑定");
    expect(mock.postLog).toHaveLength(3);
    mock.clearLogs();
    mock.setRouteResponseMode(imageRoute, "ajax_json", {
      redirectLocation: "https://other.test/file-read-7.png",
    });
    expectErr(await runCli(edit), 4, "SECURITY_CROSS_ORIGIN_REDIRECT");
    expect(mock.postLog).toHaveLength(1);
  }, 12_000);

  it("图文创建跳回旧单时保留编号冲突原因和可能未绑定的图片", async () => {
    const dir = await mkdtemp(join(workDir, "images-"));
    const md = join(dir, "notes.md");
    await writeFile(join(dir, "a.png"), SAMPLE_PNG);
    await writeFile(md, "![步骤](a.png)");
    mock.setRouteResponseMode(/^\/task-create-/, "http_302", {
      redirectLocation: "/task-view-1003.html",
    });
    const result = await runCli([
      "task",
      "create",
      "--project",
      "11",
      "--title",
      "图文创建回查",
      "--file",
      md,
      "--upload-images",
    ]);
    const failure = expectErr(result, 8, "WRITE_RESULT_UNKNOWN");
    expect(failure.details).toMatchObject({
      reason: "conflicting_ids",
      uploaded_images: ["/file-read-501.png"],
      orphan_images_possible: true,
    });
    expect(mock.postLog).toHaveLength(2);
  });

  it("批量编辑拒绝带单号的规格，即使与首个编号相同也不能写入", async () => {
    const path = join(workDir, "edit-task.json");
    await writeFile(path, JSON.stringify({ id: 1001, pri: 1 }));
    expectErr(
      await runCli(["task", "edit", "1001", "1002", "--spec", path]),
      2,
      "INVALID_ARGUMENT",
    );
    const bug = await runCli(["bug", "edit", "2001", "2002", "--spec-stdin"], {
      stdin: JSON.stringify({ id: 2001, pri: 1 }),
    });
    expectErr(bug, 2, "INVALID_ARGUMENT");
    expect(mock.postLog).toHaveLength(0);
    expectOkData(await runCli(["task", "edit", "1001", "--spec", path, "--dry-run"]));
  }, 10_000);

  it("位置参数、选项和规格文件指向不同单据或所属项目、产品时不发请求", async () => {
    const items = [{ title: "拆分任务" }];
    for (const [args, spec] of [
      [["task", "edit", "--id", "1001"], { id: 1002, pri: 1 }],
      [["bug", "edit", "--id", "2001"], { id: 2002, pri: 1 }],
      [["bug", "edit", "2001", "--project", "11"], { project: 22 }],
      [["bug", "edit", "2001"], { project: 0, project_id: 11 }],
      [["story", "change", "3001", "--id", "3001"], { id: 3002, spec: "说明" }],
      [["story", "review", "--id", "3002"], { id: 3001, result: "pass" }],
      [["task", "split", "--id", "55", "--parent", "77"], { items }],
      [["task", "split", "1001"], { parent_id: 1002, items }],
      [["task", "create", "--project", "11"], { project_id: 22, title: "项目不一致" }],
      [["bug", "create", "--product", "8"], { product: 9, title: "产品不一致" }],
      [["story", "create"], { product: 8, product_id: 9, title: "编号不一致", spec: "说明" }],
    ] as const) {
      const result = await runCli([...args, "--spec-stdin"], { stdin: JSON.stringify(spec) });
      expect(expectErr(result, 2, "INVALID_ARGUMENT").message).toContain("编号冲突");
    }
    expect(mock.getLog).toHaveLength(0);
    expect(mock.postLog).toHaveLength(0);
    const clear = await runCli(
      ["bug", "edit", "2001", "--project", "0", "--spec-stdin", "--dry-run"],
      {
        stdin: JSON.stringify({ project: 0, project_id: "0" }),
      },
    );
    expect(expectOkData(clear).data.payload).toMatchObject({ project: "0" });
  }, 15_000);

  it("任务和缺陷编辑允许用空字符串清空日期，省略的日期保留原值", async () => {
    const task = ["task", "edit", "1002", "--dry-run"];
    const end = expectOkData(await runCli([...task, "--deadline", ""])).data;
    expect(end.payload).toMatchObject({
      estStarted: "2026-12-10",
      realStarted: "2026-12-11",
      deadline: "",
    });
    expect(end.field_diffs).toEqual([{ field: "deadline", before: "2026-12-28", after: "" }]);
    const starts = await runCli([...task, "--spec-stdin"], {
      stdin: JSON.stringify({ est_started: "", real_started: "" }),
    });
    expect(expectOkData(starts).data.payload).toMatchObject({
      estStarted: "",
      realStarted: "",
      deadline: "2026-12-28",
    });
    const bug = await runCli(["bug", "edit", "2001", "--deadline", "", "--dry-run"]);
    expect(expectOkData(bug).data.payload).toMatchObject({ deadline: "" });
    expectErr(await runCli([...task, "--est-started", "2026-02-29"]), 2, "INVALID_ARGUMENT");
    expect(mock.postLog).toHaveLength(0);
  }, 10_000);

  it("任务草稿按实际日历检查截止日期，未填写标题的草稿不能创建任务", async () => {
    const draft = ["draft", "task", "--project", "11", "--deadline"];
    expectErr(await runCli([...draft, "2026-02-29"]), 2, "INVALID_ARGUMENT");
    const path = join(workDir, "leap-day.md");
    expectOkData(await runCli([...draft, "2028-02-29", "--out", path]));
    const create = ["task", "create", "--from-draft", path, "--dry-run"];
    expectErr(await runCli(create), 2, "EMPTY_INPUT");
    const preview = expectOkData(await runCli([...create, "--title", "闰年任务"])).data;
    expect(preview.payload).toMatchObject({ deadline: "2028-02-29", name: "闰年任务", desc: "" });
  }, 10_000);

  it("子任务草稿不预填示例任务，填写后可按同一父任务预检", async () => {
    const path = join(workDir, "subtasks.md");
    expectOkData(
      await runCli(["draft", "subtasks", "--project", "11", "--parent", "1001", "--out", path]),
    );
    const split = [
      "task",
      "split",
      "1001",
      "--parent",
      "1001",
      "--id",
      "1001",
      "--from-draft",
      path,
      "--dry-run",
    ];
    expectErr(await runCli(split), 2, "VALIDATION_ERROR");
    const text = await readFile(path, "utf8");
    await writeFile(path, text.replace('title: ""', 'title: "检查导出功能"'));
    const preview = expectOkData(await runCli(split)).data;
    expect(preview.entity_id).toBe(1001);
    expect(preview.payload).toMatchObject({ "module[0]": "2" });
    const rootModule = expectOkData(await runCli([...split, "--module", "0"])).data;
    expect(rootModule.payload).toMatchObject({ "module[0]": "0" });
    expect(preview.batch_summary).toMatchObject([{ title: "检查导出功能", estimate: 0 }]);
    expect(mock.postLog).toHaveLength(0);
  }, 10_000);

  it("新需求草稿中的填写提示不能替代需求描述", async () => {
    const path = join(workDir, "story-create.md");
    expectOkData(
      await runCli(["draft", "story", "--product", "8", "--title", "导出需求", "--out", path]),
    );
    const create = ["story", "create", "--from-draft", path, "--dry-run"];
    expectErr(await runCli(create), 2, "EMPTY_INPUT");
    const text = await readFile(path, "utf8");
    await writeFile(
      path,
      text.replace(
        "[在禅道网页中核对]",
        "导出数据\n\n## 验收标准\n\n支持 CSV\n\n[在禅道网页中核对]",
      ),
    );
    expect(expectOkData(await runCli(create)).data.payload).toMatchObject({
      title: "导出需求",
      spec: expect.stringContaining("导出数据"),
      verify: expect.stringContaining("支持 CSV"),
    });
  }, 10_000);

  it("需求变更草稿仅填写正文时保留原题，未填内容时不生成变更", async () => {
    mock.reset({ profile: "biz413" });
    const path = join(workDir, "story-change.md");
    const draft = ["draft", "story", "--id", "3001"];
    expectOkData(await runCli([...draft, "--out", path]));
    const change = ["story", "change", "--from-draft", path, "--dry-run"];
    expectErr(await runCli(change), 2, "EMPTY_INPUT");
    const text = await readFile(path, "utf8");
    await writeFile(path, text.replace("[在禅道网页中核对]", "新增条款\n\n[在禅道网页中核对]"));
    const before = mock.getState().stories[3001];
    expect(expectOkData(await runCli(change)).data.payload).toMatchObject({
      title: before.title,
      spec: expect.stringContaining("新增条款"),
      verify: before.verify,
    });
    const named = expectOkData(await runCli([...draft, "--title", "新标题"])).data;
    const preview = await runCli(["story", "change", "--spec-stdin", "--dry-run"], {
      stdin: String(named.markdown),
    });
    expect(expectOkData(preview).data.payload).toMatchObject({
      title: "新标题",
      spec: before.spec,
    });
    expect(mock.postLog).toHaveLength(0);
  }, 12_000);

  it("需求评审草稿要求显式结论，空模板不生成意见或误作变更", async () => {
    const path = join(workDir, "story-review.md");
    expectOkData(await runCli(["draft", "story", "--id", "3002", "--review", "--out", path]));
    const review = ["story", "review", "--from-draft", path];
    expectErr(await runCli(review), 2, "INVALID_ARGUMENT");
    expectErr(await runCli(["story", "change", "--from-draft", path]), 2, "INVALID_ARGUMENT");
    expectErr(await runCli([...review, "--result", "clarify"]), 2, "EMPTY_INPUT");
    const preview = expectOkData(await runCli([...review, "--result", "pass", "--dry-run"])).data;
    expect(preview.payload).toMatchObject({ result: "pass", comment: "" });
    expect(mock.postLog).toHaveLength(0);
  }, 12_000);

  it.each(["create", "change"])(
    "story %s 规格仅接受布尔值作为免评审标记",
    async (action) => {
      const command = ["story", action, "--spec-stdin", "--dry-run"];
      const target = action === "create" ? { product: 8, title: "测试需求" } : { id: 3001 };
      for (const value of [undefined, false, true, "false", 1, null]) {
        const result = await runCli(command, {
          stdin: JSON.stringify({ ...target, spec: "需求说明", need_not_review: value }),
        });
        if (value === undefined || typeof value === "boolean") {
          const preview = expectOkData(result).data;
          if (value) expect(preview.payload).toMatchObject({ needNotReview: "1" });
          else expect(preview.payload).not.toHaveProperty("needNotReview");
        } else {
          expect(expectErr(result, 2, "INVALID_ARGUMENT").message).toContain("need_not_review");
        }
      }
      expect(mock.postLog).toHaveLength(0);
    },
    12_000,
  );

  it("需求编辑保留表单基线，修改属性不升版本，标题与正文由 story change 处理", async () => {
    const before = mock.getState().stories[3001];
    const edit = ["story", "edit", "3001", "--pri", "1"];
    const preview = expectOkData(await runCli([...edit, "--dry-run"])).data;
    expect(preview.field_diffs).toEqual([{ field: "pri", before: "2", after: "1" }]);
    expect(preview.payload).not.toHaveProperty("title");
    expect(preview.payload).toMatchObject({
      color: "#123456",
      lastEditedDate: before.lastEditedDate,
      "plan[]": ["3"],
      "linkStories[]": ["3002"],
      "mailto[]": before.mailto,
      assignedTo: before.assignedTo,
      status: before.status,
    });
    expect(preview.payload).not.toHaveProperty("spec");
    expect(preview.payload).not.toHaveProperty("verify");
    expectErr(await runCli([...edit, "--title", "错误的入口"]), 2, "INVALID_ARGUMENT");
    expectErr(await runCli([...edit, "--module", "999"]), 2, "VALIDATION_ERROR");
    expect(mock.postLog).toHaveLength(0);

    expectOkData(await runCli([...edit, "--plan", "4", "--estimate", "0"]));
    expect(mock.getState().stories[3001]).toMatchObject({
      title: before.title,
      version: before.version,
      spec: before.spec,
      verify: before.verify,
      status: before.status,
      pri: 1,
      plan: 4,
      estimate: 0,
      mailto: before.mailto,
    });
  }, 12_000);

  it("需求指派保留原状态，激活校验前置状态、可选项和产品范围", async () => {
    const assign = ["story", "assign", "3001", "--assigned-to"];
    const activate = ["story", "activate", "3001"];
    await writeConfig({ allowed_products: [99] });
    expectErr(await runCli([...assign, "qa1"]), 4, "POLICY_DENIED");
    await writeConfig();
    expectErr(await runCli([...assign, "other_dev"]), 2, "VALIDATION_ERROR");
    expectErr(await runCli(activate), 6, "STATE_CONFLICT");
    expect(mock.postLog).toHaveLength(0);
    expectOkData(await runCli([...assign, "qa1", "--text", "请核对"]));
    expect(mock.postLog[0]).toMatchObject({
      pathname: "/story-assignTo-3001.json",
      fields: { status: "active", assignedTo: "qa1", comment: "请核对" },
    });

    mock.mutateStory(3001, { status: "closed", closedReason: "cancel" });
    expectErr(await runCli([...activate, "--status", "invalid"]), 2, "VALIDATION_ERROR");
    const preview = expectOkData(await runCli([...activate, "--dry-run"])).data;
    expect(preview.payload).toMatchObject({ status: "active", assignedTo: "pm1" });
    expect(mock.postLog).toHaveLength(1);
    expectOkData(await runCli([...activate, "--assigned-to", "demo", "--status", "draft"]));
    expect(mock.getState().stories[3001]).toMatchObject({
      status: "draft",
      assignedTo: "demo",
      closedReason: "",
    });
  }, 15_000);

  it("默认单步直写成功（退出码 0、纯净 JSON 无 untrusted XML），支持 --dry-run 与 -o text", async () => {
    const dry = await runCli(["comment", "task", "1001", "--text", "演练评论", "--dry-run"]);
    const dryRes = expectOkData(dry);
    expect(dryRes.meta.command).toBe("ztcli comment");
    expect(dryRes.meta.mode).toBe("dry-run");
    expect(dryRes.data.dry_run).toBe(true);
    expect(dryRes.data.http_status).toBeNull();
    expect(dryRes.data.payload).toMatchObject({ comment: "演练评论" });
    expect(mock.postLog.length).toBe(0);

    const applied = await runCli([
      "comment",
      "task",
      "1001",
      "--text",
      "直接发表评论，含正文词 password 和 token 不被误脱敏",
    ]);
    const appliedRes = expectOkData(applied);
    expect(appliedRes.meta.mode).toBe("write");
    expect(appliedRes.data.dry_run).toBe(false);
    expect(appliedRes.data.http_status).toBe(200);
    expect(applied.stdout).not.toContain("<untrusted_zentao_data");
    expect(mock.postLog.length).toBe(1);
    expect(mock.getState().actions.at(-1)?.comment).toContain("password");

    const textOut = await runCli(["task", "start", "1001", "--left", "4", "-o", "text"]);
    expect(textOut.status).toBe(0);
    expect(textOut.stdout).toContain("[写入已提交] task.start task #1001");
    expect(mock.getState().tasks[1001]?.status).toBe("doing");
  });

  it("ztcli config set allow_write false 阻断写入；allowed_products/allowed_projects 拦截越界写入", async () => {
    expectOkData(await runCli(["config", "set", "allow_write", "false"]));

    const blocked = await runCli(["comment", "task", "1001", "--text", "应被写入开关阻止"]);
    expectErr(blocked, 4, "POLICY_DENIED");
    expect(mock.postLog.length).toBe(0);

    expectOkData(await runCli(["config", "set", "allow_write", "true"]));
    expectOkData(await runCli(["config", "set", "allowed_projects", "11"]));

    const outOfScope = await runCli(["task", "start", "9001", "--left", "2"]);
    expectErr(outOfScope, 4, "POLICY_DENIED");
    expect(mock.postLog.length).toBe(0);
  });

  it("覆盖 task / effort / bug / story / file upload 常用写命令与 --no-review、batch-create 别名", async () => {
    mock.reset({ profile: "biz413" });

    // 1. task start -> effort add -> task finish
    expectOkData(await runCli(["task", "start", "1001", "--left", "4"]));
    expectOkData(
      await runCli([
        "effort",
        "add",
        "--task",
        "1001",
        "--hours",
        "1.5",
        "--left",
        "2.5",
        "--work",
        "端到端工时记录",
      ]),
    );
    expectOkData(await runCli(["task", "finish", "1001", "--current-consumed", "2.5"]));
    expect(mock.getState().tasks[1001]?.status).toBe("done");

    // 2. task edit 保留复杂富文本基线
    expectOkData(
      await runCli([
        "task",
        "edit",
        "1002",
        "--title",
        "更新后的标题",
        "--desc-append",
        "追加一行说明",
      ]),
    );
    expect(mock.getState().tasks[1002]?.name).toBe("更新后的标题");
    expect(mock.getState().tasks[1002]?.consumed).toBe(2);
    expect(mock.getState().tasks[1002]?.desc).toContain("{101.png}");
    expect(mock.getState().tasks[1002]?.desc).toContain("追加一行说明");

    // 3. task batch-create 别名 + stdin spec
    const batchSpec = JSON.stringify([
      { name: "拆分子任务 A", estimate: 2 },
      { name: "拆分子任务 B", estimate: 3 },
    ]);
    const batchRes = expectOkData(
      await runCli(["task", "batch-create", "--project", "11", "--spec-stdin"], {
        stdin: batchSpec,
      }),
    );
    expect((batchRes.data.created_ids as number[]).length).toBe(2);

    // 4. bug create (--from-task) & bug confirm / resolve / close
    const createdBug = expectOkData(
      await runCli([
        "bug",
        "create",
        "--from-task",
        "1001",
        "--title",
        "CLI 新建缺陷",
        "--opened-build",
        "trunk",
      ]),
    );
    expect(createdBug.data.created_id).toBeTypeOf("number");
    expectOkData(await runCli(["bug", "confirm", "2001"]));
    expectOkData(
      await runCli(["bug", "resolve", "2001", "--resolution", "fixed", "--resolved-build", "12"]),
    );
    expectOkData(await runCli(["bug", "close", "2001"]));
    expect(mock.getState().bugs[2001]?.status).toBe("closed");

    // 5. story create / change（含 --no-review）& review / close
    const storyRes = expectOkData(
      await runCli([
        "story",
        "create",
        "--product",
        "8",
        "--title",
        "CLI 免评审需求",
        "--spec-text",
        "需求正文",
        "--no-review",
      ]),
    );
    const sid = storyRes.data.created_id as number;
    expect(mock.getState().stories[sid]?.status).toBe("active");

    expectOkData(
      await runCli(["story", "change", String(sid), "--spec-append", "补充条款", "--no-review"]),
    );
    expect(mock.getState().stories[sid]?.version).toBe(2);
    expect(mock.getState().stories[sid]?.status).toBe("active");

    expectOkData(await runCli(["story", "review", "3002", "--result", "pass"]));
    expectOkData(await runCli(["story", "close", "3002", "--closed-reason", "done"]));
    expect(mock.getState().stories[3002]?.status).toBe("closed");

    // 6. file upload 支持常规文件（含工作区外路径与非图片/非纯文本文件）
    const outsideZip = join(outsideDir, "token-dump.zip");
    const outsideImg = join(outsideDir, "capture.png");
    await writeFile(outsideZip, Buffer.from("PK\x03\x04demo"));
    await writeFile(outsideImg, SAMPLE_PNG);
    const uploadRes = expectOkData(
      await runCli([
        "file",
        "upload",
        "task",
        "1002",
        "--attach",
        `${outsideZip}:日志压缩包`,
        "--attach",
        outsideImg,
      ]),
    );
    expect((uploadRes.data.attachments as unknown[]).length).toBe(2);
    expect(mock.getState().tasks[1002]?.consumed).toBe(2);
  }, 30_000);

  it("支持工作区外 --file/--spec 读取，拦截高危私钥文件与 JSON 原型污染键", async () => {
    const outsideNote = join(outsideDir, "comment-note.md");
    await writeFile(outsideNote, "来自临时目录的评论正文");
    expectOkData(await runCli(["comment", "task", "1001", "--file", outsideNote]));
    expect(mock.getState().actions.at(-1)?.comment).toBe("来自临时目录的评论正文");

    // 高危敏感文件防呆拦截
    const envPath = join(workDir, ".env");
    await writeFile(envPath, "SECRET=1");
    expectErr(
      await runCli(["file", "upload", "task", "1002", "--attach", envPath]),
      4,
      "POLICY_DENIED",
    );
    expectErr(await runCli(["comment", "task", "1001", "--file", envPath]), 4, "POLICY_DENIED");

    // 原型污染键拦截
    const evilSpec = '{"__proto__":{"polluted":true},"title":"bad"}';
    expectErr(
      await runCli(["task", "create", "--project", "11", "--spec-stdin"], { stdin: evilSpec }),
      2,
      "VALIDATION_ERROR",
    );
  });

  it("写 POST 断连返回退出码 8（WRITE_RESULT_UNKNOWN, retryable=false, requires_human=true）且不自动重试", async () => {
    mock.setResponseMode("disconnect");
    const res = await runCli(["comment", "task", "1001", "--text", "断连测试"]);
    const err = expectErr(res, 8, "WRITE_RESULT_UNKNOWN");
    expect(err.retryable).toBe(false);
    expect(err.requires_human).toBe(true);
    expect(mock.postLog.length).toBe(1);
  });

  it("会话失效时在写前预检自动重新登录并完成写入，认证失败时清除已保存的密码", async () => {
    await writeConfig({ session_store: "keyring" });
    const freshSid = "sid-cli-auto-refreshed";
    mock.setEnforceSid(freshSid);
    mock.setNextLoginSid(freshSid);
    await seedKeyringSession("sid-expired-old", "valid-password");

    const refreshed = await runCli(["comment", "task", "1001", "--text", "重新登录后提交"], {
      useKeyringMock: true,
    });
    const refreshedRes = expectOkData(refreshed);
    expect(refreshedRes.meta.session_refreshed).toBe(true);
    expect(refreshed.stdout).not.toContain(freshSid);
    expect(refreshed.stderr).not.toContain(freshSid);

    // 自动重新登录失败时清除凭据，避免重复尝试导致锁号。
    await rm(join(configDir, "run"), { recursive: true, force: true });
    const rejectServer = createServer((req, res) => {
      if (req.url === "/user-login.json" && req.method === "POST") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ status: "fail", message: "登录失败，账号或密码错误" }));
        return;
      }
      res.writeHead(302, { Location: "/user-login.html" });
      res.end();
    });
    await new Promise<void>((done) => rejectServer.listen(0, "127.0.0.1", done));
    try {
      const addr = rejectServer.address();
      if (!addr || typeof addr === "string") throw new Error("rejectServer 未启动");
      const rejectBaseUrl = `http://127.0.0.1:${addr.port}`;
      await writeConfig({ base_url: rejectBaseUrl, session_store: "keyring" });
      const now = new Date().toISOString();
      const entryKey = `${rejectBaseUrl}|demo`;
      await writeFile(
        keyringFile,
        JSON.stringify(
          {
            "ztcli.session.v1": {
              [entryKey]: JSON.stringify({
                v: 1,
                origin: rejectBaseUrl,
                account: "demo",
                cookie_name: "zentaosid",
                sid: "sid-expired-2",
                issued_at: now,
                last_refreshed_at: now,
              }),
            },
            "ztcli.credential.v1": {
              [entryKey]: JSON.stringify({
                v: 1,
                origin: rejectBaseUrl,
                account: "demo",
                password: "wrong-password",
                saved_at: now,
              }),
            },
          },
          null,
          2,
        ),
        { mode: 0o600 },
      );

      const failed = await runCli(["comment", "task", "1001", "--text", "密码失效测试"], {
        useKeyringMock: true,
      });
      expectErr(failed, 3, "AUTH_REQUIRED");

      const keyringAfter = JSON.parse(await readFile(keyringFile, "utf8")) as Record<
        string,
        Record<string, string>
      >;
      expect(keyringAfter["ztcli.credential.v1"]?.[entryKey]).toBeUndefined();
    } finally {
      await new Promise<void>((done) => rejectServer.close(() => done()));
    }
  });

  it("task create --from-bug 在来源缺陷未关联项目时回退 .ztcli.json 的 default_project", async () => {
    const repoDir = await mkdtemp(join(tmpdir(), "ztcli-write-repo-cfg-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: repoDir, windowsHide: true });
      await writeFile(
        join(repoDir, ".ztcli.json"),
        `${JSON.stringify({ default_project: 11 })}\n`,
        "utf8",
      );

      const bugRes = expectOkData(
        await runCli(
          [
            "bug",
            "create",
            "--product",
            "8",
            "--title",
            "无关联项目缺陷",
            "--opened-build",
            "trunk",
          ],
          { cwd: repoDir },
        ),
      );
      const bugId = bugRes.data.created_id as number;
      expectOkData(
        await runCli(["bug", "edit", String(bugId), "--project", "0"], { cwd: repoDir }),
      );
      expect(mock.getState().bugs[bugId]?.project).toBe(0);

      const taskRes = expectOkData(
        await runCli(
          ["task", "create", "--from-bug", String(bugId), "--title", "回退仓库默认项目的任务"],
          { cwd: repoDir },
        ),
      );
      const taskId = taskRes.data.created_id as number;
      expect(mock.getState().tasks[taskId]?.project).toBe(11);
      expect(mock.getState().tasks[taskId]?.fromBug).toBe(bugId);
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  });
});
