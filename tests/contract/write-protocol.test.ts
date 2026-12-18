import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, RequestListener, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { failure, metadata } from "@ztcli/cli-shared";
import { CliError } from "@ztcli/domain";
import { Reader } from "@ztcli/protocol-read";
import {
  compileMarkdownToSafeHtml,
  executeWrite,
  extractEntityIdFromUrl,
  inspectWriteResponse,
  prepareAttachments,
  resolveSafeEndpoint,
  sendWritePost,
  validateMailtoAccounts,
  type WriteCommandInput,
} from "@ztcli/protocol-write";
import { type Config, ConfigSchema } from "@ztcli/security";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createZenTaoMockServer, type ZenTaoMockServer } from "./helpers/zentao-mock-server.js";

const { testHome, capturedHandlers } = await vi.hoisted(async () => {
  const { mkdtemp: mkdtempHoisted } = await import("node:fs/promises");
  const { tmpdir: tmpdirHoisted } = await import("node:os");
  const { join: joinHoisted } = await import("node:path");
  return {
    testHome: await mkdtempHoisted(joinHoisted(tmpdirHoisted(), "ztcli-write-proto-home-")),
    capturedHandlers: [] as RequestListener[],
  };
});

vi.mock("node:os", async (original) => ({
  ...(await original<typeof import("node:os")>()),
  homedir: () => testHome,
}));

vi.mock("node:http", async (original) => {
  const real = await original<typeof import("node:http")>();
  return {
    ...real,
    createServer: (...args: unknown[]) => {
      const listener = args.find((arg) => typeof arg === "function") as RequestListener | undefined;
      if (listener) capturedHandlers.push(listener);
      return (real.createServer as (...a: unknown[]) => unknown)(...args);
    },
  };
});

const SITE = "https://zentao.example.invalid";
const ACCOUNT = "demo";
const SID = "sid-write-protocol-valid";
const SAMPLE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

async function dispatchInMemoryHttp(
  handler: RequestListener,
  url: URL,
  opts?: RequestInit,
): Promise<Response> {
  const reqInit: RequestInit = {
    method: opts?.method ?? "GET",
  };
  if (opts?.headers !== undefined) reqInit.headers = opts.headers;
  if (opts?.body !== undefined) reqInit.body = opts.body;
  const reqObj = new Request(url.href, reqInit);
  const bodyBuffer = reqObj.body ? Buffer.from(await reqObj.arrayBuffer()) : Buffer.alloc(0);
  const headers: Record<string, string> = {};
  reqObj.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });

  return await new Promise<Response>((resolveResponse, rejectResponse) => {
    let settled = false;
    const reqStream = Readable.from(bodyBuffer.length > 0 ? [bodyBuffer] : []) as IncomingMessage;
    reqStream.method = reqObj.method;
    reqStream.url = `${url.pathname}${url.search}`;
    reqStream.headers = headers;
    Object.defineProperty(reqStream, "socket", {
      value: {
        destroy: () => {
          if (!settled) {
            settled = true;
            rejectResponse(new TypeError("fetch failed"));
          }
        },
      },
      configurable: true,
    });

    const resHeaders = new Headers();
    const chunks: Buffer[] = [];
    const fakeRes = {
      statusCode: 200,
      setHeader(name: string, value: string | number | readonly string[]) {
        if (Array.isArray(value)) {
          resHeaders.delete(name);
          for (const item of value) resHeaders.append(name, String(item));
        } else {
          resHeaders.set(name, String(value));
        }
        return fakeRes;
      },
      writeHead(
        status: number,
        extraHeaders?: Record<string, string | number | readonly string[]>,
      ) {
        fakeRes.statusCode = status;
        if (extraHeaders) {
          for (const [k, v] of Object.entries(extraHeaders)) {
            fakeRes.setHeader(k, v);
          }
        }
        return fakeRes;
      },
      write(chunk: string | Uint8Array) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        return true;
      },
      end(chunk?: string | Uint8Array) {
        if (chunk !== undefined) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        if (!settled) {
          settled = true;
          const payload = Buffer.concat(chunks);
          const status = fakeRes.statusCode;
          const noBodyStatus = status === 204 || status === 304;
          resolveResponse(
            new Response(noBodyStatus ? null : payload, {
              status,
              headers: resHeaders,
            }),
          );
        }
        return fakeRes;
      },
    };

    handler(reqStream, fakeRes as unknown as ServerResponse);
  });
}

function makeConfig(overrides?: Partial<Config>): Config {
  return ConfigSchema.parse({
    base_url: SITE,
    default_account: ACCOUNT,
    allow_write: true,
    allowed_products: [],
    allowed_projects: [],
    allow_insecure_tls: false,
    ...overrides,
  });
}

let mock: ZenTaoMockServer;
let mockHandler: RequestListener;
let workspaceDir: string;
let fetchOverride:
  | ((url: URL, opts?: RequestInit) => Promise<Response | null> | Response | null)
  | null = null;
const activeReaders: Reader[] = [];

function createReader(config: Config): Reader {
  const reader = new Reader(config, SID);
  activeReaders.push(reader);
  return reader;
}

async function runWrite(
  config: Config,
  input: WriteCommandInput,
  options?: { dryRun?: boolean; reader?: Reader; workspaceDir?: string },
) {
  const reader = options?.reader ?? createReader(config);
  return executeWrite(config, ACCOUNT, () => SID, reader, input, {
    dryRun: options?.dryRun,
    workspaceDir: options?.workspaceDir ?? workspaceDir,
  });
}

async function expectCliError(promise: Promise<unknown>, expectedCode: string): Promise<CliError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(CliError);
    expect((error as CliError).code).toBe(expectedCode);
    return error as CliError;
  }
  throw new Error(`预期抛出 CliError(${expectedCode})，但实际执行成功`);
}

beforeAll(async () => {
  mock = createZenTaoMockServer({ profile: "biz413" });
  const handler = capturedHandlers.at(-1);
  if (!handler) throw new Error("未能捕获 ZenTaoMockServer 请求处理器");
  mockHandler = handler;

  workspaceDir = await mkdtemp(join(tmpdir(), "ztcli-write-proto-ws-"));

  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(rawUrl);
    if (fetchOverride) {
      const overridden = await fetchOverride(url, init);
      if (overridden) return overridden;
    }
    return dispatchInMemoryHttp(mockHandler, url, init);
  });
});

afterAll(async () => {
  vi.unstubAllGlobals();
  while (activeReaders.length > 0) {
    await activeReaders.pop()?.close();
  }
  await rm(testHome, { recursive: true, force: true });
  await rm(workspaceDir, { recursive: true, force: true });
});

beforeEach(async () => {
  fetchOverride = null;
  mock.reset({ profile: "biz413" });
  await mkdir(join(testHome, ".config", "ztcli"), { recursive: true, mode: 0o700 });
});

afterEach(async () => {
  fetchOverride = null;
  while (activeReaders.length > 0) {
    await activeReaders.pop()?.close();
  }
});

describe("单步直写、--dry-run 预检与最小配置守卫", () => {
  it("支持 --dry-run 仅预检返回 payload 且零写 POST，默认单步直写成功且复用同一 Reader", async () => {
    mock.reset({ profile: "oss125" });
    const config = makeConfig();
    const sharedReader = createReader(config);

    const preview = await runWrite(
      config,
      {
        action: "comment",
        entity_type: "task",
        entity_id: 1001,
        comment: "演练预览评论",
      },
      { dryRun: true, reader: sharedReader },
    );

    expect(preview.dry_run).toBe(true);
    expect(preview.http_status).toBeNull();
    expect(preview.endpoint).toBe("/action-comment-task-1001.json");
    expect(preview.payload).toMatchObject({ comment: "演练预览评论" });
    expect(mock.postLog.length).toBe(0);

    // 未配置产品/项目白名单时，comment 跳过冗余 detail GET，仅做 1 次 view 表单探测
    const detailGets = mock.getLog.filter((g) => g.pathname === "/task-view-1001.json");
    expect(detailGets.length).toBe(0);

    mock.clearLogs();
    const applied = await runWrite(
      config,
      {
        action: "comment",
        entity_type: "task",
        entity_id: 1001,
        comment: "单步直写评论",
      },
      { reader: sharedReader },
    );

    expect(applied.dry_run).toBe(false);
    expect(applied.http_status).toBe(200);
    expect(mock.postLog.length).toBe(1);
    expect(mock.getLog.filter((g) => g.pathname === "/task-view-1001.json").length).toBe(0);
    expect(mock.getState().actions.some((a) => a.comment === "单步直写评论")).toBe(true);
  });

  it("allow_write=false 拦截所有写操作且不发任何写 POST", async () => {
    const config = makeConfig({ allow_write: false });

    await expectCliError(
      runWrite(config, {
        action: "comment",
        entity_type: "task",
        entity_id: 1001,
        comment: "应被总开关阻止",
      }),
      "POLICY_DENIED",
    );

    await expectCliError(
      runWrite(
        config,
        {
          action: "task.create",
          entity_type: "task",
          project_id: 11,
          name: "被禁止的新建任务",
        },
        { dryRun: true },
      ),
      "POLICY_DENIED",
    );

    expect(mock.postLog.length).toBe(0);
  });

  it.each(["task", "bug", "story"] as const)(
    "限制写入范围时无法核实 %s 主归属即停止",
    async (kind) => {
      const config = makeConfig({ allowed_projects: [11], allowed_products: [8] });
      const input = {
        action: "comment",
        entity_type: kind,
        entity_id: 9,
        comment: "核对",
      } as const;
      fetchOverride = (url) =>
        url.pathname.endsWith(".json")
          ? Response.json({
              status: "success",
              data: { [kind]: { id: 9, ...(kind === "task" ? { product: 8 } : { project: 11 }) } },
            })
          : null;
      for (const dryRun of [true, false]) {
        await expectCliError(runWrite(config, input, { dryRun }), "POLICY_DENIED");
      }
      expect(mock.postLog).toHaveLength(0);
    },
  );

  it("默认不限归属与频率，允许连续写入他人单据与跨项目单据；配置白名单后精确拦截越界目标", async () => {
    const openConfig = makeConfig();

    // 连续零间隔操作他人名下任务 #9002、他人创建缺陷 #2002 和项目 99 的任务 #9001
    const r1 = await runWrite(openConfig, {
      action: "task.assign",
      entity_type: "task",
      entity_id: 9002,
      assigned_to: "demo",
      comment: "协助转派他人任务",
    });
    const r2 = await runWrite(openConfig, {
      action: "bug.close",
      entity_type: "bug",
      entity_id: 2002,
      comment: "协助关闭测试人员创建的缺陷",
    });
    const r3 = await runWrite(openConfig, {
      action: "task.start",
      entity_type: "task",
      entity_id: 9001,
      left: 2,
    });

    expect(r1.http_status).toBe(200);
    expect(r2.http_status).toBe(200);
    expect(r3.http_status).toBe(200);
    expect(mock.postLog.length).toBe(3);

    // 配置非空白名单后拦截越界目标
    mock.reset({ profile: "biz413" });
    const scopedConfig = makeConfig({ allowed_products: [8], allowed_projects: [11] });

    await expectCliError(
      runWrite(scopedConfig, {
        action: "task.start",
        entity_type: "task",
        entity_id: 9001,
        left: 2,
      }),
      "POLICY_DENIED",
    );

    await expectCliError(
      runWrite(scopedConfig, {
        action: "bug.edit",
        entity_type: "bug",
        entity_id: 2001,
        project_id: 99,
      }),
      "POLICY_DENIED",
    );

    await expectCliError(
      runWrite(scopedConfig, {
        action: "bug.create",
        entity_type: "bug",
        product_id: 99,
        title: "越界产品缺陷",
        opened_build: ["trunk"],
      }),
      "POLICY_DENIED",
    );

    await expectCliError(
      runWrite(scopedConfig, {
        action: "task.create",
        entity_type: "task",
        project_id: 99,
        name: "越界项目任务",
      }),
      "POLICY_DENIED",
    );

    expect(mock.postLog.length).toBe(0);
  });
});

describe("任务、工时、缺陷与需求全写动作协议覆盖", () => {
  it("完成任务和解决缺陷时拒绝表单选项之外的指派人", async () => {
    for (const input of [
      { action: "task.finish", entity_type: "task", entity_id: 1002, current_consumed: 1 },
      {
        action: "bug.resolve",
        entity_type: "bug",
        entity_id: 2001,
        resolution: "fixed",
        resolved_build: "12",
      },
    ] as const) {
      await expectCliError(
        runWrite(makeConfig(), { ...input, assigned_to: "unknown_user" }),
        "VALIDATION_ERROR",
      );
    }
    expect(mock.postLog).toHaveLength(0);
  });

  it("无法确认父任务状态时不提交拆分", async () => {
    mock.mutateTask(1001, { status: "" });
    await expectCliError(
      runWrite(makeConfig(), {
        action: "task.batchCreate",
        entity_type: "task",
        parent_id: 1001,
        items: [{ name: "状态校验" }],
      }),
      "STATE_CONFLICT",
    );
    expect(mock.postLog).toHaveLength(0);
  });

  it("覆盖 task 完整流转与工时登记（start / effort.add / pause / restart / finish / close / activate / cancel）", async () => {
    const config = makeConfig();

    const started = await runWrite(config, {
      action: "task.start",
      entity_type: "task",
      entity_id: 1001,
      left: 4,
      comment: "启动联调",
    });
    expect(started.http_status).toBe(200);
    expect(mock.getState().tasks[1001]?.status).toBe("doing");

    const effort = await runWrite(config, {
      action: "effort.add",
      entity_type: "task",
      entity_id: 1001,
      hours: 1.5,
      left: 2.5,
      date: "2026-12-15",
      work: "完成核心接口联调",
    });
    expect(effort.http_status).toBe(200);
    expect(mock.getState().efforts.some((e) => e.work === "完成核心接口联调")).toBe(true);

    await runWrite(config, {
      action: "task.pause",
      entity_type: "task",
      entity_id: 1001,
      comment: "等待下游发布",
    });
    expect(mock.getState().tasks[1001]?.status).toBe("pause");

    await runWrite(config, {
      action: "task.restart",
      entity_type: "task",
      entity_id: 1001,
      left: 2,
      comment: "继续联调",
    });
    expect(mock.getState().tasks[1001]?.status).toBe("doing");

    await runWrite(config, {
      action: "task.finish",
      entity_type: "task",
      entity_id: 1001,
      current_consumed: 2,
      assigned_to: "leader",
      comment: "开发完成",
    });
    expect(mock.getState().tasks[1001]?.status).toBe("done");

    await runWrite(config, {
      action: "task.close",
      entity_type: "task",
      entity_id: 1001,
      comment: "验收关闭",
    });
    expect(mock.getState().tasks[1001]?.status).toBe("closed");

    await runWrite(config, {
      action: "task.activate",
      entity_type: "task",
      entity_id: 1001,
      left: 1,
      comment: "补充回归用例",
    });
    expect(mock.getState().tasks[1001]?.status).toBe("doing");

    await runWrite(config, {
      action: "task.cancel",
      entity_type: "task",
      entity_id: 1001,
      comment: "需求变更取消",
    });
    expect(mock.getState().tasks[1001]?.status).toBe("cancel");
  });

  it("开源版 oss125 下 effort.add 提示改用 task.estimate，且 task.estimate 正常提交", async () => {
    mock.reset({ profile: "oss125" });
    const config = makeConfig();

    const err = await expectCliError(
      runWrite(config, {
        action: "effort.add",
        entity_type: "task",
        entity_id: 1002,
        hours: 1,
        left: 5,
        date: "2026-12-15",
        work: "记录日志工时",
      }),
      "CAPABILITY_UNSUPPORTED",
    );
    expect(err.details.suggested_action).toBe("task.estimate");

    const est = await runWrite(config, {
      action: "task.estimate",
      entity_type: "task",
      entity_id: 1002,
      hours: 1,
      left: 5,
      date: "2026-12-15",
      work: "开源版工时登记",
    });
    expect(est.http_status).toBe(200);
    expect(mock.getState().tasks[1002]?.consumed).toBe(3);
  });

  it("覆盖 bug 全生命周期（confirm / assign / resolve / close / activate）", async () => {
    const config = makeConfig();

    await runWrite(config, {
      action: "bug.confirm",
      entity_type: "bug",
      entity_id: 2001,
      pri: 1,
      comment: "已复现确认",
    });
    expect(mock.getState().bugs[2001]?.confirmed).toBe(true);

    await runWrite(config, {
      action: "bug.assign",
      entity_type: "bug",
      entity_id: 2001,
      assigned_to: "dev2",
      comment: "转给协作开发",
    });
    expect(mock.getState().bugs[2001]?.assignedTo).toBe("dev2");

    await runWrite(config, {
      action: "bug.resolve",
      entity_type: "bug",
      entity_id: 2001,
      resolution: "fixed",
      resolved_build: "12",
      assigned_to: "qa1",
      comment: "已修复并发覆写",
    });
    expect(mock.getState().bugs[2001]?.status).toBe("resolved");

    await runWrite(config, {
      action: "bug.close",
      entity_type: "bug",
      entity_id: 2001,
      comment: "回归通过关闭",
    });
    expect(mock.getState().bugs[2001]?.status).toBe("closed");

    await runWrite(config, {
      action: "bug.activate",
      entity_type: "bug",
      entity_id: 2001,
      assigned_to: "demo",
      comment: "压测再次复现",
    });
    expect(mock.getState().bugs[2001]?.status).toBe("active");
    expect(mock.getState().bugs[2001]?.activatedCount).toBe(1);
  });

  it("覆盖 bug.create（--from-task 继承与列表回查补拿 ID）、task.create（--from-bug）与无上限 task.batchCreate", async () => {
    const config = makeConfig();

    // 创建结果跳回浏览页时从本人新建列表识别编号。
    mock.setRouteResponseMode(/^\/bug-create/, "browse_redirect_without_id", { once: true });
    const createdBug = await runWrite(config, {
      action: "bug.create",
      entity_type: "bug",
      from_task: 1001,
      title: "继承任务上下文的缺陷",
      opened_build: ["trunk"],
      steps: "1. 触发并发\n2. 观察日志",
    });
    expect(createdBug.created_id).toBeTypeOf("number");
    expect(createdBug.inferred_fields?.product_id).toContain("#1001");
    expect(mock.getState().bugs[createdBug.created_id as number]?.task).toBe(1001);

    const createdTask = await runWrite(config, {
      action: "task.create",
      entity_type: "task",
      from_bug: 2001,
      name: "修复并发覆盖问题任务",
      estimate: 4,
    });
    expect(createdTask.created_id).toBeTypeOf("number");
    expect(mock.getState().tasks[createdTask.created_id as number]?.fromBug).toBe(2001);

    // 批量创建 12 条（不再受旧 batch_limit=5/10 限制）
    const manyItems = Array.from({ length: 12 }, (_, idx) => ({
      name: `子任务-${idx + 1}`,
      type: "devel",
      estimate: 1,
      assigned_to: "demo",
    }));
    const batch = await runWrite(config, {
      action: "task.batchCreate",
      entity_type: "task",
      parent_id: 1001,
      items: manyItems,
    });
    expect(batch.http_status).toBe(200);
    expect(batch.created_ids?.length).toBe(12);

    // 多人协作任务仍触发领域状态冲突
    await expectCliError(
      runWrite(config, {
        action: "task.batchCreate",
        entity_type: "task",
        parent_id: 1007,
        items: [{ name: "非法拆分" }],
      }),
      "STATE_CONFLICT",
    );
  });

  it("需求指派和激活不提交禁用的控件或候选项", async () => {
    fetchOverride = (url) => {
      if (url.pathname.endsWith("/story-assignTo-3001.html")) {
        return new Response(`<form id="ajaxForm">
          <input type="hidden" name="status" value="active" />
          <select name="assignedTo" disabled><option value="qa1">测试</option></select>
        </form>`);
      }
      if (url.pathname.endsWith("/story-activate-3001.html")) {
        return new Response(`<form id="ajaxForm">
          <select name="assignedTo"><option value="qa1">测试</option></select>
          <select name="status"><option value="active" disabled>激活</option></select>
        </form>`);
      }
      return null;
    };
    const target = { entity_type: "story", entity_id: 3001, assigned_to: "qa1" } as const;
    await expectCliError(
      runWrite(makeConfig(), { ...target, action: "story.assign" }),
      "VALIDATION_ERROR",
    );
    mock.mutateStory(3001, { status: "closed" });
    await expectCliError(
      runWrite(makeConfig(), { ...target, action: "story.activate" }),
      "VALIDATION_ERROR",
    );
    expect(mock.postLog).toHaveLength(0);
  });

  it("覆盖 story 全生命周期，支持 story.create 与 story.change 的 need_not_review", async () => {
    const config = makeConfig();

    const draftStory = await runWrite(config, {
      action: "story.create",
      entity_type: "story",
      product_id: 8,
      title: "普通草稿需求",
      spec: "支持导出 CSV 报表",
    });
    expect(draftStory.created_id).toBeTypeOf("number");
    expect(mock.getState().stories[draftStory.created_id as number]?.status).toBe("draft");

    const activeStory = await runWrite(config, {
      action: "story.create",
      entity_type: "story",
      product_id: 8,
      title: "免评审直达激活需求",
      spec: "紧急配置开关",
      need_not_review: true,
    });
    expect(activeStory.created_id).toBeTypeOf("number");
    expect(mock.getState().stories[activeStory.created_id as number]?.status).toBe("active");

    await runWrite(config, {
      action: "story.change",
      entity_type: "story",
      entity_id: 3001,
      spec: "追加异常补偿重试次数说明",
      spec_mode: "append",
      need_not_review: true,
    });
    expect(mock.getState().stories[3001]?.version).toBe(3);
    expect(mock.getState().stories[3001]?.status).toBe("active");

    await runWrite(config, {
      action: "story.review",
      entity_type: "story",
      entity_id: 3002,
      result: "pass",
      comment: "评审通过",
    });
    expect(mock.getState().stories[3002]?.status).toBe("active");

    await runWrite(config, {
      action: "story.close",
      entity_type: "story",
      entity_id: 3002,
      closed_reason: "done",
      comment: "已完成关闭",
    });
    expect(mock.getState().stories[3002]?.status).toBe("closed");
  });
});

describe("创建后的编号识别与批量行匹配", () => {
  const create = {
    action: "task.create",
    entity_type: "task",
    project_id: 11,
    name: "校验新建编号",
  } as const;

  it("12.5.3 浏览页跳转后，数字键列表中存在同名旧需求时只返回本次新增编号", async () => {
    mock.reset({ profile: "oss125" });
    const title = "同名需求";
    mock.mutateStory(3002, { title });
    const result = await runWrite(makeConfig(), {
      action: "story.create",
      entity_type: "story",
      product_id: 8,
      title,
      spec: "本次新建的需求描述",
    });
    expect(result.created_id).not.toBe(3002);
    expect(mock.getState().stories[result.created_id as number]?.spec).toContain("本次新建");
  });

  it.each(["http_302", "ajax_json"] as const)(
    "创建响应指向旧单或与新编号冲突时不采信跳转（%s）",
    async (mode) => {
      mock.mutateTask(1003, { name: create.name });
      mock.setRouteResponseMode(/^\/task-create-/, mode, {
        redirectLocation: "/task-view-1003.html",
      });
      const error = await expectCliError(runWrite(makeConfig(), create), "WRITE_RESULT_UNKNOWN");
      expect(error.exitCode).toBe(8);
      expect(mock.postLog).toHaveLength(1);
    },
  );

  it.each(["拒绝访问", "未找到新单"])("创建缺号且回查%s时结果未知，不重发", async (failure) => {
    mock.reset({ profile: "oss125" });
    fetchOverride = (url) => {
      if (!mock.postLog.length || !url.pathname.startsWith("/my-task-")) return null;
      return failure === "拒绝访问"
        ? new Response(null, { status: 403 })
        : Response.json({ status: "success", data: { tasks: [] } });
    };
    await expectCliError(runWrite(makeConfig(), create), "WRITE_RESULT_UNKNOWN");
    expect(mock.postLog).toHaveLength(1);
  });

  it("提交前无法读取本人创建列表时不发送创建请求", async () => {
    fetchOverride = (url) =>
      url.pathname.startsWith("/my-task-") ? new Response(null, { status: 403 }) : null;
    await expectCliError(runWrite(makeConfig(), create), "FORBIDDEN");
    expect(mock.postLog).toHaveLength(0);
  });

  it.each([
    { tasks: [{ id: 1 }], pager: { pageID: 2, recTotal: 2 } },
    { tasks: [], pager: { pageID: 1, recTotal: 2 } },
    { tasks: [], pager: { pageID: 1, pageTotal: 2 } },
  ])("本人创建列表首页与分页信息矛盾时拒绝提交（%o）", async (data) => {
    fetchOverride = (url) =>
      url.pathname.startsWith("/my-task-") ? Response.json({ status: "success", data }) : null;
    await expectCliError(runWrite(makeConfig(), create), "PROTOCOL_INTEGRITY_ERROR");
    expect(mock.postLog).toHaveLength(0);
  });

  it("创建回查遇到缺页时不采信已找到的同名单据", async () => {
    fetchOverride = (url) => {
      if (!url.pathname.startsWith("/my-task-")) return null;
      if (!mock.postLog.length) return Response.json({ status: "success", data: { tasks: [] } });
      const pageID = Number(url.pathname.match(/-(\d+)\.json$/)?.[1]);
      const tasks =
        pageID === 1 ? [{ id: 2, name: create.name, project: 11, openedBy: ACCOUNT }] : [];
      return Response.json({
        status: "success",
        data: { tasks, pager: { pageID, recTotal: 2, recPerPage: 1 } },
      });
    };
    mock.setRouteResponseMode(/^\/task-create-/, "browse_redirect_without_id", {
      redirectLocation: "/project-task-11.html",
    });
    await expectCliError(runWrite(makeConfig(), create), "WRITE_RESULT_UNKNOWN");
    expect(mock.postLog).toHaveLength(1);
  });

  it("两个项目均允许写入时仍拒绝跨项目拆分父任务", async () => {
    await expectCliError(
      runWrite(makeConfig({ allowed_projects: [11, 22] }), {
        action: "task.batchCreate",
        entity_type: "task",
        parent_id: 1001,
        project_id: 22,
        items: [{ name: "跨项目拆分" }],
      }),
      "VALIDATION_ERROR",
    );
    expect(mock.postLog).toHaveLength(0);
  });

  it.each([23, 101])("平级批量创建 %i 行时按输入顺序返回全部编号", async (length) => {
    mock.reset({ profile: "oss125" });
    mock.setRouteResponseMode(/^\/task-batchCreate/, "browse_redirect_without_id", {
      redirectLocation: "/project-story-11.json",
      once: true,
    });
    const items = Array.from({ length }, (_, i) => ({
      name: `批量任务-${i}`,
      estimate: i + 1,
    }));
    const result = await runWrite(makeConfig(), {
      action: "task.batchCreate",
      entity_type: "task",
      project_id: 11,
      items,
    });
    const { tasks } = mock.getState();
    expect(result.created_ids?.map((id) => tasks[id]?.name)).toEqual(
      items.map((item) => item.name),
    );
  });

  it.each([2, 20])("创建后同账号新增其他任务，按服务端每页 %i 条继续回查", async (pageSize) => {
    let submitted = false;
    fetchOverride = (url, init) => {
      if (init?.method === "POST") {
        submitted = true;
        return Response.json({ result: "success", locate: "/project-task-11.html" });
      }
      if (!url.pathname.startsWith("/my-task-")) return null;
      if (!submitted) return Response.json({ status: "success", data: { tasks: [{ id: 1 }] } });
      const pageID = Number(url.pathname.match(/-(\d+)\.json$/)?.[1]);
      const tasks =
        pageID === 1
          ? Array.from({ length: pageSize }, (_, i) => ({ id: pageSize + 2 - i, name: "同时创建" }))
          : [{ id: 2, name: create.name, project: 11, openedBy: ACCOUNT }, { id: 1 }];
      return Response.json({
        status: "success",
        data: { tasks, pager: { recPerPage: pageSize, recTotal: pageSize + 2, pageID } },
      });
    };
    const result = await runWrite(makeConfig(), create);
    expect(result.created_id).toBe(2);
  });

  it("提示批量同名风险，服务端允许创建时按指派人和预计工时核对编号", async () => {
    const result = await runWrite(makeConfig(), {
      action: "task.batchCreate",
      entity_type: "task",
      project_id: 11,
      items: [
        { name: "分工", estimate: 2 },
        { name: "分工", assigned_to: "demo", estimate: 2 },
        { name: "分工", assigned_to: "leader", estimate: 2 },
        { name: "分工", assigned_to: "demo", estimate: 3 },
      ],
    });
    const { tasks } = mock.getState();
    expect(result.warnings.some((warning) => warning.includes("同名"))).toBe(true);
    expect(result.created_ids?.map((id) => [tasks[id]?.assignedTo, tasks[id]?.estimate])).toEqual([
      ["", 2],
      ["demo", 2],
      ["leader", 2],
      ["demo", 3],
    ]);
  });

  it("批量去重只落库一行时，不能用已有同名任务补齐结果", async () => {
    mock.reset({ profile: "oss125" });
    mock.mutateTask(1003, { name: "已有任务", story: 0, estimate: 0, consumed: 0 });
    fetchOverride = (url, init) => {
      if (init?.method !== "POST" || typeof init.body !== "string") return null;
      // 模拟开源版对短期内同名任务去重，仍返回成功并跳转到列表。
      const fields = new URLSearchParams(init.body);
      fields.delete("name[1]");
      return dispatchInMemoryHttp(mockHandler, url, { ...init, body: fields.toString() });
    };
    await expectCliError(
      runWrite(makeConfig(), {
        action: "task.batchCreate",
        entity_type: "task",
        project_id: 11,
        items: [{ name: "新任务" }, { name: "已有任务" }],
      }),
      "WRITE_RESULT_UNKNOWN",
    );
    expect(mock.postLog).toHaveLength(1);
  });

  it("首次拆分有消耗的父任务时，不把服务端自动克隆的任务算作用户创建行", async () => {
    mock.reset({ profile: "oss125" });
    mock.mutateTask(1001, { openedBy: ACCOUNT });
    const result = await runWrite(makeConfig(), {
      action: "task.batchCreate",
      entity_type: "task",
      parent_id: 1001,
      items: [
        { name: "后端", estimate: 4 },
        { name: "前端", estimate: 2 },
      ],
    });
    const { tasks } = mock.getState();
    expect(result.created_ids?.map((id) => tasks[id]?.name)).toEqual(["后端", "前端"]);
  });
});

describe("任务排期校验", () => {
  it("创建允许闰日同日起止，拒绝无效日期和反向排期，批量错误标明行号", async () => {
    const config = makeConfig();
    const create = {
      action: "task.create",
      entity_type: "task",
      project_id: 11,
      name: "闰日排期",
      est_started: "2028-02-29",
    } as const;
    const sameDay = await runWrite(config, { ...create, deadline: "2028-02-29" }, { dryRun: true });
    expect(sameDay.payload).toMatchObject({ estStarted: "2028-02-29", deadline: "2028-02-29" });
    for (const deadline of ["2028-02-28", "2029-02-29"]) {
      await expectCliError(runWrite(config, { ...create, deadline }), "VALIDATION_ERROR");
    }
    const error = await expectCliError(
      runWrite(config, {
        action: "task.batchCreate",
        entity_type: "task",
        project_id: 11,
        items: [
          { name: "正常" },
          { name: "异常", est_started: "2026-12-16", deadline: "2026-12-15" },
        ],
      }),
      "VALIDATION_ERROR",
    );
    expect(error.message).toContain("第 2 条");
    expect(mock.postLog).toHaveLength(0);
  });

  it("编辑只改一端时按已有表单日期校验，允许清空日期", async () => {
    const config = makeConfig();
    const edit = { action: "task.edit", entity_type: "task", entity_id: 1001 } as const;
    for (const change of [
      { est_started: "2026-12-31" },
      { deadline: "2026-12-14" },
      { extra_fields: { deadline: "2026-12-14" } },
    ]) {
      await expectCliError(runWrite(config, { ...edit, ...change }), "VALIDATION_ERROR");
    }
    const preview = await runWrite(config, { ...edit, deadline: "" }, { dryRun: true });
    expect(preview.payload).toMatchObject({ estStarted: "2026-12-15", deadline: "" });
    expect(mock.postLog).toHaveLength(0);
  });
});

describe("表单基线合并、富文本安全编译与扩展字段收口", () => {
  it("任务指派不允许写入已禁用的指派人控件", async () => {
    fetchOverride = (url) =>
      url.pathname.endsWith(".html")
        ? new Response(
            '<form><select name="assignedTo" disabled><option value="dev2">开发</option></select></form>',
          )
        : null;
    await expectCliError(
      runWrite(makeConfig(), {
        action: "task.assign",
        entity_type: "task",
        entity_id: 1001,
        assigned_to: "dev2",
      }),
      "VALIDATION_ERROR",
    );
    expect(mock.postLog).toHaveLength(0);
  });

  it("修改其他字段时保留禁用的已选项，不能重新选择失效值或写入禁用控件", async () => {
    fetchOverride = (url) =>
      url.pathname.endsWith(".html")
        ? new Response(`<form>
      <input name="pri" value="2">
      <input name="estimate" value="3" disabled>
      <select name="assignedTo">
        <option value="">未指派</option>
        <option value="former" selected disabled>已离职</option>
      </select>
      <select name="mailto[]" multiple>
        <optgroup disabled><option value="old" selected>历史成员</option></optgroup>
        <option value="leader" selected>负责人</option>
      </select>
    </form>`)
        : null;
    const edit = { action: "task.edit", entity_type: "task", entity_id: 1001 } as const;
    const preview = await runWrite(makeConfig(), { ...edit, pri: 1 }, { dryRun: true });
    expect(preview.payload).toMatchObject({ assignedTo: "former", "mailto[]": ["old", "leader"] });
    expect(preview.payload).not.toHaveProperty("estimate");
    for (const change of [{ assigned_to: "former" }, { estimate: 1 }]) {
      await expectCliError(runWrite(makeConfig(), { ...edit, ...change }), "VALIDATION_ERROR");
    }
    expect(mock.postLog).toHaveLength(0);
  });

  it.each([
    ["desc", { action: "task.edit", entity_type: "task", entity_id: 1002, pri: 3 }],
    ["steps", { action: "bug.edit", entity_type: "bug", entity_id: 2001, pri: 3 }],
    ["spec", { action: "story.change", entity_type: "story", entity_id: 3001, title: "改标题" }],
    ["verify", { action: "story.change", entity_type: "story", entity_id: 3001, title: "改标题" }],
  ] as const)("编辑 %s 时区分不可用、空值和已有正文，预检与请求一致", async (field, input) => {
    const config = makeConfig();
    let control = "";
    const posts: URLSearchParams[] = [];
    fetchOverride = (url, init) => {
      if (init?.method === "POST") {
        posts.push(new URLSearchParams(String(init.body)));
        return Response.json({ result: "success" });
      }
      if (!url.pathname.endsWith(".html")) return null;
      return new Response(
        `<form method="post"><input name="title" value="原题"><input name="pri" value="1">${control}</form>`,
      );
    };

    const edit = { ...input, [field]: "补充内容" };
    for (const state of ["missing", "disabled", "readonly"]) {
      control = state === "missing" ? "" : `<textarea name="${field}" ${state}>原文</textarea>`;
      const preview = await runWrite(config, input, { dryRun: true });
      expect(preview.payload).not.toHaveProperty(field);
      expect(preview.field_diffs?.some((item) => item.field === field)).toBe(false);
      await runWrite(config, input);
      expect(posts.at(-1)?.has(field)).toBe(false);
      const error = await expectCliError(
        runWrite(config, edit, { dryRun: true }),
        "VALIDATION_ERROR",
      );
      expect(error.details.field).toBe(field);
    }

    for (const original of ["", "<p>原文</p>"]) {
      control = `<textarea name="${field}">${original}</textarea>`;
      const preview = await runWrite(config, input, { dryRun: true });
      expect(preview.payload?.[field]).toBe(original);
      await runWrite(config, edit);
      const value = posts.at(-1)?.get(field);
      expect(value).toContain("补充内容");
      if (original) expect(value).toContain(original);
    }
    expect(posts).toHaveLength(5);
  });

  it("task.edit / bug.edit 自动保留既有表单基线与复杂富文本，并支持 append 与 replace", async () => {
    const config = makeConfig();

    const appended = await runWrite(config, {
      action: "task.edit",
      entity_type: "task",
      entity_id: 1002,
      desc: "补充说明：参考内网地址 [Jenkins](http://jenkins.internal/job/1)",
      desc_mode: "append",
    });
    expect(appended.http_status).toBe(200);
    const descAfterAppend = mock.getState().tasks[1002]?.desc ?? "";
    expect(descAfterAppend).toContain("{101.png}");
    expect(descAfterAppend).toContain("<table");
    expect(descAfterAppend).toContain('<a href="http://jenkins.internal/job/1">Jenkins</a>');
    // 未修改的结构化字段保留原值不被清空
    expect(mock.getState().tasks[1002]?.estimate).toBe(8);
    expect(mock.getState().tasks[1002]?.deadline).toBe("2026-12-28");

    const replaced = await runWrite(config, {
      action: "bug.edit",
      entity_type: "bug",
      entity_id: 2001,
      steps: "新的重现步骤，含代码 `<script>alert(1)</script>`",
      steps_mode: "replace",
    });
    expect(replaced.http_status).toBe(200);
    expect(replaced.warnings.some((w) => w.includes("replace"))).toBe(true);
    const stepsAfter = mock.getState().bugs[2001]?.steps ?? "";
    expect(stepsAfter).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(stepsAfter).not.toContain("<script>");

    // extra_fields 禁止修改受保护系统字段或富文本敏感字段
    await expectCliError(
      runWrite(config, {
        action: "task.edit",
        entity_type: "task",
        entity_id: 1002,
        extra_fields: { status: "closed" },
      }),
      "POLICY_DENIED",
    );
    await expectCliError(
      runWrite(config, {
        action: "task.edit",
        entity_type: "task",
        entity_id: 1002,
        extra_fields: { desc: "<b>bypass</b>" },
      }),
      "POLICY_DENIED",
    );
  });

  it("行内代码、缩进代码和转义示例不触发图片上传", () => {
    const images = new Map<string, string>();
    const html = compileMarkdownToSafeHtml(
      [
        "``含 ` 和 ![示例](inline.png)``",
        "    ![示例](indent.png)",
        "\t![示例](tab.png)",
        "\\![示例](quoted.png) ![截图](real.png)",
      ].join("\n"),
      images,
    );
    expect([...images.keys()]).toEqual(["real.png"]);
    expect(html).toContain("![示例](inline.png)");
    expect(html).toContain("![示例](indent.png)");
    expect(html).toContain("![示例](quoted.png)");
  });

  it("Markdown 编译器转义普通文本中的 HTML 标签、放行 http/https、禁 javascript:/data:，mailto 仅去重去控制符", () => {
    const html = compileMarkdownToSafeHtml(
      "复现 <script>x()</script> 与 onclick=1，见 [内网](http://10.0.0.5/a) 和 [文档](https://docs.example.com/b)",
    );
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain('<a href="http://10.0.0.5/a">内网</a>');
    expect(html).toContain('<a href="https://docs.example.com/b">文档</a>');

    expect(() => compileMarkdownToSafeHtml("[bad](javascript:alert(1))")).toThrow(CliError);
    expect(() => compileMarkdownToSafeHtml("![img](data:image/png;base64,AAA)")).toThrow(CliError);

    const accounts = validateMailtoAccounts([
      " a1 ",
      "a2\r\n",
      "a3",
      "a4",
      "a5",
      "a6",
      "a1",
      "user@corp",
    ]);
    expect(accounts).toEqual(["a1", "a2", "a3", "a4", "a5", "a6", "user@corp"]);
  });
});

describe("传输层安全底线、附件上传与未知必填字段降级", () => {
  it.each([
    ['<form id="login"></form>', "SESSION_EXPIRED"],
    ["<script>location.href='/user-deny-1.html'</script>", "FORBIDDEN"],
    [JSON.stringify({ error: 1, message: "图片过大 zentaosid=demo-secret" }), "VALIDATION_ERROR"],
    [JSON.stringify({ error: 0, url: "/data/upload/unverified.png" }), "WRITE_RESULT_UNKNOWN"],
  ])("首张图片失败时按实际响应分类，只有结果不明才提示可能遗留图片（%s）", async (body, code) => {
    await writeFile(join(workspaceDir, "first.png"), SAMPLE_PNG);
    fetchOverride = (url) =>
      url.pathname.startsWith("/file-ajaxUpload-") ? new Response(body) : null;
    const error = await expectCliError(
      runWrite(makeConfig(), {
        action: "task.edit",
        entity_type: "task",
        entity_id: 1001,
        image_source_file: "notes.md",
        desc: "![首图](first.png)",
      }),
      code,
    );
    if (code === "WRITE_RESULT_UNKNOWN") {
      expect(error.details).toMatchObject({ orphan_images_possible: true, uploaded_images: [] });
    } else {
      expect(error.details).not.toHaveProperty("orphan_images_possible");
    }
    if (code === "VALIDATION_ERROR") {
      expect(error.details.server_excerpt).toContain("图片过大");
      expect(error.details.server_excerpt).not.toContain("demo-secret");
    }
    expect(mock.postLog).toHaveLength(0);
  });

  it("JPEG 尺寸位于 64 KiB 后仍可预检，长正文按替换后的图片地址生成摘要", async () => {
    const jpeg = Buffer.concat([
      Buffer.from("ffd8ffe1ffff", "hex"),
      Buffer.alloc(65533),
      Buffer.from("ffc0000b080001000101011100ffd9", "hex"),
    ]);
    await writeFile(join(workspaceDir, "large.jpg"), jpeg);
    const input = {
      action: "task.edit",
      entity_type: "task",
      entity_id: 1001,
      desc_mode: "replace",
      image_source_file: "notes.md",
      desc: `${"x".repeat(116)}![截图](large.jpg)${"y".repeat(30)}`,
    } as const;
    const preview = await runWrite(makeConfig(), input, { dryRun: true });
    expect(preview.inline_images).toEqual([
      { name: "large.jpg", mime: "image/jpeg", bytes: jpeg.length },
    ]);
    expect(preview.field_diffs?.[0]?.after).not.toContain("ztcli-image:");
    expect(mock.postLog).toHaveLength(0);
    mock.setRouteResponseMode(/^\/file-ajaxUpload-/, "ajax_json", {
      redirectLocation: "/file-read-37.jpg",
    });
    const result = await runWrite(makeConfig(), input);
    expect(result.inline_images).toEqual(preview.inline_images);
    expect(result.field_diffs?.[0]?.after).toContain("/file-read-37.jpg");
    expect(result.field_diffs?.[0]?.after).not.toContain("ztcli-image:");
  });

  it("12.5.3 评论的独立刷新脚本表示成功，嵌入取消函数时不能确认", () => {
    const header = "<html><meta charset='utf-8'/><style>body{background:white}</style>";
    const reload = "if(parent !== window) parent.location.reload(true);";
    const body = `${header}<script>${reload}\n\n</script>\n`;
    expect(inspectWriteResponse(new Response(), body, SITE, "task", 125).httpStatus).toBe(200);
    const cancel = `<script>function cancel(){${reload}}</script>`;
    expect(() => inspectWriteResponse(new Response(), cancel, SITE, "task", 125)).toThrow(
      expect.objectContaining({ code: "WRITE_RESULT_UNKNOWN" }),
    );
  });

  it.each([
    { action: "task.edit", entity_type: "task", entity_id: 1002, pri: 3 },
    { action: "bug.edit", entity_type: "bug", entity_id: 2001, pri: 3 },
    { action: "story.change", entity_type: "story", entity_id: 3001, title: "改标题" },
  ] as const)("$action 不把维护页、错误单号、取消函数或空业务结果视作成功", async (input) => {
    const config = makeConfig();
    const view = `/${input.entity_type}-view-${input.entity_id}.html`;
    let postCount = 0;
    const responses = [
      new Response(null, { status: 302, headers: { Location: "/maintenance.html" } }),
      new Response(null, {
        status: 302,
        headers: { Location: view.replace(String(input.entity_id), "9988") },
      }),
      new Response(
        `<form><input name="title"></form><script>function cancel(){location.href='${view}';}</script>`,
      ),
      new Response("<script>function cancel(){location.reload();}</script>"),
      new Response("<script>parent.location='/maintenance.html';</script>"),
      Response.json({
        result: "success",
        locate: input.entity_type === "story" ? "/project-task-11.json" : "/project-story-11.json",
      }),
      Response.json({ status: "success", data: false }),
      Response.json({ status: "success", data: "false" }),
      Response.json({ status: "success", data: "{}" }),
      Response.json({ status: "success", data: { locate: "/maintenance.html" } }),
      Response.json({ result: "success", locate: "/maintenance.html" }),
    ];
    for (const response of responses) {
      fetchOverride = (_, init) => {
        if (init?.method !== "POST") return null;
        postCount++;
        return response;
      };
      const error = await expectCliError(runWrite(config, input), "WRITE_RESULT_UNKNOWN");
      expect(error.exitCode).toBe(8);
      expect(error.details).toMatchObject({ retryable: false, requires_human: true });
    }
    expect(postCount).toBe(responses.length);
  });

  it("双层 JSON 的所有跳转都必须与更新目标相符", () => {
    const locate = "/task-view-13.html";
    const inspect = (body: unknown) =>
      inspectWriteResponse(new Response(), JSON.stringify(body), SITE, "task", 13);
    expect(
      inspect({ status: "success", locate, data: { load: "/project-task-11.html" } }).createdIds,
    ).toEqual([13]);
    for (const body of [
      { status: "success", data: JSON.stringify({ locate, load: "/task-view-99.html" }) },
      { status: "success", locate, data: { load: "/bug-view-13.html" } },
      { result: "success", locate, load: "/maintenance.html" },
      { status: "success", load: "/project-task-11.html", data: { locate: "/task-view-99.html" } },
    ]) {
      expect(() => inspect(body)).toThrow(
        expect.objectContaining({ code: "WRITE_RESULT_UNKNOWN", exitCode: 8 }),
      );
    }
  });

  it.each(["task", "bug", "story"] as const)(
    "更新 %s 时核实单据专用编号与详情地址，允许独立的评论或附件编号",
    (kind) => {
      const key = `${kind}ID`;
      const locate = `/${kind}-view-13.html`;
      const url = `/${kind}-view-99.html`;
      const inspect = (fields: Record<string, unknown>) =>
        inspectWriteResponse(
          new Response(),
          JSON.stringify({ status: "success", ...fields }),
          SITE,
          kind,
          13,
        );
      expect(inspect({ locate, [key]: "13", id: 99, url: "/file-read-99.png" }).createdIds).toEqual(
        [13],
      );
      for (const fields of [
        { [key]: 99 },
        { url },
        { locate, [key]: "99" },
        { locate, data: { [key]: 99 } },
        { locate, url: locate, data: JSON.stringify({ url }) },
      ]) {
        expect(() => inspect(fields)).toThrow(
          expect.objectContaining({ code: "WRITE_RESULT_UNKNOWN", exitCode: 8 }),
        );
      }
    },
  );

  it("列表跳转仅接受与目标单据类型相符的路由", () => {
    for (const [kind, location] of [
      ["bug", "/bug-browse-8.html"],
      ["task", "/project-task-11.html"],
      ["story", "/index.php?m=product&f=browse&productID=8"],
    ] as const) {
      const response = new Response(null, { status: 302, headers: { Location: location } });
      expect(inspectWriteResponse(response, "", SITE, kind).locate).toBe(location);
      expect(() =>
        inspectWriteResponse(response, "", SITE, kind === "task" ? "story" : "task"),
      ).toThrow(expect.objectContaining({ code: "WRITE_RESULT_UNKNOWN" }));
    }
  });

  it("目标项目受限时拒绝错误的创建地址，缺少 action 时按请求目标提交", async () => {
    const config = makeConfig({ allowed_projects: [11] });
    const input = {
      action: "task.create",
      entity_type: "task",
      project_id: 11,
      name: "新任务",
    } as const;
    fetchOverride = (url) =>
      url.pathname.endsWith(".html")
        ? new Response('<form action="/task-create-22.html"><input name="name"></form>')
        : null;
    await expectCliError(runWrite(config, input), "PROTOCOL_INTEGRITY_ERROR");
    expect(mock.postLog).toHaveLength(0);
    fetchOverride = null;
    const preview = await runWrite(config, input, { dryRun: true });
    expect(preview.payload?.project).toBe("11");
    expect(preview.endpoint).toMatch(/^\/task-create-11-/);
  });

  it.each([
    ["/story-create-5-0-0.html", "/story-create-8-0-0.json"],
    ["/bug-create-5-0-moduleID=0.html", "/bug-create-8-0-moduleID=0.json"],
    ["/bug-create-8-0-projectID=12,moduleID=0.html", "/bug-create-8-0-moduleID=0.json"],
    ["/task-batchCreate-11-0-0-55.html", "/task-batchCreate-11-0-0-77.json"],
    ["/task-batchCreate-11-0-0-55.html", "/task-batchCreate-11-0.json"],
    ["/task-assignTo-22-55.html", "/task-assignTo-11-55.json"],
    ["/task-edit-55.html", "/task-edit-77.json"],
    ["/task-edit-77.html?taskID=55", "/task-edit-77.json"],
  ])("拒绝与预期目标冲突的表单地址 %s", (action, expected) => {
    expect(() => resolveSafeEndpoint(action, expected, SITE, "11")).toThrow(
      expect.objectContaining({ code: "PROTOCOL_INTEGRITY_ERROR" }),
    );
  });

  it("写 POST 断连时返回 WRITE_RESULT_UNKNOWN 且绝不自动重试", async () => {
    mock.reset({ profile: "oss125" });
    const config = makeConfig();
    mock.setResponseMode("disconnect");

    await expectCliError(
      runWrite(config, {
        action: "comment",
        entity_type: "task",
        entity_id: 1001,
        comment: "网络抖动不重试",
      }),
      "WRITE_RESULT_UNKNOWN",
    );
    expect(mock.postLog.length).toBe(1);
  });

  it("正确识别跨源重定向、登录失效、无权限、JS confirm 弹窗与 alert 校验错误", async () => {
    mock.reset({ profile: "oss125" });
    const config = makeConfig();

    mock.setRouteResponseMode(/^\/action-comment/, "http_302", {
      redirectLocation: "https://evil.example.org/steal",
      once: true,
    });
    await expectCliError(
      runWrite(config, {
        action: "comment",
        entity_type: "task",
        entity_id: 1001,
        comment: "跨源 302 测试",
      }),
      "SECURITY_CROSS_ORIGIN_REDIRECT",
    );

    mock.setRouteResponseMode(/^\/action-comment/, "login_get_style", { once: true });
    await expectCliError(
      runWrite(config, {
        action: "comment",
        entity_type: "task",
        entity_id: 1001,
        comment: "登录失效测试",
      }),
      "SESSION_EXPIRED",
    );

    mock.setRouteResponseMode(/^\/action-comment/, "user_deny", { once: true });
    await expectCliError(
      runWrite(config, {
        action: "comment",
        entity_type: "task",
        entity_id: 1001,
        comment: "无权限测试",
      }),
      "FORBIDDEN",
    );

    mock.setRouteResponseMode(/^\/action-comment/, "script_confirm", {
      confirmMessage: "确定要覆盖吗？",
      once: true,
    });
    const confirmErr = await expectCliError(
      runWrite(config, {
        action: "comment",
        entity_type: "task",
        entity_id: 1001,
        comment: "二次确认弹窗测试",
      }),
      "STATE_CONFLICT",
    );
    expect(String(confirmErr.details.server_confirm_prompt)).toContain("确定要覆盖吗");

    mock.setRouteResponseMode(/^\/action-comment/, "script_alert", {
      alertMessage: "字段校验未通过",
      once: true,
    });
    await expectCliError(
      runWrite(config, {
        action: "comment",
        entity_type: "task",
        entity_id: 1001,
        comment: "alert 错误测试",
      }),
      "VALIDATION_ERROR",
    );

    // 兼容 script_locate 与 script_reload 成功响应
    mock.setRouteResponseMode(/^\/action-comment/, "script_locate", { once: true });
    const locateRes = await runWrite(config, {
      action: "comment",
      entity_type: "task",
      entity_id: 1001,
      comment: "script_locate 成功",
    });
    expect(locateRes.http_status).toBe(200);

    mock.setRouteResponseMode(/^\/action-comment/, "script_reload", { once: true });
    const reloadRes = await runWrite(config, {
      action: "comment",
      entity_type: "task",
      entity_id: 1001,
      comment: "script_reload 成功",
    });
    expect(reloadRes.http_status).toBe(200);
  });

  it("resolveSafeEndpoint、extractEntityIdFromUrl、inspectWriteResponse 与 commentHandler 在子路径部署下保留相对 URL 前缀", async () => {
    const baseUrl = "http://127.0.0.1:8080/zentao";
    const nestedBaseUrl = "http://127.0.0.1:8080/app/zentao";
    const expected = "/task-edit-1001.json";
    expect(resolveSafeEndpoint("/zentao/task-edit-1001.html", expected, baseUrl)).toBe(expected);
    for (const path of ["task-edit-1001.html", "./task-edit-1001.html"]) {
      expect(resolveSafeEndpoint(path, expected, nestedBaseUrl)).toBe(expected);
    }
    expect(() =>
      resolveSafeEndpoint("https://evil.invalid/task-edit-1001.html", expected, baseUrl),
    ).toThrow(expect.objectContaining({ code: "SECURITY_CROSS_ORIGIN_REDIRECT" }));

    // extractEntityIdFromUrl 在多层子路径下解析相对 URL
    expect(extractEntityIdFromUrl("task-view-1001.html", "task", nestedBaseUrl)).toBe(1001);
    expect(extractEntityIdFromUrl("./bug-view-2001.html", "bug", nestedBaseUrl)).toBe(2001);

    // inspectWriteResponse 在多层子路径下处理 302 Location、JSON locate 与 script location 相对 URL
    const redirectRes = new Response(null, {
      status: 302,
      headers: { Location: "task-view-1001.html" },
    });
    const inspectedRedirect = inspectWriteResponse(redirectRes, "", nestedBaseUrl, "task");
    expect(inspectedRedirect.locate).toBe("/task-view-1001.html");
    expect(inspectedRedirect.createdIds).toEqual([1001]);

    const jsonRes = new Response(null, { status: 200 });
    const inspectedJson = inspectWriteResponse(
      jsonRes,
      JSON.stringify({ status: "success", locate: "task-view-1002.html" }),
      nestedBaseUrl,
      "task",
    );
    expect(inspectedJson.locate).toBe("/task-view-1002.html");
    expect(inspectedJson.createdIds).toEqual([1002]);

    const scriptRes = new Response(null, { status: 200 });
    const inspectedScript = inspectWriteResponse(
      scriptRes,
      "<script>location.href='task-view-1003.html';</script>",
      nestedBaseUrl,
      "task",
    );
    expect(inspectedScript.locate).toBe("/task-view-1003.html");
    expect(inspectedScript.createdIds).toEqual([1003]);

    // commentHandler 在多层子路径下接受相对 form action="action-comment-task-1001.html"
    const nestedConfig = makeConfig({ base_url: nestedBaseUrl });
    let postedPath = "";
    fetchOverride = (url, init) => {
      if (url.pathname === "/app/zentao/task-view-1001.html" && (init?.method ?? "GET") === "GET") {
        return new Response(
          '<form method="post" action="action-comment-task-1001.html"><textarea name="comment"></textarea></form>',
          { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } },
        );
      }
      if (url.pathname === "/app/zentao/action-comment-task-1001.json" && init?.method === "POST") {
        postedPath = url.pathname;
        return new Response(JSON.stringify({ result: "success", locate: "task-view-1001.html" }), {
          status: 200,
          headers: { "Content-Type": "application/json; charset=utf-8" },
        });
      }
      return null;
    };
    const commentRes = await runWrite(nestedConfig, {
      action: "comment",
      entity_type: "task",
      entity_id: 1001,
      comment: "多层子路径相对 action 评论测试",
    });
    expect(commentRes.http_status).toBe(200);
    expect(postedPath).toBe("/app/zentao/action-comment-task-1001.json");
  });

  it("大附件在 --dry-run 下仅读文件头识别 MIME 与 stat.size（不整文件读入），实际提交按需读取并以零拷贝视图上传", async () => {
    const config = makeConfig();
    const largeSize = 160 * 1024;
    const largePng = Buffer.alloc(largeSize, 0x42);
    SAMPLE_PNG.copy(largePng, 0);
    const largePath = join(workspaceDir, "large-capture.bin");
    await writeFile(largePath, largePng);

    // prepareAttachments 默认仅读至多 64 KiB 文件头，不持有整文件 bytes
    const prepared = await prepareAttachments([{ path: largePath, label: "大截图" }], {
      workspaceDir,
    });
    expect(prepared.items.length).toBe(1);
    expect(prepared.items[0]?.bytes).toBeUndefined();
    expect(prepared.items[0]?.size).toBe(largeSize);
    expect(prepared.items[0]?.mime).toBe("image/png");
    expect(prepared.summaries).toEqual([
      { name: "large-capture.bin", mime: "image/png", bytes: largeSize },
    ]);

    // --dry-run 返回完整附件摘要且不发送 POST
    const dryRes = await runWrite(
      config,
      {
        action: "file.upload",
        entity_type: "task",
        entity_id: 1002,
        files: [{ path: largePath, label: "大截图" }],
      },
      { dryRun: true },
    );
    expect(dryRes.dry_run).toBe(true);
    expect(dryRes.attachments).toEqual([
      { name: "large-capture.bin", mime: "image/png", bytes: largeSize },
    ]);
    expect(mock.postLog.length).toBe(0);

    // 实际提交时按需读取完整字节并无损上传
    const applied = await runWrite(config, {
      action: "file.upload",
      entity_type: "task",
      entity_id: 1002,
      files: [{ path: largePath, label: "大截图" }],
    });
    expect(applied.http_status).toBe(200);
    expect(applied.attachments).toEqual([
      { name: "large-capture.bin", mime: "image/png", bytes: largeSize },
    ]);
    const uploadedFile = mock.postLog.at(-1)?.files[0];
    expect(uploadedFile?.size).toBe(largeSize);
    expect(uploadedFile?.bytes.equals(largePng)).toBe(true);

    // 非零 byteOffset 切片 Buffer 经零拷贝视图构造 Blob，仅上传精确切片字节
    const backing = Buffer.from("XXhello-sliceYY", "utf8");
    const sliced = backing.subarray(2, 13);
    mock.clearLogs();
    const postRes = await sendWritePost({
      config,
      endpoint: "/task-edit-1002.json",
      refererPath: "/task-edit-1002.html",
      getSid: () => SID,
      payload: { name: "切片测试" },
      attachments: [
        {
          resolvedPath: largePath,
          name: "slice.txt",
          label: "切片",
          mime: "text/plain; charset=utf-8",
          size: sliced.length,
          bytes: sliced,
        },
      ],
      forceMultipart: true,
    });
    expect(postRes.httpStatus).toBe(200);
    expect(mock.postLog.at(-1)?.files[0]?.bytes.toString("utf8")).toBe("hello-slice");
  });

  it("task.create --from-bug 在来源缺陷未关联项目时回退 default_project，已有项目时优先继承来源缺陷", async () => {
    const config = makeConfig();
    // 1. 创建一个缺陷并将其关联项目清空为 0（模拟未关联项目的缺陷）
    const bugNoProject = await runWrite(config, {
      action: "bug.create",
      entity_type: "bug",
      product_id: 8,
      title: "未关联项目的缺陷",
      opened_build: ["trunk"],
    });
    const bugId = bugNoProject.created_id as number;
    await runWrite(config, {
      action: "bug.edit",
      entity_type: "bug",
      entity_id: bugId,
      project_id: 0,
    });
    expect(mock.getState().bugs[bugId]?.project).toBe(0);

    // 来源 Bug 未关联项目 -> 回退 fallback_project_id
    const createdFallback = await runWrite(config, {
      action: "task.create",
      entity_type: "task",
      from_bug: bugId,
      fallback_project_id: 11,
      name: "回退默认项目任务",
    });
    expect(createdFallback.created_id).toBeTypeOf("number");
    expect(createdFallback.inferred_fields?.project_id).toContain("回退自配置默认项目（11）");
    expect(mock.getState().tasks[createdFallback.created_id as number]?.project).toBe(11);

    // 来源 Bug #2001 已关联项目 11 -> 优先继承 11，不被 fallback_project_id=99 覆盖
    const createdInherited = await runWrite(config, {
      action: "task.create",
      entity_type: "task",
      from_bug: 2001,
      fallback_project_id: 99,
      name: "优先继承缺陷项目任务",
    });
    expect(createdInherited.created_id).toBeTypeOf("number");
    expect(createdInherited.inferred_fields?.project_id).toContain("#2001");
    expect(mock.getState().tasks[createdInherited.created_id as number]?.project).toBe(11);
  });

  it("附件上传放行任意常规类型与 >5 个文件，仅拦截本机私钥/配置目录等高危敏感文件", async () => {
    const config = makeConfig();
    const files: Array<{ path: string; label?: string }> = [];
    for (let i = 1; i <= 6; i++) {
      const p = join(workspaceDir, i === 1 ? "token-report.zip" : `shot-${i}.png`);
      await writeFile(p, i === 1 ? Buffer.from("PK\x03\x04mock-zip-content") : SAMPLE_PNG);
      files.push({ path: p, label: `附件-${i}` });
    }

    const uploaded = await runWrite(config, {
      action: "file.upload",
      entity_type: "task",
      entity_id: 1002,
      files,
      comment: "一次上传 6 个含 zip 的附件",
    });
    expect(uploaded.http_status).toBe(200);
    // 独立上传复用编辑接口，响应中的 ID 属于原单据。
    expect(uploaded.entity_id).toBe(1002);
    expect(uploaded).not.toHaveProperty("created_id");
    expect(uploaded.attachments?.length).toBe(6);
    expect(mock.postLog.at(-1)?.files.length).toBe(6);
    expect(mock.postLog.at(-1)?.fields["labels[]"]).toEqual(files.map((file) => file.label));
    // 原有富文本与字段不被清空
    expect(mock.getState().tasks[1002]?.desc).toContain("{101.png}");

    // 高危敏感文件防呆拦截
    const envFile = join(workspaceDir, ".env");
    const keyFile = join(workspaceDir, "server.key");
    const sshDir = join(testHome, ".ssh");
    await mkdir(sshDir, { recursive: true });
    const sshKey = join(sshDir, "id_rsa");
    await writeFile(envFile, "DB_PASS=demo");
    await writeFile(keyFile, "PRIVATE KEY");
    await writeFile(sshKey, "SSH PRIVATE KEY");

    for (const dangerous of [envFile, keyFile, sshKey]) {
      await expectCliError(
        runWrite(config, {
          action: "file.upload",
          entity_type: "task",
          entity_id: 1002,
          files: [{ path: dangerous }],
        }),
        "POLICY_DENIED",
      );
    }
  });

  it("企业自定义未知必填字段仅产生 warning，不再硬阻断写操作", async () => {
    mock.reset({ profile: "enterprise-custom" });
    const config = makeConfig();

    const res = await runWrite(config, {
      action: "task.create",
      entity_type: "task",
      project_id: 11,
      name: "企业自定义字段任务",
      type: "devel",
    });
    expect(res.http_status).toBe(200);
    expect(res.warnings.some((w) => w.includes("custom_approval_no"))).toBe(true);
  });

  it("resolveCreatedIds 遇到非 CliError 异常时统一归口 WRITE_RESULT_UNKNOWN（退出码 8）", async () => {
    mock.reset({ profile: "oss125" });
    const config = makeConfig();
    const reader = new Reader(config, SID);
    const originalList = reader.list.bind(reader);
    let callCount = 0;
    reader.list = async (...args) => {
      callCount += 1;
      if (callCount >= 2) {
        throw new TypeError("unexpected non-CliError during resolveCreatedIds");
      }
      return originalList(...args);
    };
    try {
      const err = await expectCliError(
        executeWrite(
          config,
          "demo",
          () => SID,
          reader,
          {
            action: "task.create",
            entity_type: "task",
            project_id: 11,
            name: "回查触发非CliError异常任务",
            type: "devel",
          },
          { workspaceDir },
        ),
        "WRITE_RESULT_UNKNOWN",
      );
      expect(err.exitCode).toBe(8);
      const { exit, envelope } = failure(metadata("ztcli task create", "write"), err);
      expect(exit).toBe(8);
      expect(envelope.error.code).toBe("WRITE_RESULT_UNKNOWN");
      expect(envelope.error.retryable).toBe(false);
      expect(envelope.error.requires_human).toBe(true);
    } finally {
      await reader.close();
    }
  });
});
