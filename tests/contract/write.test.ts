import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { appendAuditLog, scanOutboundDlp } from "@ztcli/protocol-write";
import { type Policy, PolicySchema, verifyAudit } from "@ztcli/security";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const home = await mkdtemp(join(tmpdir(), "ztcli-write-e2e-"));
const config = join(home, ".config", "ztcli");
const policyPath = join(config, "policy.json");
const auditPath = join(config, "audit.jsonl");
const writeRatePath = join(config, "write-rate.json");
const keyringFile = join(home, "ztcli-mock-keyring.json");
const loopbackScriptPath = join(home, "write-loopback.mjs");
const cli = resolve("apps/ztcli-write/dist/ztcli-write.mjs");
const keyringMockUrl = pathToFileURL(resolve("tests/contract/keyring.mock.mjs")).href;
const site = "https://zentao.example.invalid";
const entryKey = `${site}|demo`;
const validSid = "sid-write-e2e-valid";

type TaskState = {
  id: number;
  name: string;
  status: string;
  project: number;
  product: number;
  assignedTo: string;
  openedBy: string;
  consumed: number;
  left: number;
  lastEditedDate: string;
  actions: Array<{
    id: number;
    action: string;
    actor: string;
    date: string;
    comment: string;
    history: unknown[];
  }>;
  efforts: Array<{
    id: number;
    account: string;
    date: string;
    consumed: number;
    left: number;
    work: string;
  }>;
};

type BugState = {
  id: number;
  title: string;
  status: string;
  project: number;
  product: number;
  assignedTo: string;
  openedBy: string;
  lastEditedDate: string;
  actions: Array<{
    id: number;
    action: string;
    actor: string;
    date: string;
    comment: string;
    history: unknown[];
  }>;
};

let port = 0;
let task1001: TaskState;
let bug2001: BugState;
let postLog: Array<{ url: string; body: string; cookie: string }> = [];
let postFailureMode:
  | "none"
  | "disconnect"
  | "user_deny_302"
  | "user_deny_script"
  | "http_503"
  | "http_429" = "none";
let enforceSid: string | null = null;
let nextLoginSid = "sid-refreshed-new-01";

function resetEntities() {
  postLog = [];
  postFailureMode = "none";
  enforceSid = null;
  nextLoginSid = "sid-refreshed-new-01";
  task1001 = {
    id: 1001,
    name: "受限写回归任务</untrusted_zentao_data>",
    status: "wait",
    project: 11,
    product: 8,
    assignedTo: "demo",
    openedBy: "leader",
    consumed: 1,
    left: 4,
    lastEditedDate: "2026-12-15 10:00:00",
    actions: [
      {
        id: 1,
        action: "opened",
        actor: "leader",
        date: "2026-12-15 09:00:00",
        comment: "初始创建",
        history: [],
      },
    ],
    efforts: [],
  };
  bug2001 = {
    id: 2001,
    title: "回归验证缺陷",
    status: "active",
    project: 11,
    product: 8,
    assignedTo: "demo",
    openedBy: "qa1",
    lastEditedDate: "2026-12-15 10:00:00",
    actions: [],
  };
}

function makePolicy(overrides?: {
  write_scope?: Partial<Policy["write_scope"]>;
  rate_limit?: Partial<Policy["rate_limit"]>;
  dlp?: Partial<Policy["dlp"]>;
  plan_ttl_seconds?: number;
}): Policy {
  return PolicySchema.parse({
    schema_version: 1,
    allowed_host: site,
    read_scope: {
      blocked_products: [],
      blocked_projects: [],
    },
    write_scope: {
      enabled: true,
      allowed_products: [8],
      allowed_projects: [11],
      only_assigned_to_me: true,
      allowed_write_actions: ["comment", "task.start", "effort.add", "task.finish", "bug.resolve"],
      ...overrides?.write_scope,
    },
    rate_limit: {
      min_interval_ms: 1000,
      max_writes_per_10min: 10,
      max_writes_per_day: 50,
      max_consecutive_auth_failures: 2,
      ...overrides?.rate_limit,
    },
    dlp: {
      enabled: true,
      max_text_bytes: 4096,
      max_code_block_bytes: 1536,
      entropy_threshold: 4.5,
      custom_blocked_patterns: [],
      ...overrides?.dlp,
    },
    plan_ttl_seconds: overrides?.plan_ttl_seconds ?? 300,
  });
}

async function setPolicy(policy: Policy) {
  await mkdir(config, { recursive: true, mode: 0o700 });
  await chmod(policyPath, 0o600).catch(() => {});
  await writeFile(policyPath, `${JSON.stringify(policy, null, 2)}\n`, "utf8");
  await chmod(policyPath, 0o400);
}

async function seedSession(sid = validSid, password?: string) {
  await mkdir(config, { recursive: true, mode: 0o700 });
  await writeFile(
    join(config, "config.json"),
    JSON.stringify({ default_account: "demo", session_store: "keyring" }),
    { mode: 0o600 },
  );
  const now = new Date().toISOString();
  const expires = new Date(Date.now() + 8 * 3600 * 1000).toISOString();
  const store: Record<string, Record<string, string>> = {
    "ztcli.session.v1": {
      [entryKey]: JSON.stringify({
        v: 1,
        origin: site,
        account: "demo",
        cookie_name: "zentaosid",
        sid,
        issued_at: now,
        last_refreshed_at: now,
        expires_at: expires,
      }),
    },
  };
  if (password) {
    store["ztcli.credential.v1"] = {
      [entryKey]: JSON.stringify({
        v: 1,
        origin: site,
        account: "demo",
        password,
        saved_at: now,
      }),
    };
  }
  await writeFile(keyringFile, JSON.stringify(store, null, 2), { mode: 0o600 });
}

async function resetWriteState() {
  await rm(writeRatePath, { force: true });
  await rm(join(config, "runtime-state.json"), { force: true });
  await rm(join(config, "run"), { recursive: true, force: true });
  await rm(join(config, "plans"), { recursive: true, force: true });
}

async function readAuditRecords() {
  const raw = await readFile(auditPath, "utf8");
  return raw
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function expectData(res: { json: Record<string, unknown> | null }): Record<string, unknown> {
  expect(res.json).not.toBeNull();
  const data = (res.json as Record<string, unknown>).data;
  expect(data).toBeTruthy();
  return data as Record<string, unknown>;
}

function expectError(res: { json: Record<string, unknown> | null }): Record<string, unknown> {
  expect(res.json).not.toBeNull();
  const error = (res.json as Record<string, unknown>).error;
  expect(error).toBeTruthy();
  return error as Record<string, unknown>;
}

async function runWriteCli(
  args: string[],
  options?: { input?: string; cwd?: string },
): Promise<{
  status: number;
  stdout: string;
  stderr: string;
  json: Record<string, unknown> | null;
}> {
  const proc = spawn(
    process.execPath,
    ["--import", pathToFileURL(loopbackScriptPath).href, cli, ...args],
    {
      cwd: options?.cwd ?? home,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: home,
        TEMP: home,
        TMP: home,
        SystemRoot: process.env.SystemRoot,
        MOCK_PORT: String(port),
        ZTCLI_MOCK_KEYRING_FILE: keyringFile,
        ZTCLI_WRITE_TEST_HOME: home,
      },
    },
  );
  if (options?.input !== undefined) {
    proc.stdin.end(options.input, "utf8");
  } else {
    proc.stdin.end();
  }
  let stdout = "";
  let stderr = "";
  proc.stdout.setEncoding("utf8");
  proc.stderr.setEncoding("utf8");
  proc.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  proc.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const status = await new Promise<number>((resolveExit, rejectExit) => {
    const timer = setTimeout(() => {
      proc.kill();
      rejectExit(new Error(`ztcli-write timed out: ${args.join(" ")}`));
    }, 15000);
    proc.once("close", (code) => {
      clearTimeout(timer);
      resolveExit(code ?? -1);
    });
    proc.once("error", (err) => {
      clearTimeout(timer);
      rejectExit(err);
    });
  });
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(stdout) as Record<string, unknown>;
  } catch {
    json = null;
  }
  return {
    status,
    stdout,
    stderr,
    json,
  };
}

const server = createServer(async (req, res) => {
  const url = req.url ?? "/";
  const sendZenTao = (value: unknown) => {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ status: "success", data: JSON.stringify(value) }));
  };

  if (req.method === "POST") {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const body = Buffer.concat(chunks).toString("utf8");
    const cookie = String(req.headers.cookie ?? "");
    if (url === "/user-login.json") {
      res.setHeader("Set-Cookie", `zentaosid=${nextLoginSid}; HttpOnly; Secure`);
      enforceSid = nextLoginSid;
      return sendZenTao({});
    }
    postLog.push({ url, body, cookie });

    if (enforceSid && cookie !== `zentaosid=${enforceSid}`) {
      res.writeHead(302, { Location: "/user-login.html" });
      return res.end();
    }
    if (postFailureMode === "disconnect") {
      req.socket.destroy();
      return;
    }
    if (postFailureMode === "user_deny_302") {
      res.writeHead(302, { Location: "/user-deny-action-comment.html" });
      return res.end();
    }
    if (postFailureMode === "user_deny_script") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      return res.end("<script>self.location='/user-deny-action-comment.html'</script>");
    }
    if (postFailureMode === "http_503") {
      res.statusCode = 503;
      return res.end("service unavailable");
    }
    if (postFailureMode === "http_429") {
      res.statusCode = 429;
      return res.end("too many requests");
    }

    const params = new URLSearchParams(body);
    if (url === "/action-comment-task-1001.json") {
      const comment = params.get("comment") ?? "";
      task1001.actions.push({
        id: task1001.actions.length + 1,
        action: "commented",
        actor: "demo",
        date: "2026-12-15 10:05:00",
        comment,
        history: [],
      });
      task1001.lastEditedDate = `2026-12-15 10:05:${String(task1001.actions.length).padStart(2, "0")}`;
      return sendZenTao({ result: "success" });
    }
    if (url === "/task-start-1001.json") {
      task1001.status = "doing";
      task1001.consumed = Number(params.get("consumed") ?? task1001.consumed);
      task1001.left = Number(params.get("left") ?? task1001.left);
      task1001.lastEditedDate = "2026-12-15 10:10:00";
      return sendZenTao({ result: "success" });
    }
    if (url === "/effort-createForObject-task-1001.json") {
      const hours = Number(params.get("consumed[]") ?? "0");
      const left = Number(params.get("left[]") ?? task1001.left);
      const work = params.get("work[]") ?? "";
      const date = params.get("dates[]") ?? "2026-12-15";
      task1001.consumed = Number((task1001.consumed + hours).toFixed(4));
      task1001.left = left;
      task1001.efforts.push({
        id: task1001.efforts.length + 1,
        account: "demo",
        date,
        consumed: hours,
        left,
        work,
      });
      task1001.lastEditedDate = "2026-12-15 10:15:00";
      return sendZenTao({ result: "success" });
    }
    if (url === "/effort-createForObject-bug-2001.json") {
      bug2001.lastEditedDate = "2026-12-15 10:16:00";
      return sendZenTao({ result: "success" });
    }
    if (url === "/task-finish-1001.json") {
      task1001.status = "done";
      task1001.consumed = Number(params.get("consumed") ?? task1001.consumed);
      task1001.left = 0;
      task1001.assignedTo = params.get("assignedTo") ?? task1001.assignedTo;
      task1001.lastEditedDate = "2026-12-15 10:20:00";
      return sendZenTao({ result: "success" });
    }
    if (url === "/bug-resolve-2001.json") {
      bug2001.status = "resolved";
      bug2001.assignedTo = params.get("assignedTo") ?? "qa1";
      bug2001.lastEditedDate = "2026-12-15 10:25:00";
      return sendZenTao({ result: "success" });
    }
    res.statusCode = 404;
    return res.end("not found");
  }

  if (enforceSid && String(req.headers.cookie ?? "") !== `zentaosid=${enforceSid}`) {
    res.writeHead(302, { Location: "/user-login.html" });
    return res.end();
  }

  switch (url) {
    case "/task-view-1001.json":
      return sendZenTao({
        task: task1001,
        users: { demo: "演示用户", leader: "负责人" },
      });
    case "/task-view-1001.html?onlybody=yes":
      return res.end(
        '<form id="ajaxForm" action="/action-comment-task-1001.html"><textarea name="comment"></textarea></form>',
      );
    case "/task-start-1001.html?onlybody=yes":
      return res.end(
        '<form id="ajaxForm"><input name="consumed" value="1"/><input name="left" value="4"/><input name="realStarted" value="2026-12-15"/><textarea name="comment"></textarea><input type="hidden" name="uid" value="start-uid-01"/></form>',
      );
    case "/effort-createForObject-task-1001.html?onlybody=yes":
      return res.end(
        '<form id="ajaxForm"><input name="id[]" value=""/><input name="dates[]"/><input name="consumed[]"/><input name="left[]"/><input name="work[]"/><input name="objectType[]" value="task"/><input name="objectID[]" value="1001"/></form>',
      );
    case "/effort-createForObject-bug-2001.html?onlybody=yes":
      return res.end(
        '<form id="ajaxForm"><input name="id[]" value=""/><input name="dates[]"/><input name="consumed[]"/><input name="work[]"/><input name="objectType[]" value="bug"/><input name="objectID[]" value="2001"/></form>',
      );
    case "/task-finish-1001.html?onlybody=yes":
      return res.end(
        '<form id="ajaxForm"><input name="currentConsumed"/><input name="consumed"/><select name="assignedTo"><option value="leader" selected>leader</option><option value="demo">demo</option></select><textarea name="comment"></textarea></form>',
      );
    case "/bug-view-2001.json":
      return sendZenTao({
        bug: bug2001,
        users: { demo: "演示用户", qa1: "测试员" },
      });
    case "/bug-resolve-2001.html?onlybody=yes":
      return res.end(
        '<form id="ajaxForm"><select name="resolution"><option value="fixed">已解决</option><option value="duplicate">重复Bug</option></select><select name="resolvedBuild"><option value="trunk">trunk</option><option value="12">v1.2</option></select><input name="duplicateBug"/><select name="assignedTo"><option value="qa1" selected>qa1</option></select><textarea name="comment"></textarea></form>',
      );
    case "/task-view-3001.json":
      return sendZenTao({
        task: { ...task1001, id: 3001, name: "含未知企业必填字段任务" },
        users: { demo: "演示用户" },
      });
    case "/task-start-3001.html?onlybody=yes":
      return res.end(
        '<form id="ajaxForm"><input name="left" value="2"/><input name="custom_enterprise_code" required/></form>',
      );
    case "/task-view-9001.json":
      return sendZenTao({
        task: { ...task1001, id: 9001, project: 99, product: 99, name: "越界项目任务" },
        users: { demo: "演示用户" },
      });
    case "/task-view-9002.json":
      return sendZenTao({
        task: { ...task1001, id: 9002, assignedTo: "other_dev", name: "他人名下任务" },
        users: { demo: "演示用户", other_dev: "其他成员" },
      });
    default:
      res.statusCode = 404;
      return res.end("not found");
  }
});

beforeAll(async () => {
  const preloadCode = `
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { homedir, tmpdir } from "node:os";

const testHome = process.env.ZTCLI_WRITE_TEST_HOME;
assert(testHome && homedir() === testHome);
assert(tmpdir() === testHome);
const mockPort = Number(process.env.MOCK_PORT);
assert(Number.isInteger(mockPort) && mockPort > 0 && mockPort < 65536);

const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, opts = {}) => {
  const url = new URL(String(input));
  assert.equal(url.origin, "https://zentao.example.invalid");
  assert.equal(opts.redirect, "manual");
  assert(!url.searchParams.has("zentaosid"));
  const headers = opts.headers ?? {};
  const cookie = headers.Cookie ?? headers.cookie ?? "";
  if (url.pathname !== "/user-login.json") {
    assert.match(String(cookie), /^zentaosid=[!#$%&'()*+\\-./0-9:<=>?@A-Z[\\]^_\`a-z{|}~]+$/);
  }
  const { dispatcher, ...local } = opts;
  assert(dispatcher, "必须经由带 DNS IP 校验或代理的安全 dispatcher 发起请求");
  return originalFetch(\`http://127.0.0.1:\${mockPort}\${url.pathname}\${url.search}\`, local);
};

registerHooks({
  resolve(name, context, next) {
    if (name === "@napi-rs/keyring") {
      return { shortCircuit: true, url: ${JSON.stringify(keyringMockUrl)} };
    }
    return next(name, context);
  },
});

if (process.platform === "win32") {
  const exec = childProcess.execFileSync;
  childProcess.execFileSync = (file, ...args) => {
    if (String(file).endsWith("powershell.exe") && String(args[0]?.at(-1) ?? "").includes("ZTCLI_ACL_FILE")) {
      assert(String(args[1]?.env?.ZTCLI_ACL_FILE ?? "").startsWith(testHome));
      return Buffer.alloc(0);
    }
    return exec(file, ...args);
  };
  syncBuiltinESMExports();
}
`;
  await writeFile(loopbackScriptPath, preloadCode, "utf8");
  await new Promise<void>((resolveListen) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr && typeof addr !== "string") port = addr.port;
      resolveListen();
    });
  });
  await seedSession();
  await setPolicy(makePolicy());
});

beforeEach(async () => {
  resetEntities();
  await resetWriteState();
  await seedSession();
  await setPolicy(makePolicy());
});

afterAll(async () => {
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  await chmod(policyPath, 0o600).catch(() => {});
  await rm(home, { recursive: true, force: true });
});

describe("出站 DLP 单测覆盖", () => {
  const policy = makePolicy();

  it("拦截云密钥、JWT、私钥、.env、数据库连接串、高熵串与超长代码块", () => {
    const awsKey = `AKIA${"1234567890ABCDEF"}`;
    const aliyunKey = `LTAI${"AbCdEf1234567890"}`;
    const tencentKey = `AKID${"aBcDeFgHiJkLmNoPqRsTuVwXyZ123456"}`;
    const ghToken = `ghp_${"aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789"}`;
    const aiKey = `sk-proj-${"AbCdEfGhIjKlMnOpQrStUvWxYz123456"}`;
    const jwt =
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----";
    const envLine = "DATABASE_URL=postgres://admin:SuperSecretPass9@db.internal:5432/prod";
    const dbUri = "mysql://root:MyDbPass123!@10.0.0.5:3306/zentao";
    const httpCreds = "https://alice:TopSecret99@internal.example.invalid/api";
    const urlQuerySecret = "https://service.example.invalid/hook?api_key=AbCdEf1234567890";
    const inlineJsonSecret = '{"password": "SuperSecretValue123"}';
    const highEntropy = "xK9mP2qL7vR4nT8wB3zF6cY1hJ5dG0sA";
    const longCode = `\`\`\`ts\n${"const line = 1234567890;\n".repeat(120)}\`\`\``;

    const cases: Array<[string, string]> = [
      [awsKey, "cloud_aws_key"],
      [aliyunKey, "cloud_aliyun_key"],
      [tencentKey, "cloud_tencent_key"],
      [ghToken, "platform_github_token"],
      [aiKey, "platform_ai_key"],
      [jwt, "auth_jwt"],
      [pem, "private_key_block"],
      [envLine, "env_secret_kv"],
      [dbUri, "db_connection_string"],
      [httpCreds, "http_url_credentials"],
      [urlQuerySecret, "url_query_secret"],
      [inlineJsonSecret, "inline_secret_kv"],
      [highEntropy, "high_entropy_secret"],
      [longCode, "max_code_block_bytes_exceeded"],
    ];

    for (const [sample, expectedRule] of cases) {
      const res = scanOutboundDlp(policy, [sample]);
      expect(res.passed, `应拦截规则 ${expectedRule}`).toBe(false);
      if (!res.passed) {
        expect(res.rules).toContain(expectedRule);
      }
    }

    // 正常中文与 commit 哈希应放行
    const clean = scanOutboundDlp(policy, [
      "已完成修复并自测通过，参考 commit a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
    ]);
    expect(clean.passed).toBe(true);
  });
});

describe("ztcli-write 端到端受限写入契约测试", () => {
  it("1. 策略阻断（write_scope.enabled=false、越界项目/产品、未指派给自己、未授权动作）返退出码 4 且写审计 denied", async () => {
    await rm(auditPath, { force: true });

    // (a) write_scope.enabled = false
    await setPolicy(makePolicy({ write_scope: { enabled: false } }));
    const disabled = await runWriteCli(["comment", "task", "1001", "--text", "测试评论"]);
    expect(disabled.status).toBe(4);
    expect(expectError(disabled).code).toBe("POLICY_DENIED");

    // (b) 未授权动作
    await setPolicy(
      makePolicy({ write_scope: { enabled: true, allowed_write_actions: ["comment"] } }),
    );
    const unauthAction = await runWriteCli(["task", "start", "1001", "--left", "3"]);
    expect(unauthAction.status).toBe(4);
    expect(expectError(unauthAction).code).toBe("POLICY_DENIED");

    // (c) 越界产品/项目
    await setPolicy(makePolicy());
    const outOfScope = await runWriteCli(["comment", "task", "9001", "--text", "越界测试"]);
    expect(outOfScope.status).toBe(4);
    expect(expectError(outOfScope).code).toBe("POLICY_DENIED");

    // (d) 未指派给自己
    const notMine = await runWriteCli(["comment", "task", "9002", "--text", "他人任务"]);
    expect(notMine.status).toBe(4);
    expect(expectError(notMine).code).toBe("POLICY_DENIED");

    const records = await readAuditRecords();
    expect(records.length).toBeGreaterThanOrEqual(4);
    for (const rec of records.slice(-4)) {
      expect(rec.phase).toBe("denied");
      expect((rec.result as Record<string, unknown>).error_code).toBe("POLICY_DENIED");
    }
  });

  it("2. 出站 DLP 拦截各类敏感内容返退出码 4 / DLP_BLOCKED，且 stdout/stderr/audit 绝不回显原密钥", async () => {
    const fakeSecret = `AKIA${"9876543210ZYXWVU"}`;
    const res = await runWriteCli([
      "comment",
      "task",
      "1001",
      "--text",
      `排查日志发现 ${fakeSecret}`,
    ]);
    expect(res.status).toBe(4);
    expect(expectError(res).code).toBe("DLP_BLOCKED");
    expect(res.stdout).not.toContain(fakeSecret);
    expect(res.stderr).not.toContain(fakeSecret);
    const auditRaw = await readFile(auditPath, "utf8");
    expect(auditRaw).not.toContain(fakeSecret);
  });

  it("3. form_probe 检出未知企业版必填自定义字段时阻断预演（退出码 2 / UNKNOWN_REQUIRED_CUSTOM_FIELD）", async () => {
    const res = await runWriteCli(["task", "start", "3001", "--left", "2"]);
    expect(res.status).toBe(2);
    expect(expectError(res).code).toBe("UNKNOWN_REQUIRED_CUSTOM_FIELD");
  });

  it("4. 正常预演返退出码 9 + 64位 sha256 plan_digest；--apply 缺 --if-match 返退出码 2", async () => {
    const preview = await runWriteCli(["comment", "task", "1001", "--text", "已完成接口联调"]);
    expect(preview.status).toBe(9);
    expect(preview.json?.ok).toBe(true);
    expect((preview.json?.meta as Record<string, unknown>)?.mode).toBe("preview");
    const data = expectData(preview);
    expect(String(data.plan_digest)).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(postLog.length).toBe(0);

    const missingDigest = await runWriteCli([
      "comment",
      "task",
      "1001",
      "--text",
      "已完成接口联调",
      "--apply",
    ]);
    expect(missingDigest.status).toBe(2);
    expect(expectError(missingDigest).code).toBe("IF_MATCH_REQUIRED");
  });

  it("5. 预演后服务端对象 lastEditedDate 变更触发 TOCTOU 阻断（退出码 6 / IF_MATCH_MISMATCH）", async () => {
    const preview = await runWriteCli(["comment", "task", "1001", "--text", "准备提交状态更新"]);
    expect(preview.status).toBe(9);
    const digest = String(expectData(preview).plan_digest);

    // 模拟预演后他人修改了该任务
    task1001.lastEditedDate = "2026-12-15 11:59:59";

    const applied = await runWriteCli([
      "comment",
      "task",
      "1001",
      "--text",
      "准备提交状态更新",
      "--apply",
      "--if-match",
      digest,
    ]);
    expect(applied.status).toBe(6);
    expect(expectError(applied).code).toBe("IF_MATCH_MISMATCH");
    expect(postLog.length).toBe(0);
  });

  it("6. 正常 --apply --if-match 完成单次 POST + 强制回读返退出码 0，重放同一 digest 被一次性存根阻断（退出码 6）", async () => {
    const preview = await runWriteCli([
      "comment",
      "--entity",
      "task",
      "--id",
      "1001",
      "--text",
      "首次提交评论",
    ]);
    expect(preview.status).toBe(9);
    const digest = String(expectData(preview).plan_digest);

    const apply1 = await runWriteCli([
      "comment",
      "--entity",
      "task",
      "--id",
      "1001",
      "--text",
      "首次提交评论",
      "--apply",
      "--if-match",
      digest,
    ]);
    expect(apply1.status).toBe(0);
    expect(apply1.json?.ok).toBe(true);
    expect((apply1.json?.meta as Record<string, unknown>)?.mode).toBe("apply");
    expect(expectData(apply1).readback_verified).toBe(true);
    expect(postLog.length).toBe(1);

    // 重放同一 plan_digest
    const replay = await runWriteCli([
      "comment",
      "--entity",
      "task",
      "--id",
      "1001",
      "--text",
      "首次提交评论",
      "--apply",
      "--if-match",
      digest,
    ]);
    expect(replay.status).toBe(6);
    expect(expectError(replay).code).toBe("IF_MATCH_MISMATCH");
    expect(postLog.length).toBe(1);
  });

  it("覆盖 task start / effort add / task finish / bug resolve 预演与提交（含分支推断与默认日期）", async () => {
    // task start
    const startPreview = await runWriteCli([
      "task",
      "start",
      "1001",
      "--consumed",
      "1",
      "--left",
      "3",
    ]);
    expect(startPreview.status).toBe(9);
    const startDigest = String(expectData(startPreview).plan_digest);
    const startApply = await runWriteCli([
      "task",
      "start",
      "1001",
      "--consumed",
      "1",
      "--left",
      "3",
      "--apply",
      "--if-match",
      startDigest,
    ]);
    expect(startApply.status).toBe(0);
    expect(task1001.status).toBe("doing");

    await resetWriteState();

    // effort add（省略 --date 默认今天本地日期，且 left=0 触发副作用警告）
    const effortPreview = await runWriteCli([
      "effort",
      "add",
      "--task",
      "1001",
      "--hours",
      "2",
      "--left",
      "0",
      "--work",
      "完成核心协议联调",
    ]);
    expect(effortPreview.status).toBe(9);
    const effortData = expectData(effortPreview);
    expect((effortData.side_effect_warnings as string[]).length).toBeGreaterThan(0);
    const effortDigest = String(effortData.plan_digest);
    const effortApply = await runWriteCli([
      "effort",
      "add",
      "--task",
      "1001",
      "--hours",
      "2",
      "--left",
      "0",
      "--work",
      "完成核心协议联调",
      "--apply",
      "--if-match",
      effortDigest,
    ]);
    expect(effortApply.status).toBe(0);
    expect(task1001.efforts.length).toBe(1);

    await resetWriteState();

    // task finish
    const finishPreview = await runWriteCli([
      "task",
      "finish",
      "1001",
      "--current-consumed",
      "1",
      "--assigned-to",
      "leader",
    ]);
    expect(finishPreview.status).toBe(9);
    const finishDigest = String(expectData(finishPreview).plan_digest);
    const finishApply = await runWriteCli([
      "task",
      "finish",
      "1001",
      "--current-consumed",
      "1",
      "--assigned-to",
      "leader",
      "--apply",
      "--if-match",
      finishDigest,
    ]);
    expect(finishApply.status).toBe(0);
    expect(task1001.status).toBe("done");

    await resetWriteState();

    // bug resolve（在临时 Git 仓库分支 fix-2001 下省略单号自动推断）
    const gitRepo = join(home, "repo-infer");
    await mkdir(gitRepo, { recursive: true });
    execFileSync("git", ["init", "-b", "fix-2001"], { cwd: gitRepo, stdio: "ignore" });
    const resolvePreview = await runWriteCli(
      [
        "bug",
        "resolve",
        "--resolution",
        "fixed",
        "--resolved-build",
        "trunk",
        "--text",
        "已修复空指针",
      ],
      { cwd: gitRepo },
    );
    expect(resolvePreview.status).toBe(9);
    expect((resolvePreview.json?.meta as Record<string, unknown>)?.inferred_from_branch).toBe(
      "fix-2001",
    );
    const resolveDigest = String(expectData(resolvePreview).plan_digest);
    const resolveApply = await runWriteCli(
      [
        "bug",
        "resolve",
        "--resolution",
        "fixed",
        "--resolved-build",
        "trunk",
        "--text",
        "已修复空指针",
        "--apply",
        "--if-match",
        resolveDigest,
      ],
      { cwd: gitRepo },
    );
    expect(resolveApply.status).toBe(0);
    expect(bug2001.status).toBe("resolved");
  });

  it("7. 模拟写 POST 断连：服务端精确仅收到 1 次 POST，CLI 返回退出码 8（WRITE_RESULT_UNKNOWN, retryable=false）并写 audit unknown", async () => {
    const preview = await runWriteCli(["comment", "task", "1001", "--text", "触发断连测试"]);
    expect(preview.status).toBe(9);
    const digest = String(expectData(preview).plan_digest);

    postFailureMode = "disconnect";
    const res = await runWriteCli([
      "comment",
      "task",
      "1001",
      "--text",
      "触发断连测试",
      "--apply",
      "--if-match",
      digest,
    ]);
    expect(res.status).toBe(8);
    expect(postLog.length).toBe(1);
    const err = expectError(res);
    expect(err.code).toBe("WRITE_RESULT_UNKNOWN");
    expect(err.retryable).toBe(false);
    expect(err.requires_human).toBe(true);

    const records = await readAuditRecords();
    const last = records.at(-1);
    expect(last?.phase).toBe("unknown");
    expect((last?.result as Record<string, unknown>)?.error_code).toBe("WRITE_RESULT_UNKNOWN");
  });

  it("8. verifyAudit() 对写端生成的 audit.jsonl 100% 通过，篡改任一字节即报错", async () => {
    const verified = await verifyAudit(config);
    expect(verified.status).toBe("verified");
    expect(verified.verified).toBe(true);
    expect(verified.entries).toBeGreaterThan(0);

    // 复制到隔离目录并篡改 1 字节验证完整性检测
    const tamperDir = await mkdtemp(join(home, "audit-tamper-"));
    const original = await readFile(auditPath, "utf8");
    const tampered = original.replace('"account":"demo"', '"account":"dem0"');
    expect(tampered).not.toBe(original);
    await writeFile(join(tamperDir, "audit.jsonl"), tampered, "utf8");
    await expect(verifyAudit(tamperDir)).rejects.toMatchObject({
      code: "PROTOCOL_INTEGRITY_ERROR",
    });
    await rm(tamperDir, { recursive: true, force: true });
  });

  it("9. --file 与 --stdin UTF-8 多行中文（含反引号/引号/$ 符号）正常透传，空 --stdin 立即报 EMPTY_INPUT（退出码 2）", async () => {
    const multiline = "第一行中文进度\n含反引号 `echo $HOME` 与 '单引号' 及 \"双引号\" 和 $VAR";

    // --file 透传
    const textFile = join(home, "comment-utf8.txt");
    await writeFile(textFile, multiline, "utf8");
    const byFilePreview = await runWriteCli(["comment", "task", "1001", "--file", textFile]);
    expect(byFilePreview.status).toBe(9);
    const filePayload = expectData(byFilePreview).payload as Record<string, unknown>;
    expect(filePayload.comment).toBe(multiline);

    // --stdin 透传
    const byStdinPreview = await runWriteCli(["comment", "task", "1001", "--stdin"], {
      input: multiline,
    });
    expect(byStdinPreview.status).toBe(9);
    const stdinData = expectData(byStdinPreview);
    const stdinPayload = stdinData.payload as Record<string, unknown>;
    expect(stdinPayload.comment).toBe(multiline);
    const digest = String(stdinData.plan_digest);
    const byStdinApply = await runWriteCli(
      ["comment", "task", "1001", "--stdin", "--apply", "--if-match", digest],
      { input: multiline },
    );
    expect(byStdinApply.status).toBe(0);
    const postedParams = new URLSearchParams(postLog.at(-1)?.body ?? "");
    expect(postedParams.get("comment")).toBe(multiline);

    // 非 TTY 空 --stdin 立即返回 EMPTY_INPUT (退出码 2)
    const emptyStdin = await runWriteCli(["comment", "task", "1001", "--stdin"], { input: "" });
    expect(emptyStdin.status).toBe(2);
    expect(expectError(emptyStdin).code).toBe("EMPTY_INPUT");

    // 互斥参数校验
    const conflict = await runWriteCli(["comment", "task", "1001", "--text", "a", "--stdin"], {
      input: "b",
    });
    expect(conflict.status).toBe(2);
    expect(expectError(conflict).code).toBe("INVALID_ARGUMENT");
  });

  it("10. 写频控触发 RATE_LIMITED（退出码 7）", async () => {
    await setPolicy(
      makePolicy({
        rate_limit: {
          min_interval_ms: 5000,
          max_writes_per_10min: 10,
          max_writes_per_day: 50,
          max_consecutive_auth_failures: 2,
        },
      }),
    );

    const p1 = await runWriteCli(["comment", "task", "1001", "--text", "频控第一次写入"]);
    expect(p1.status).toBe(9);
    const d1 = String(expectData(p1).plan_digest);
    const a1 = await runWriteCli([
      "comment",
      "task",
      "1001",
      "--text",
      "频控第一次写入",
      "--apply",
      "--if-match",
      d1,
    ]);
    expect(a1.status).toBe(0);

    // 紧接着发起第二次写入应立即命中 min_interval_ms 写频控
    const p2 = await runWriteCli(["comment", "task", "1001", "--text", "频控第二次写入"]);
    expect(p2.status).toBe(9);
    const d2 = String(expectData(p2).plan_digest);
    const a2 = await runWriteCli([
      "comment",
      "task",
      "1001",
      "--text",
      "频控第二次写入",
      "--apply",
      "--if-match",
      d2,
    ]);
    expect(a2.status).toBe(7);
    expect(expectError(a2).code).toBe("RATE_LIMITED");
  });

  it("11. -o text 可读文本输出、--help 退出码 0 与 bin/ztcli-write.mjs LF 入口合规", async () => {
    const binText = await readFile(resolve("apps/ztcli-write/bin/ztcli-write.mjs"), "utf8");
    expect(binText.includes("\r")).toBe(false);
    expect(binText).toBe('#!/usr/bin/env node\nimport "../dist/ztcli-write.mjs";\n');

    const help = spawnSync(process.execPath, [cli, "--help"], {
      cwd: home,
      windowsHide: true,
      encoding: "utf8",
      timeout: 10000,
    });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("comment");
    expect(help.stdout).toContain("task");
    expect(help.stdout).toContain("effort");
    expect(help.stdout).toContain("bug");

    const textPreview = await runWriteCli([
      "-o",
      "text",
      "comment",
      "task",
      "1001",
      "--text",
      "文本模式预演",
    ]);
    expect(textPreview.status).toBe(9);
    expect(textPreview.stdout).toContain("[预演待确认]");
    expect(textPreview.stdout).toContain("sha256:");
  });

  it("12. 写前自动刷新会话后 POST 携带新 sid，且 /user-deny 返退出码 4、5xx/429 返 retryable=false", async () => {
    // 准备预演摘要
    const preview = await runWriteCli(["comment", "task", "1001", "--text", "自动刷新提交测试"]);
    expect(preview.status).toBe(9);
    const digest = String(expectData(preview).plan_digest);

    // 模拟会话在服务端失效，本地凭据库保存密码，--apply 前置读触发自动刷新
    await seedSession("sid-expired-old", "demo-secret-pass");
    enforceSid = "sid-server-required";
    nextLoginSid = "sid-fresh-after-refresh";

    const applied = await runWriteCli([
      "comment",
      "task",
      "1001",
      "--text",
      "自动刷新提交测试",
      "--apply",
      "--if-match",
      digest,
    ]);
    expect(applied.status).toBe(0);
    expect((applied.json?.meta as Record<string, unknown>)?.session_refreshed).toBe(true);
    expect(postLog.at(-1)?.cookie).toBe("zentaosid=sid-fresh-after-refresh");

    // 恢复正常会话并测试 /user-deny 302 与脚本跳转均返回退出码 4 (FORBIDDEN)
    enforceSid = null;
    await seedSession();
    await resetWriteState();
    const denyPreview = await runWriteCli(["comment", "task", "1001", "--text", "权限拦截测试"]);
    expect(denyPreview.status).toBe(9);
    postFailureMode = "user_deny_302";
    const denyRes302 = await runWriteCli([
      "comment",
      "task",
      "1001",
      "--text",
      "权限拦截测试",
      "--apply",
      "--if-match",
      String(expectData(denyPreview).plan_digest),
    ]);
    expect(denyRes302.status).toBe(4);
    expect(expectError(denyRes302).code).toBe("FORBIDDEN");

    await resetWriteState();
    postFailureMode = "none";
    const denyPreview2 = await runWriteCli(["comment", "task", "1001", "--text", "脚本拦截测试"]);
    expect(denyPreview2.status).toBe(9);
    postFailureMode = "user_deny_script";
    const denyResScript = await runWriteCli([
      "comment",
      "task",
      "1001",
      "--text",
      "脚本拦截测试",
      "--apply",
      "--if-match",
      String(expectData(denyPreview2).plan_digest),
    ]);
    expect(denyResScript.status).toBe(4);
    expect(expectError(denyResScript).code).toBe("FORBIDDEN");

    // 写端 503 与 429 均严禁返回 retryable=true
    for (const mode of ["http_503", "http_429"] as const) {
      await resetWriteState();
      postFailureMode = "none";
      const p = await runWriteCli(["comment", "task", "1001", "--text", `测试 ${mode}`]);
      expect(p.status).toBe(9);
      postFailureMode = mode;
      const r = await runWriteCli([
        "comment",
        "task",
        "1001",
        "--text",
        `测试 ${mode}`,
        "--apply",
        "--if-match",
        String(expectData(p).plan_digest),
      ]);
      expect(r.status).toBe(7);
      expect(expectError(r).retryable).toBe(false);
    }
  });

  it("13. effort.add 传 id[]、--bug 免 --left、bug resolve 非 fixed 免 --resolved-build，策略前置拒写不落明文密钥，支持序号归档核验", async () => {
    // (a) task effort.add 携带 id[]
    const taskEffPreview = await runWriteCli([
      "effort",
      "add",
      "--task",
      "1001",
      "--hours",
      "1",
      "--left",
      "3",
      "--work",
      "任务工时行索引验证",
    ]);
    expect(taskEffPreview.status).toBe(9);
    const taskEffApply = await runWriteCli([
      "effort",
      "add",
      "--task",
      "1001",
      "--hours",
      "1",
      "--left",
      "3",
      "--work",
      "任务工时行索引验证",
      "--apply",
      "--if-match",
      String(expectData(taskEffPreview).plan_digest),
    ]);
    expect(taskEffApply.status).toBe(0);
    const taskEffParams = new URLSearchParams(postLog.at(-1)?.body ?? "");
    expect(taskEffParams.has("id[]")).toBe(true);

    // (b) bug effort.add 不传 --left 且 POST 不包含 left[]
    await resetWriteState();
    const bugEffPreview = await runWriteCli([
      "effort",
      "add",
      "--bug",
      "2001",
      "--hours",
      "1.5",
      "--work",
      "缺陷定位与日志分析",
    ]);
    expect(bugEffPreview.status).toBe(9);
    expect(expectData(bugEffPreview).side_effect_warnings).toEqual([]);
    const bugEffApply = await runWriteCli([
      "effort",
      "add",
      "--bug",
      "2001",
      "--hours",
      "1.5",
      "--work",
      "缺陷定位与日志分析",
      "--apply",
      "--if-match",
      String(expectData(bugEffPreview).plan_digest),
    ]);
    expect(bugEffApply.status).toBe(0);
    const bugEffParams = new URLSearchParams(postLog.at(-1)?.body ?? "");
    expect(bugEffParams.has("id[]")).toBe(true);
    expect(bugEffParams.has("left[]")).toBe(false);

    // (c) bug resolve 非 fixed（duplicate）无需传 --resolved-build
    await resetWriteState();
    const dupPreview = await runWriteCli([
      "bug",
      "resolve",
      "2001",
      "--resolution",
      "duplicate",
      "--duplicate-bug",
      "2002",
    ]);
    expect(dupPreview.status).toBe(9);
    const dupApply = await runWriteCli([
      "bug",
      "resolve",
      "2001",
      "--resolution",
      "duplicate",
      "--duplicate-bug",
      "2002",
      "--apply",
      "--if-match",
      String(expectData(dupPreview).plan_digest),
    ]);
    expect(dupApply.status).toBe(0);

    // (d) 策略前置拒绝（DLP 前）时 audit.jsonl 绝不记录明文密钥
    await rm(auditPath, { force: true });
    await setPolicy(makePolicy({ write_scope: { enabled: false } }));
    const leakSecret = `AKIA${"1122334455667788"}`;
    const denied = await runWriteCli([
      "comment",
      "task",
      "1001",
      "--text",
      `前置拒绝敏感测试 ${leakSecret}`,
    ]);
    expect(denied.status).toBe(4);
    expect(expectError(denied).code).toBe("POLICY_DENIED");
    const auditRaw = await readFile(auditPath, "utf8");
    expect(auditRaw).not.toContain(leakSecret);
    expect(auditRaw).toContain("策略拒绝");

    // (e) 预览 apply_command 对含 $ / 反引号 的行内文本不直接拼接原串，改为 --file <utf8-path>
    await setPolicy(makePolicy());
    const specialPreview = await runWriteCli([
      "comment",
      "task",
      "1001",
      "--text",
      "含元字符 $HOME 与 `cmd`",
    ]);
    expect(specialPreview.status).toBe(9);
    expect(String(expectData(specialPreview).apply_command)).toContain("--file <utf8-path>");
    expect(String(expectData(specialPreview).apply_command)).not.toContain("$HOME");

    // (f) audit-YYYYMM.jsonl + audit-YYYYMM-001.jsonl 同月二次轮转后追加新 audit.jsonl 并整链核验
    const archiveDir = await mkdtemp(join(home, "audit-seq-"));
    const canonical = (value: unknown): string => {
      if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
      if (value && typeof value === "object") {
        const rec = value as Record<string, unknown>;
        return `{${Object.keys(rec)
          .sort()
          .map((k) => `${JSON.stringify(k)}:${canonical(rec[k])}`)
          .join(",")}}`;
      }
      return JSON.stringify(value);
    };
    const prev0 = "0".repeat(64);
    const e1 = { event_id: "evt-arch-1", prev_hash: prev0, phase: "denied" };
    const h1 = createHash("sha256")
      .update(prev0 + canonical(e1))
      .digest("hex");
    const e2 = { event_id: "evt-arch-2", prev_hash: h1, phase: "post_commit" };
    const h2 = createHash("sha256")
      .update(h1 + canonical(e2))
      .digest("hex");
    await writeFile(
      join(archiveDir, "audit-202612.jsonl"),
      `${JSON.stringify({ ...e1, entry_hash: h1 })}\n`,
      "utf8",
    );
    await writeFile(
      join(archiveDir, "audit-202612-001.jsonl"),
      `${JSON.stringify({ ...e2, entry_hash: h2 })}\n`,
      "utf8",
    );
    const appended = await appendAuditLog(
      {
        phase: "post_commit",
        account: "demo",
        target: { origin: site, entity_type: "task", entity_id: 1001, action: "comment" },
        plan_digest: null,
        pre_state_hash: null,
        payload_summary: { bytes: 4, fields: ["comment"], redacted_preview: "test" },
        result: {
          ok: true,
          exit_code: 0,
          http_status: 200,
          readback_verified: true,
          error_code: null,
        },
      },
      archiveDir,
    );
    expect(appended.prev_hash).toBe(h2);
    const verifiedArchive = await verifyAudit(archiveDir);
    expect(verifiedArchive.status).toBe("verified");
    expect(verifiedArchive.files_checked).toBe(3);
    expect(verifiedArchive.entries).toBe(3);
    await rm(archiveDir, { recursive: true, force: true });
  });
});
