import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { storyVersionDrift } from "@ztcli/domain";
import { inspectWriteResponse } from "@ztcli/protocol-write";
import { ConfigSchema } from "@ztcli/security";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  browsePath,
  createSafeDispatcher,
  detailPath,
  directoryPath,
  formPath,
  listPath,
  login,
  myEffortsPath,
  Reader,
} from "../../packages/protocol-read/src/client.js";
import {
  parseBuild,
  parseCase,
  parseDetail,
  parseDirectory,
  parseEfforts,
  parseList,
  parseMyEfforts,
  parseRelated,
} from "../../packages/protocol-read/src/entities.js";
import {
  extractFormBaseline,
  extractFormCsrfTokens,
  extractFormOptions,
  parseForm,
} from "../../packages/protocol-read/src/probe.js";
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

const taskText = readFileSync(
  new URL("../fixtures/legacy413/wire-task.json", import.meta.url),
  "utf8",
);
const probeText = readFileSync(
  new URL("../fixtures/legacy413/probe-form.html", import.meta.url),
  "utf8",
);

const testConfig = ConfigSchema.parse({
  base_url: "https://zentao.example.invalid",
});

const subpathConfig = ConfigSchema.parse({
  base_url: "http://192.168.1.10/zentao",
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.HTTPS_PROXY;
  delete process.env.https_proxy;
  delete process.env.HTTP_PROXY;
  delete process.env.http_proxy;
});

describe("多版本响应样本", () => {
  const fixture = (path: string) =>
    readFileSync(new URL(`../fixtures/${path}`, import.meta.url), "utf8");

  it.each([
    ["biz413/task-view", "task", 1001, { project: { id: 11 }, status: "wait" }],
    ["biz413/task-multi-view", "task", 1007, { mode: "multi" }],
    [
      "biz413/task-parent-view",
      "task",
      1005,
      { parent_id: -1, children: [{ id: 1006 }, { id: 1008 }] },
    ],
    ["biz413/story-view", "story", 3001, { product: { id: 8 }, status: "active" }],
    ["biz413/bug-view", "bug", 2001, { product: { id: 8 }, project: { id: 11 } }],
    ["enterprise-custom/task-view-rich", "task", 1002, { files: [{ id: 101, extension: "png" }] }],
    ["modern15x/task-view", "task", 1001, { project: { id: 1 }, execution_id: 11 }],
    ["oss125/task-view", "task", 1001, { status: "doing", efforts: [] }],
    ["oss11x/task-view", "task", 1001, { project: { id: 11 }, status: "wait" }],
    ["oss9x/task-view", "task", 1001, { project: { id: 11 }, status: "wait" }],
  ] as const)("解析详情 %s", (path, kind, id, expected) => {
    expect(parseDetail(kind, normalizeResponse(fixture(`${path}.json`)), id)).toMatchObject(
      expected,
    );
  });

  it("开源版缺陷列表保留总数、严重程度与所属项目", () => {
    expect(parseList("bug", normalizeResponse(fixture("oss125/my-bug-list.json")))).toMatchObject({
      total: 1,
      items: [{ id: 2101, severity: 2, project: { id: 11 }, opened_build: ["trunk"] }],
    });
  });

  it.each([
    ["biz413/bug-activate", "openedBuild[]"],
    ["biz413/bug-assignTo", "assignedTo"],
    ["biz413/bug-close", "comment"],
    ["biz413/bug-confirmBug", "pri"],
    ["biz413/bug-create", "steps"],
    ["biz413/bug-edit", "lastEditedDate"],
    ["biz413/story-change", "version"],
    ["biz413/story-close", "closedReason"],
    ["biz413/story-create", "verify"],
    ["biz413/story-review", "reviewedBy[]"],
    ["biz413/task-activate", "left"],
    ["biz413/task-assignTo", "assignedTo"],
    ["biz413/task-batchCreate", "parent[0]"],
    ["biz413/task-cancel", "comment"],
    ["biz413/task-close", "comment"],
    ["biz413/task-create", "assignedTo[]"],
    ["biz413/task-edit", "lastEditedDate"],
    ["biz413/task-pause", "comment"],
    ["biz413/task-recordEstimate", "consumed[]"],
    ["biz413/task-restart", "realStarted"],
    ["oss125/bug-create", "openedBuild[]"],
    ["oss125/task-recordEstimate", "work[]"],
    ["oss11x/task-assignTo", "assignedTo"],
    ["oss11x/task-start", "realStarted"],
    ["oss9x/bug-create", "openedBuild[]"],
    ["modern15x/task-create", "execution"],
    ["modern15x/task-edit", "execution"],
    ["modern15x/task-assignTo", "assignedTo"],
    ["enterprise-custom/task-create-custom-required", "custom_approval_no"],
    ["enterprise-custom/bug-resolve-trimmed-enum", "resolution"],
    ["enterprise-custom/task-edit-rich-history", "desc"],
  ])("表单 %s 提供 %s 字段并保留对应操作地址", (path, key) => {
    const [module, action] = path.split("/")[1].split("-");
    const html = fixture(`${path}.html`);
    const probe = parseForm(html, { module, action });
    expect(probe?.form_action).toMatch(new RegExp(`^/${module}-${action}-`));
    const field = probe?.fields.find(({ name }) => name === key);
    expect(field).toBeDefined();
    expect(probe?.hidden_fields).not.toHaveProperty("token");
    if (key === "custom_approval_no") expect(probe?.unknown_required).toContain(key);
    if (key === "resolution")
      expect(field?.options.map((o) => o.value)).toEqual(["fixed", "bydesign"]);
    if (key === "desc") expect(field?.default_value).toContain('rowspan="2"');
  });

  it.each([
    ["oss9x/login-redirect-get-style", "SESSION_EXPIRED"],
    ["oss11x/response-confirm", "STATE_CONFLICT"],
    ["enterprise-custom/response-confirm", "STATE_CONFLICT"],
    ["oss11x/response-alert", "VALIDATION_ERROR"],
  ])("写入时拒绝继续执行 %s 中的脚本", (path, code) => {
    expect(() =>
      inspectWriteResponse(
        new Response(),
        fixture(`${path}.html`),
        testConfig.base_url,
        "task",
        1001,
      ),
    ).toThrow(expect.objectContaining({ code }));
  });

  it("缺陷列表跳转不能作为新建编号", () => {
    const html = fixture("oss125/bug-create-browse-redirect.html");
    expect(inspectWriteResponse(new Response(), html, testConfig.base_url, "bug")).toMatchObject({
      locate: "/bug-browse-8.html",
      createdIds: [],
    });
  });

  it("缺少批量创建表单时不解析 404 页面", async () => {
    vi.stubGlobal(
      "fetch",
      async () => new Response(fixture("oss9x/task-batchCreate-404.html"), { status: 404 }),
    );
    const reader = new Reader(testConfig, "fixture-session");
    try {
      await expect(
        reader.probe("task", "batchCreate", undefined, { projectId: 11 }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    } finally {
      await reader.close();
    }
  });
});

describe("旧协议解析与类型适配", () => {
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
    expect(phpInt().parse(" 12 ")).toBe(12);
    expect(phpInt().safeParse(" ").success).toBe(false);
    expect(phpIntOptional().parse(false)).toBeNull();
    expect(phpFloat().parse("1.25")).toBe(1.25);
    expect(phpString().parse(null)).toBe("");
    expect(phpNullableDate().parse("0000-00-00 00:00:00")).toBeNull();
    expect(phpMapOrEmptyArray(phpString()).parse(["/", "/模块甲"])).toEqual({
      "0": "/",
      "1": "/模块甲",
    });
  });

  it("校验原始 UTF-8 MD5 摘要，拦截篡改或非法 JSON", () => {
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
  });

  it("开源版 12.5.3 对不存在或无权访问的资源连续返回错误和跳转指令，仍须校验两段摘要", () => {
    const envelope = (data: string) =>
      JSON.stringify({
        status: "success",
        data,
        md5: createHash("md5").update(data).digest("hex"),
      });
    const error = envelope('{"result":"fail","message":"Not found!"}');
    const back = envelope('{"locate":"back"}');
    for (const message of [
      "Not found!",
      "抱歉，您访问的对象并不存在！",
      "抱歉，您訪問的對象並不存在！",
    ]) {
      const missing = envelope(JSON.stringify({ result: "fail", message }));
      expect(() => normalizeResponse(missing + back)).toThrow(
        expect.objectContaining({ code: "NOT_FOUND", exitCode: 5 }),
      );
      expect(() =>
        normalizeResponse(`<script>alert('${message}')</script>`, "html", "view"),
      ).toThrow(expect.objectContaining({ code: "NOT_FOUND", exitCode: 5 }));
    }
    for (const body of [
      error.replace("Not found", "Missing") + back,
      error + back.replace("back", "away"),
    ]) {
      expect(() => normalizeResponse(body)).toThrow(
        expect.objectContaining({ code: "PROTOCOL_INTEGRITY_ERROR" }),
      );
    }
    for (const [message, path] of [
      ["Your access to Project is denied!", "project"],
      ["You have no access to the Product.", "product"],
      ["您无权访问该项目！", "project"],
      ["您無權訪問該產品", "product"],
    ]) {
      const denied = envelope(JSON.stringify({ message }));
      for (const locate of [`https://zt125.test/${path}/`, `/zentao/${path}-index.html`]) {
        expect(() => normalizeResponse(denied + envelope(JSON.stringify({ locate })))).toThrow(
          expect.objectContaining({ code: "FORBIDDEN", exitCode: 4 }),
        );
      }
    }
    expect(() => normalizeResponse(error + envelope('{"locate":"reload"}'))).toThrow(
      expect.objectContaining({ code: "PROTOCOL_PARSE_ERROR" }),
    );
  });

  it("需求列表用数字键存储时恢复 id_desc 顺序，保留缺少 id 属性的同名记录", () => {
    const payload = normalizeResponse(
      JSON.stringify({
        status: "success",
        data: '{"stories":{"308":{"title":"同名需求"},"307":{"title":"其他"},"306":{"title":"同名需求"}}}',
      }),
    );
    const { items } = parseList("story", payload);
    expect(items.map((row) => row.id)).toEqual([308, 307, 306]);
  });

  it("需求关联任务按项目分组，只投影一层摘要，不带回关联项的正文和下级数据", () => {
    const related = parseRelated("story", {
      story: {
        id: "6",
        tasks: {
          8: { 21: { name: "联调", status: "doing", children: [{ id: 22 }], desc: "内部描述" } },
          9: [{ id: "32", name: "验收", status: "wait" }],
        },
      },
      bugs: [{ id: "50", title: "空值提示" }],
      cases: { 53: { title: "输入校验" } },
    });
    expect(related).toEqual({
      tasks: [
        { id: 21, title: "联调", status: "doing" },
        { id: 32, title: "验收", status: "wait" },
      ],
      bugs: [{ id: 50, title: "空值提示", status: "" }],
      cases: [{ id: 53, title: "输入校验", status: "" }],
      stories: [],
    });
  });

  it("关联缺陷保留来源与转换后的任务、需求、用例，编号相同时不重复输出", () => {
    const data = parseRelated("bug", {
      bug: {
        id: "4",
        story: "11",
        storyTitle: "重置密码",
        task: "22",
        taskName: "修改文案",
        toStory: "11",
        toTask: "23",
        duplicateBug: "7",
        linkBug: ",7,8,",
        case: "15",
        toCases: { 16: "前置校验", 17: "状态展示" },
      },
    });
    expect(data.stories).toEqual([{ id: 11, title: "重置密码", status: "" }]);
    expect(data.tasks).toMatchObject([{ id: 22, title: "修改文案" }, { id: 23 }]);
    expect(data.bugs.map((row) => row.id)).toEqual([7, 8]);
    expect(data.cases).toMatchObject([
      { id: 16, title: "前置校验" },
      { id: 17, title: "状态展示" },
      { id: 15 },
    ]);
    expect(
      parseRelated("task", {
        task: { id: "4", fromBug: "3", cases: { 7: "回归" }, children: [] },
        children: { 5: { name: "子任务", status: "doing" } },
      }),
    ).toMatchObject({
      tasks: [{ id: 5, title: "子任务", status: "doing" }],
      cases: [{ id: 7, title: "回归" }],
      bugs: [{ id: 3 }],
    });
  });

  it("个人工时数字键对象先恢复日期倒序，再由调用方截取记录", () => {
    const { items } = parseMyEfforts({
      efforts: {
        8: { date: "2026-12-01" },
        9: { date: "2026-12-03" },
        10: { date: "2026-12-02" },
      },
    });
    expect(items.map(({ id }) => id)).toEqual([9, 10, 8]);
  });

  it("区分单据未下发工时、明确空集合和真实日志，解析个人工时对应的对象与分页", () => {
    expect(myEffortsPath(20, 2)).toBe("/my-effort-all-date_desc-0-20-2.json");
    const log = { account: "dev", date: "2026-10-20", consumed: "1.25", left: "0.5", work: "验收" };
    expect(() => parseEfforts("task", { task: { id: 1 } }, 1)).toThrow(
      expect.objectContaining({ code: "CAPABILITY_UNSUPPORTED" }),
    );
    expect(parseEfforts("bug", { bug: { id: 1 }, efforts: [] }, 1)).toEqual({
      items: [],
      total: 0,
    });
    expect(
      parseEfforts("task", { task: { id: 1, efforts: { 5: log } }, efforts: [] }, 1),
    ).toMatchObject({ items: [{ id: 5, consumed: 1.25, left: 0.5, work: "验收" }], total: 1 });
    const personal = parseMyEfforts(
      {
        efforts: { 5: { ...log, objectType: "task", objectID: "1", objectTitle: "验收任务" } },
        pager: { recTotal: "22", pageID: "2" },
      },
      2,
    );
    expect(personal).toMatchObject({
      items: [
        {
          id: 5,
          account: { account: "dev" },
          object_type: "task",
          object_id: 1,
          object_title: "验收任务",
          consumed: 1.25,
        },
      ],
      total: 22,
    });
  });

  it("按项目展开分组版本，按产品读取版本，保留数字键中的版本编号", () => {
    expect(directoryPath("productBuild", 8)).toBe("/product-build-8-0.json");
    const row = { name: "预览版", product: "8" };
    const project = parseDirectory("build", {
      projectBuilds: {
        8: { 12: row },
        9: [{ id: "20", product: "9", name: "正式版" }],
      },
    });
    expect(project).toEqual({
      items: [
        { id: 12, name: "预览版", product_id: 8 },
        { id: 20, name: "正式版", product_id: 9 },
      ],
      total: 2,
    });
    expect(parseDirectory("productBuild", { builds: [{ ...row, id: "12" }] })).toEqual({
      items: [project.items[0]],
      total: 1,
    });
  });

  it("版本详情仅取基本信息与关联需求、缺陷摘要", () => {
    const raw = `<a data-toggle='dropdown'><span class='label label-id'>3</span> 正式版 <span class='caret'></span></a>
      <div id='buildInfo'><table class='table-data'>
        <tr><th>打包日期</th><td>2026-10-01</td></tr>
        <tr><th>File Path</th><td>/tmp/build</td></tr>
        <tr><th>Description</th><td><p>修订</p></td></tr>
      </table></div>
      <form id='linkedStoriesForm'><table id='storyList'><tr>
        <td class='text-left nobr' title='批量录入'><a href='/story-view-5.html?onlybody=yes'>批量录入</a></td>
        <td><span class='status-story status-closed'>已关闭</span></td>
      </tr></table><ul class='pager' data-rec-total='2'></ul></form>
      <form id='linkedBugsForm'><table id='bugList'><tr>
        <td><a href='/bug-view-7.html?onlybody=yes'>保存失败</a></td>
        <td><span class='status-bug status-resolved'>已解决</span></td>
      </tr></table></form>`;
    expect(parseBuild(raw, 3)).toEqual({
      id: 3,
      name: "正式版",
      date: "2026-10-01",
      description: "<p>修订</p>",
      story_total: 2,
      bug_total: 1,
      stories: [{ id: 5, title: "批量录入", status: "closed" }],
      bugs: [{ id: 7, title: "保存失败", status: "resolved" }],
    });
    expect(() => parseBuild(raw, 4)).toThrow(
      expect.objectContaining({ code: "PROTOCOL_INTEGRITY_ERROR" }),
    );
    const page = `<nav><a data-toggle='dropdown'><span class='label-id'>4</span> 项目</a></nav>
      <div id='mainContent'>${raw}</div>`;
    expect(parseBuild(page, 3).name).toBe("正式版");
    expect(() => parseBuild(page, 4)).toThrow(
      expect.objectContaining({ code: "PROTOCOL_INTEGRITY_ERROR" }),
    );
  });

  it("测试用例路由仅开放读取，列表沿用产品分页和摘要", () => {
    expect(browsePath("case", 8, 20, 2)).toBe("/testcase-browse-8-0-all-0-id_desc-0-20-2.json");
    expect(detailPath("case", 12)).toBe("/testcase-view-12.json");
    expect(detailPath("build", 20)).toBe("/build-view-20.html");
    expect(() => formPath("testcase", "edit", 12)).toThrow();
    const result = parseList(
      "case",
      {
        cases: { 12: { title: "名称校验", story: "18", pri: "2" } },
        pager: { pageID: "2", recTotal: "21" },
      },
      2,
    );
    expect(result).toMatchObject({
      items: [{ id: 12, title: "名称校验", story_id: 18, priority: 2 }],
      total: 21,
    });
  });

  it("测试用例保留分组、步骤描述和期望，拒绝详情编号错配", () => {
    const raw = {
      case: {
        id: "12",
        product: "8",
        title: "输入校验",
        story: "18",
        precondition: "打开设置页",
        steps: {
          5: { parent: "0", type: "group", desc: "名称" },
          9: { parent: "5", type: "step", desc: "输入空格", expect: "禁止保存" },
        },
      },
    };
    expect(parseCase(raw, 12)).toMatchObject({
      id: 12,
      product_id: 8,
      story_id: 18,
      precondition: "打开设置页",
      steps: [
        { id: 5, parent_id: null, type: "group", description: "名称" },
        { id: 9, parent_id: 5, type: "step", description: "输入空格", expect: "禁止保存" },
      ],
    });
    expect(() => parseCase(raw, 13)).toThrow(
      expect.objectContaining({ code: "PROTOCOL_INTEGRITY_ERROR" }),
    );
  });

  it("识别成功响应中嵌套的权限和登录跳转", () => {
    const data = JSON.stringify({ locate: "https://zt.test/user-deny-my-effort.json" });
    const md5 = createHash("md5").update(data).digest("hex");
    expect(() => normalizeResponse(JSON.stringify({ status: "success", data, md5 }))).toThrow(
      expect.objectContaining({ code: "FORBIDDEN" }),
    );
    expect(() =>
      normalizeResponse(JSON.stringify({ status: "success", data: { load: "/user-login.html" } })),
    ).toThrow(expect.objectContaining({ code: "SESSION_EXPIRED" }));
  });

  it("识别 HTML/JS 登录跳转、无权限、确认弹窗与报错，不误伤表单内嵌函数脚本", () => {
    const form = '<form id="ajaxForm"><textarea name="desc"></textarea></form>';
    const withHelper = `${form}<script>function checkFile() { alert("禁止上传"); }</script>`;
    expect(normalizeResponse(withHelper, "html")).toBe(withHelper);
    expect(() => normalizeResponse(`${form}<script>alert('字段必填')</script>`, "html")).toThrow(
      expect.objectContaining({ code: "VALIDATION_ERROR" }),
    );
    expect(() =>
      normalizeResponse('<script>self.location="/user-login.html"</script>', "html"),
    ).toThrow(expect.objectContaining({ code: "SESSION_EXPIRED" }));
    expect(() =>
      normalizeResponse('<script>self.location="/user-deny-task-view.html"</script>', "html"),
    ).toThrow(expect.objectContaining({ code: "FORBIDDEN" }));
    expect(() =>
      normalizeResponse("<script>if(confirm('确认继续？')){location.href='/x';}</script>", "html"),
    ).toThrow(
      expect.objectContaining({
        code: "STATE_CONFLICT",
        details: expect.objectContaining({ server_confirm_prompt: "确认继续？" }),
      }),
    );
  });

  it("解析任务详情和列表，核对关联需求版本", () => {
    const payload = normalizeResponse(taskText);
    const detail = parseDetail("task", payload, 1001);
    expect(detail.id).toBe(1001);
    expect(detail.title.length).toBeGreaterThan(0);

    const list = parseList("task", {
      tasks: [{ id: 1001, name: "任务一", status: "wait", project: 11 }],
      pager: { recTotal: 1 },
    });
    expect(list.total).toBe(1);
    expect(list.items[0]?.id).toBe(1001);

    expect(
      storyVersionDrift(
        { ...detail, story_id: 20, story_version: 1 },
        { ...detail, id: 20, version: 2 },
      ),
    ).toBe(true);
  });
});

describe("表单探测 probe：隐藏敏感字段、内存态提取 CSRF、非阻断自定义必填提示", () => {
  it("屏蔽 password 与隐藏 CSRF 令牌不入 FormProbe JSON，并单独提取 CSRF 供写提交使用", () => {
    const html = `
      <form id="ajaxForm" action="/task-edit-1.html">
        <input type="hidden" name="lastEditedDate" value="2026-12-15 10:00:00" />
        <input type="hidden" name="verifyRand" value="csrf-secret-999" />
        <input type="password" name="secretPass" value="do-not-expose" />
        <input type="text" name="name" value="任务名" required />
        <input type="text" name="custom_req_field" required />
        <select name="pri"><option value="1">1</option><option value="3" selected>3</option></select>
      </form>
    `;
    const probe = parseForm(html, { module: "task", action: "edit" });
    expect(probe).not.toBeNull();
    if (!probe) throw new Error("probe should not be null");
    expect(JSON.stringify(probe)).not.toContain("csrf-secret-999");
    expect(JSON.stringify(probe)).not.toContain("do-not-expose");
    expect(probe.hidden_fields.lastEditedDate).toBe("2026-12-15 10:00:00");
    expect(probe.unknown_required).toEqual(["custom_req_field"]);

    const tokens = extractFormCsrfTokens(html);
    expect(tokens).toEqual([{ name: "verifyRand", value: "csrf-secret-999" }]);

    const baseline = extractFormBaseline(probe);
    expect(baseline.name).toBe("任务名");
    expect(baseline.pri).toBe("3");
    expect(baseline.verifyRand).toBeUndefined();

    const opts = extractFormOptions(probe);
    expect(opts.find((o) => o.name === "pri")?.options).toHaveLength(2);
  });

  it("解析真实 probe-form.html 夹具与合法表单/列表路径白名单", () => {
    const form = parseForm(probeText, { module: "task", action: "start" });
    expect(form).not.toBeNull();
    expect(form?.fields.length).toBeGreaterThan(0);
    expect(formPath("task", "start", 1001)).toBe("/task-start-1001.html");
    expect(listPath("task", 20, 1, "openedBy")).toBe("/my-task-openedBy-id_desc-0-20-1.json");
    expect(() => formPath("task", "delete", 1001)).toThrow(
      expect.objectContaining({ code: "INVALID_ARGUMENT" }),
    );
  });
});

describe("传输底线：同源重定向、子路径、自动重新登录、流式附件与 Dispatcher", () => {
  it("在线检查只取首页一条任务，允许空列表，拒绝无列表的成功响应", async () => {
    const request = vi.fn(
      async () => new Response(JSON.stringify({ status: "success", data: "{}" })),
    );
    request.mockResolvedValueOnce(
      new Response(JSON.stringify({ status: "success", data: JSON.stringify({ tasks: [] }) })),
    );
    vi.stubGlobal("fetch", request);
    const reader = new Reader(subpathConfig, "sid-check");
    try {
      await reader.check();
      expect(request).toHaveBeenCalledWith(
        expect.stringMatching(/\/zentao\/my-task-assignedTo-id_desc-0-1-1\.json$/),
        expect.objectContaining({ headers: { Cookie: "zentaosid=sid-check" } }),
      );
      await expect(reader.check()).rejects.toMatchObject({ code: "PROTOCOL_PARSE_ERROR" });
    } finally {
      await reader.close();
    }
  });

  it("中断正在进行的会话检查后不再重试 503", async () => {
    const stop = new AbortController();
    const request = vi.fn(async () => {
      stop.abort();
      return new Response(null, { status: 503 });
    });
    vi.stubGlobal("fetch", request);
    const reader = new Reader(subpathConfig, "sid-check", { signal: stop.signal });
    try {
      await expect(reader.check()).rejects.toMatchObject({ code: "NETWORK_ERROR" });
      expect(request).toHaveBeenCalledTimes(1);
    } finally {
      await reader.close();
    }
  });

  it("跨源 302 重定向阻断且不外发 Cookie，同源子路径登录跳转触发单次自动重新登录", async () => {
    let calls = 0;
    const seenUrls: string[] = [];
    const seenCookies: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      calls++;
      seenUrls.push(String(input));
      seenCookies.push(String((init?.headers as Record<string, string>)?.Cookie ?? ""));
      if (String(input).includes("task-view-999")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://evil.example.invalid/steal" },
        });
      }
      if (calls === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: "/zentao/user-login.html" },
        });
      }
      return new Response(
        JSON.stringify({ status: "success", data: JSON.stringify({ task: { id: 1 } }) }),
      );
    });

    const refresher = vi.fn(async () => ({ sid: "sid-refreshed", refreshed: true }));
    const reader = new Reader(subpathConfig, "sid-old", { onSessionExpired: refresher });
    try {
      const res = await reader.detail("task", 1);
      expect(res).toEqual({ task: { id: 1 } });
      expect(refresher).toHaveBeenCalledTimes(1);
      expect(reader.currentSid).toBe("sid-refreshed");
      expect(reader.sessionRefreshed).toBe(true);
      expect(seenUrls).toEqual([
        "http://192.168.1.10/zentao/task-view-1.json",
        "http://192.168.1.10/zentao/task-view-1.json",
      ]);
      expect(seenCookies).toEqual(["zentaosid=sid-old", "zentaosid=sid-refreshed"]);

      await expect(reader.detail("task", 999)).rejects.toMatchObject({
        code: "SECURITY_CROSS_ORIGIN_REDIRECT",
      });
    } finally {
      await reader.close();
    }
  });

  it("并发两个请求同时命中 SESSION_EXPIRED 仅触发 1 次刷新（single-flight）且均成功", async () => {
    const validSid = "sid-concurrent-new";
    const seenCookies: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const cookie = String((init?.headers as Record<string, string>)?.Cookie ?? "");
      seenCookies.push(cookie);
      if (cookie !== `zentaosid=${validSid}`) {
        // 故意制造微小异步延迟，确保两个并发请求同时以旧 sid 进入失败分支。
        await new Promise((r) => setTimeout(r, 10));
        return new Response(null, {
          status: 302,
          headers: { location: "user-login.html" },
        });
      }
      if (url.includes("task-view-1.json")) {
        return new Response(
          JSON.stringify({ status: "success", data: JSON.stringify({ task: { id: 1 } }) }),
        );
      }
      return new Response('<form id="ajaxForm"><input name="consumed" value="1"></form>', {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    });

    const refresher = vi.fn(async (failedSid: string | null) => {
      expect(failedSid).toBe("sid-concurrent-old");
      await new Promise((r) => setTimeout(r, 20));
      return { sid: validSid, refreshed: true };
    });

    const reader = new Reader(subpathConfig, "sid-concurrent-old", {
      onSessionExpired: refresher,
    });
    try {
      const [detailRes, probeRes] = await Promise.all([
        reader.detail("task", 1),
        reader.probeRawHtml("task", "start", 1),
      ]);
      expect(detailRes).toEqual({ task: { id: 1 } });
      expect(probeRes.probe.fields.some((f) => f.name === "consumed")).toBe(true);
      expect(refresher).toHaveBeenCalledTimes(1);
      expect(reader.currentSid).toBe(validSid);
      expect(reader.sessionRefreshed).toBe(true);
      expect(seenCookies.filter((c) => c === `zentaosid=${validSid}`)).toHaveLength(2);
    } finally {
      await reader.close();
    }
  });

  it("单据无工时字段时读取企业版明细或开源版任务估算记录，并校验对象类型与编号", async () => {
    const paths: string[] = [];
    const reader = new Reader(testConfig, "sid-ok");
    try {
      vi.stubGlobal("fetch", async (input: string | URL) => {
        const path = new URL(input).pathname;
        paths.push(path);
        if (path === "/effort-createForObject-task-2.json") return new Response("");
        const routes: Record<string, unknown> = {
          "/task-view-1.json": { task: { id: "1" }, efforts: [] },
          "/task-view-2.json": { task: { id: "2" } },
          "/task-recordEstimate-2.json": {
            task: { id: "2" },
            estimates: { 9: { consumed: "0.5", work: "修订" } },
          },
          "/bug-view-3.json": { bug: { id: "3" } },
          "/effort-createForObject-bug-3.json": {
            objectType: "bug",
            objectID: "3",
            efforts: [{ id: "7", work: "复核" }],
            pager: [],
          },
        };
        return Response.json({ status: "success", data: routes[path] });
      });
      expect(parseEfforts("task", await reader.efforts("task", 1), 1)).toEqual({
        items: [],
        total: 0,
      });
      const raw = await reader.efforts("task", 2);
      expect(parseEfforts("task", raw, 2)).toMatchObject({
        items: [{ id: 9, consumed: 0.5, work: "修订" }],
        total: 1,
      });
      expect(() => parseEfforts("task", raw, 3)).toThrow(
        expect.objectContaining({ code: "PROTOCOL_INTEGRITY_ERROR" }),
      );
      const enterprise = await reader.efforts("bug", 3);
      expect(parseEfforts("bug", enterprise, 3)).toMatchObject({
        items: [{ id: 7, work: "复核" }],
        total: 1,
      });
      expect(() => parseEfforts("task", enterprise, 3)).toThrow(
        expect.objectContaining({ code: "PROTOCOL_INTEGRITY_ERROR" }),
      );
      expect(paths).toEqual([
        "/task-view-1.json",
        "/task-view-2.json",
        "/effort-createForObject-task-2.json",
        "/task-recordEstimate-2.json",
        "/bug-view-3.json",
        "/effort-createForObject-bug-3.json",
      ]);
    } finally {
      await reader.close();
    }
  });

  it("可选日志接口返回 404 时仅任务回退登记页，保留原单据不存在与无权访问错误", async () => {
    const missing = readFileSync(
      new URL("../fixtures/oss125/effort-404.html", import.meta.url),
      "utf8",
    );
    const routes: Record<string, unknown> = {
      "/task-view-1.json": { task: { id: 1 } },
      "/task-view-2.json": { task: { id: 2 } },
      "/bug-view-3.json": { bug: { id: 3 } },
      "/task-recordEstimate-1.json": { task: { id: 1 }, estimates: [{ id: 4, consumed: "2" }] },
    };
    vi.stubGlobal("fetch", async (url: string) => {
      const path = new URL(url).pathname;
      if (routes[path]) return Response.json({ status: "success", data: routes[path] });
      if (path === "/effort-createForObject-task-2.json") return new Response("", { status: 403 });
      return new Response(missing, { status: 404 });
    });
    const reader = new Reader(testConfig, "sid-ok");
    try {
      expect(parseEfforts("task", await reader.efforts("task", 1), 1).items).toMatchObject([
        { id: 4, consumed: 2 },
      ]);
      await expect(reader.efforts("task", 2)).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(reader.efforts("bug", 3)).rejects.toMatchObject({
        code: "CAPABILITY_UNSUPPORTED",
      });
      await expect(reader.myEfforts(10, 1)).rejects.toMatchObject({
        code: "CAPABILITY_UNSUPPORTED",
      });
      await expect(reader.efforts("task", 5)).rejects.toMatchObject({ code: "NOT_FOUND" });
    } finally {
      await reader.close();
    }
  });

  it("开源版个人工时返回空响应时提示能力不支持，其他空响应仍判为协议错误", async () => {
    const reader = new Reader(testConfig, "sid-ok");
    try {
      vi.stubGlobal("fetch", async () => new Response(""));
      await expect(reader.myEfforts(20, 1)).rejects.toMatchObject({
        code: "CAPABILITY_UNSUPPORTED",
      });
      await expect(reader.detail("task", 1)).rejects.toMatchObject({
        code: "PROTOCOL_PARSE_ERROR",
      });
    } finally {
      await reader.close();
    }
  });

  it("目录与列表兼容两种容器编号，拒绝编号缺失、冲突或被服务端静默切换", async () => {
    const reader = new Reader(testConfig, "sid-ok");
    try {
      for (const [payload, code] of [
        [{ tasks: [] }, "PROTOCOL_PARSE_ERROR"],
        [{ projectID: "11", tasks: [] }, "PROTOCOL_INTEGRITY_ERROR"],
        [{ projectID: 12, project: { id: "11" }, tasks: [] }, "PROTOCOL_INTEGRITY_ERROR"],
      ] as const) {
        const data = JSON.stringify(payload);
        vi.stubGlobal(
          "fetch",
          async () => new Response(JSON.stringify({ status: "success", data })),
        );
        await expect(reader.browse("task", 12, 20, 1)).rejects.toMatchObject({ code });
      }
      vi.stubGlobal("fetch", async () =>
        Response.json({ status: "success", data: { product: { id: "11" }, builds: [] } }),
      );
      await expect(reader.directory("productBuild", 12)).rejects.toMatchObject({
        code: "PROTOCOL_INTEGRITY_ERROR",
      });
      vi.stubGlobal("fetch", async () =>
        Response.json({ status: "success", data: { project: { id: "12" }, projectBuilds: {} } }),
      );
      await expect(reader.directory("build", 12)).resolves.toMatchObject({ projectBuilds: {} });
      vi.stubGlobal("fetch", async () =>
        Response.json({ status: "success", data: { productID: "12", builds: [] } }),
      );
      await expect(reader.directory("productBuild", 12)).resolves.toMatchObject({ builds: [] });
    } finally {
      await reader.close();
    }
  });

  it("登录错误脱敏且不重试口令；GET 403 直接报 FORBIDDEN、503 短退避重试", async () => {
    let loginCalls = 0;
    let getCalls = 0;
    vi.stubGlobal("fetch", async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/user-login.json")) {
        loginCalls++;
        return new Response(
          JSON.stringify({ status: "fail", message: "密码 my-raw-password 错误" }),
        );
      }
      if (url.includes("/task-view-403")) {
        return new Response("forbidden", { status: 403 });
      }
      getCalls++;
      if (getCalls === 1) return new Response("unavailable", { status: 503 });
      return new Response(JSON.stringify({ status: "success", data: "{}" }));
    });

    await expect(login(testConfig, "demo", "my-raw-password")).rejects.toSatisfy((err: Error) => {
      return err.message.includes("认证失败") && !err.message.includes("my-raw-password");
    });
    expect(loginCalls).toBe(1);

    const reader = new Reader(testConfig, "sid-ok");
    try {
      await expect(reader.detail("task", 403)).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(reader.detail("task", 1)).resolves.toEqual({});
      expect(getCalls).toBe(2);
    } finally {
      await reader.close();
    }
  });

  it("Reader.openFile 放行同源附件流与 HTML 附件，拦截非附件路径与登录跳转", async () => {
    vi.stubGlobal("fetch", async (input: string | URL) => {
      const url = String(input);
      if (url.includes("file-download-1.html")) {
        return new Response("binary-payload", {
          headers: { "content-type": "application/octet-stream" },
        });
      }
      if (url.includes("file-download-2.html")) {
        return new Response('<form id="login"></form>', {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      return new Response("<html><body>正常报告</body></html>", {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    });

    const reader = new Reader(testConfig, "sid-ok");
    try {
      await expect(reader.openFile("/user-logout.json")).rejects.toMatchObject({
        code: "POLICY_DENIED",
      });
      const bin = await reader.openFile("/file-download-1.html");
      expect(bin.body).not.toBeNull();
      await bin.body?.cancel();

      await expect(reader.openFile("/file-download-2.html")).rejects.toMatchObject({
        code: "SESSION_EXPIRED",
      });

      const htmlReport = await reader.openFile("/file-download-3.html");
      expect(htmlReport.body).not.toBeNull();
      const chunks: Uint8Array[] = [];
      if (htmlReport.body) {
        for await (const chunk of htmlReport.body) chunks.push(chunk);
      }
      expect(Buffer.concat(chunks).toString("utf8")).toContain("正常报告");
    } finally {
      await reader.close();
    }
  });

  it("openFile 流式下载保留 GBK 原始字节，openFile 和 file 均识别 Text/HTML 登录页", async () => {
    // GBK 编码的 "中文报表"：d6 d0 ce c4 b1 a8 b1 ed
    const gbkHead = Buffer.concat([
      Buffer.from("<html><head><meta charset='gbk'></head><body>"),
      Buffer.from("d6d0cec4b1a8b1ed", "hex"),
    ]);
    const gbkMiddle = Buffer.alloc(70 * 1024, 0x41); // 超过 64 KiB 嗅探窗口，验证剩余流拼接无损
    const gbkTail = Buffer.concat([Buffer.from("d6d0cec4", "hex"), Buffer.from("</body></html>")]);
    const expectedGbk = Buffer.concat([gbkHead, gbkMiddle, gbkTail]);

    vi.stubGlobal("fetch", async (input: string | URL) => {
      const url = String(input);
      if (url.includes("file-download-10.html")) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(gbkHead);
            controller.enqueue(gbkMiddle);
            controller.enqueue(gbkTail);
            controller.close();
          },
        });
        return new Response(body, {
          headers: { "content-type": "Text/HTML; charset=GBK" },
        });
      }
      return new Response('<form id="login"></form>', {
        headers: { "content-type": "Text/HTML; charset=UTF-8" },
      });
    });

    const reader = new Reader(testConfig, "sid-ok");
    try {
      const gbkRes = await reader.openFile("/file-download-10.html");
      expect(gbkRes.body).not.toBeNull();
      const received: Buffer[] = [];
      if (gbkRes.body) {
        for await (const chunk of gbkRes.body) {
          received.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
      }
      const actual = Buffer.concat(received);
      expect(actual.equals(expectedGbk)).toBe(true);
      expect(createHash("sha256").update(actual).digest("hex")).toBe(
        createHash("sha256").update(expectedGbk).digest("hex"),
      );

      await expect(reader.openFile("/file-download-11.html")).rejects.toMatchObject({
        code: "SESSION_EXPIRED",
      });
      await expect(reader.file("/file-read-11.png")).rejects.toMatchObject({
        code: "SESSION_EXPIRED",
      });
    } finally {
      await reader.close();
    }
  });

  it("createSafeDispatcher 默认返回 undefined 复用原生池，空字符串 HTTPS_PROXY 不短路 HTTP_PROXY", async () => {
    expect(await createSafeDispatcher(testConfig)).toBeUndefined();

    const insecure = await createSafeDispatcher(
      ConfigSchema.parse({ base_url: "https://self-signed.local", allow_insecure_tls: true }),
    );
    expect(insecure).toBeDefined();
    await insecure?.destroy();

    process.env.HTTPS_PROXY = "   ";
    process.env.HTTP_PROXY = "";
    expect(await createSafeDispatcher(testConfig)).toBeUndefined();

    process.env.HTTPS_PROXY = "";
    process.env.HTTP_PROXY = "http://127.0.0.1:8888";
    const fallbackProxied = await createSafeDispatcher(testConfig);
    expect(fallbackProxied).toBeDefined();
    await fallbackProxied?.destroy();

    process.env.HTTPS_PROXY = "http://127.0.0.1:8888";
    const proxied = await createSafeDispatcher(testConfig);
    expect(proxied).toBeDefined();
    await proxied?.destroy();
  });
});
