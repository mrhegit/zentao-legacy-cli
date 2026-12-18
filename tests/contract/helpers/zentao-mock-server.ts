import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export type MockProfile =
  "biz413" | "oss125" | "oss11x" | "oss9x" | "modern15x" | "enterprise-custom";

export type WriteResponseMode =
  | "ajax_json"
  | "http_302"
  | "script_locate"
  | "script_reload"
  | "script_alert"
  | "script_confirm"
  | "browse_redirect_without_id"
  | "login_get_style"
  | "user_deny"
  | "disconnect";

export type ResponseModeOptions = {
  alertMessage?: string;
  confirmMessage?: string;
  confirmTarget?: string;
  denyPath?: string;
  redirectLocation?: string;
  loginReferer?: string;
  once?: boolean;
};

export type MockHistoryItem = {
  field: string;
  old: string;
  new: string;
  diff?: string;
};

export type MockActionRecord = {
  id: number;
  objectType: "task" | "bug" | "story";
  objectID: number;
  action: string;
  actor: string;
  date: string;
  comment: string;
  history: MockHistoryItem[];
};

export type MockEffortRecord = {
  id: number;
  objectType: "task" | "bug";
  objectID: number;
  account: string;
  date: string;
  consumed: number;
  left: number;
  work: string;
};

export type MockFileRecord = {
  id: number;
  objectType: "task" | "bug" | "story" | "upload";
  objectID: number;
  title: string;
  extension: string;
  mime: string;
  size: number;
  bytes: Buffer;
};

export type MockTaskRecord = {
  id: number;
  parent: number;
  project: number;
  execution: number;
  product: number;
  module: number;
  story: number;
  storyVersion: number;
  fromBug: number;
  name: string;
  type: string;
  pri: number;
  estimate: number;
  consumed: number;
  left: number;
  deadline: string;
  status: string;
  mode: string;
  mailto: string[];
  desc: string;
  openedBy: string;
  openedDate: string;
  assignedTo: string;
  estStarted: string;
  realStarted: string;
  lastEditedBy: string;
  lastEditedDate: string;
  deleted: boolean;
};

export type MockBugRecord = {
  id: number;
  product: number;
  branch: number;
  module: number;
  project: number;
  plan: number;
  story: number;
  storyVersion: number;
  task: number;
  title: string;
  keywords: string;
  severity: number;
  pri: number;
  type: string;
  os: string;
  browser: string;
  confirmed: boolean;
  activatedCount: number;
  mailto: string[];
  openedBy: string;
  openedDate: string;
  openedBuild: string[];
  assignedTo: string;
  deadline: string;
  status: string;
  resolution: string;
  resolvedBy: string;
  resolvedBuild: string;
  resolvedDate: string;
  duplicateBug: number;
  lastEditedBy: string;
  lastEditedDate: string;
  deleted: boolean;
  steps: string;
};

export type MockStoryRecord = {
  id: number;
  product: number;
  branch: number;
  module: number;
  plan: number;
  source: string;
  sourceNote: string;
  title: string;
  keywords: string;
  type: string;
  pri: number;
  estimate: number;
  status: string;
  stage: string;
  version: number;
  closedReason: string;
  duplicateStory: number;
  mailto: string[];
  openedBy: string;
  openedDate: string;
  assignedTo: string;
  lastEditedBy: string;
  lastEditedDate: string;
  deleted: boolean;
  spec: string;
  verify: string;
};

export type MockStateSnapshot = {
  tasks: Record<number, MockTaskRecord>;
  bugs: Record<number, MockBugRecord>;
  stories: Record<number, MockStoryRecord>;
  efforts: MockEffortRecord[];
  files: Array<Omit<MockFileRecord, "bytes"> & { byteLength: number }>;
  actions: MockActionRecord[];
};

export type PostLogFile = {
  fieldName: string;
  filename: string;
  contentType: string;
  size: number;
  bytes: Buffer;
};

export type PostLogEntry = {
  method: "POST";
  path: string;
  pathname: string;
  search: string;
  contentType: string;
  headers: Record<string, string | string[] | undefined>;
  cookie: string;
  rawBody: string;
  fields: Record<string, string | string[]>;
  files: PostLogFile[];
  routeParams: Record<string, string>;
};

export type GetLogEntry = {
  method: "GET";
  path: string;
  pathname: string;
  search: string;
  headers: Record<string, string | string[] | undefined>;
  cookie: string;
};

export type MockServerOptions = {
  profile?: MockProfile;
  responseMode?: WriteResponseMode;
  responseOptions?: ResponseModeOptions;
  enforceSid?: string | null;
  nextLoginSid?: string;
  currentAccount?: string;
};

type RouteResponseOverride = {
  pattern: string | RegExp;
  mode: WriteResponseMode;
  options: ResponseModeOptions;
};

type ParsedBody = {
  rawBody: string;
  fields: Record<string, string | string[]>;
  files: PostLogFile[];
};

const SAMPLE_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

const COMPLEX_RICH_HTML =
  '<p>状态流转矩阵说明，附图如下：{101.png}</p><table border="1"><tbody><tr><th rowspan="2">阶段</th><th colspan="2">处理规则</th></tr><tr><th>超时重试</th><th>人工介入</th></tr><tr><td>支付回调</td><td>最多 3 次</td><td>告警通知值班人</td></tr></tbody></table>';

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function renderOptions(items: Array<[string, string]>, selectedValues: string | string[]): string {
  const selected = new Set(Array.isArray(selectedValues) ? selectedValues : [selectedValues]);
  return items
    .map(
      ([value, label]) =>
        `<option value="${escapeHtml(value)}"${selected.has(value) ? " selected" : ""}>${escapeHtml(label)}</option>`,
    )
    .join("");
}

function appendField(target: Record<string, string | string[]>, name: string, value: string): void {
  const existing = target[name];
  if (existing === undefined) {
    target[name] = value;
  } else if (Array.isArray(existing)) {
    existing.push(value);
  } else {
    target[name] = [existing, value];
  }
}

function hasField(fields: Record<string, string | string[]>, ...names: string[]): boolean {
  return names.some((name) => Object.hasOwn(fields, name));
}

function getStringField(fields: Record<string, string | string[]>, ...names: string[]): string {
  for (const name of names) {
    const val = fields[name];
    if (val === undefined) continue;
    return Array.isArray(val) ? (val[0] ?? "") : val;
  }
  return "";
}

function getArrayField(fields: Record<string, string | string[]>, ...names: string[]): string[] {
  for (const name of names) {
    const val = fields[name];
    if (val === undefined) continue;
    const raw = Array.isArray(val) ? val : [val];
    return raw
      .flatMap((entry) => entry.split(","))
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  }
  return [];
}

function getNumberField(
  fields: Record<string, string | string[]>,
  fallback: number,
  ...names: string[]
): number {
  const raw = getStringField(fields, ...names).trim();
  if (raw === "") return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function getIndexedArray(fields: Record<string, string | string[]>, base: string): string[] {
  const plainBracket = fields[`${base}[]`];
  if (plainBracket !== undefined) {
    return Array.isArray(plainBracket) ? plainBracket : [plainBracket];
  }
  const indexed: Array<{ index: number; value: string }> = [];
  const pattern = new RegExp(`^${base}\\[(\\d+)\\]$`);
  for (const [key, value] of Object.entries(fields)) {
    const match = pattern.exec(key);
    if (!match) continue;
    const index = Number(match[1]);
    const text = Array.isArray(value) ? (value[0] ?? "") : value;
    indexed.push({ index, value: text });
  }
  if (indexed.length > 0) {
    indexed.sort((a, b) => a.index - b.index);
    return indexed.map((item) => item.value);
  }
  const direct = fields[base];
  if (direct !== undefined) {
    return Array.isArray(direct) ? direct : [direct];
  }
  return [];
}

function parseMultipart(buffer: Buffer, contentType: string): ParsedBody {
  const fields: Record<string, string | string[]> = {};
  const files: PostLogFile[] = [];
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  if (!boundaryMatch) {
    return { rawBody: buffer.toString("utf8"), fields, files };
  }
  const boundary = boundaryMatch[1] ?? boundaryMatch[2] ?? "";
  const delimiter = Buffer.from(`--${boundary}`);
  const headerSeparator = Buffer.from("\r\n\r\n");

  let cursor = buffer.indexOf(delimiter);
  while (cursor !== -1) {
    cursor += delimiter.length;
    if (buffer.subarray(cursor, cursor + 2).equals(Buffer.from("--"))) {
      break;
    }
    if (buffer.subarray(cursor, cursor + 2).equals(Buffer.from("\r\n"))) {
      cursor += 2;
    }
    const nextDelimiter = buffer.indexOf(delimiter, cursor);
    if (nextDelimiter === -1) break;
    const part = buffer.subarray(cursor, nextDelimiter);
    const sepIdx = part.indexOf(headerSeparator);
    if (sepIdx !== -1) {
      const headerText = part.subarray(0, sepIdx).toString("utf8");
      let bodySlice = part.subarray(sepIdx + 4);
      if (
        bodySlice.length >= 2 &&
        bodySlice[bodySlice.length - 2] === 0x0d &&
        bodySlice[bodySlice.length - 1] === 0x0a
      ) {
        bodySlice = bodySlice.subarray(0, bodySlice.length - 2);
      }
      const dispLine =
        headerText
          .split(/\r?\n/)
          .find((line) => line.toLowerCase().startsWith("content-disposition:")) ?? "";
      const typeLine =
        headerText.split(/\r?\n/).find((line) => line.toLowerCase().startsWith("content-type:")) ??
        "";
      const nameMatch = /\bname="([^"]*)"/i.exec(dispLine);
      const filenameMatch = /\bfilename="([^"]*)"/i.exec(dispLine);
      const fieldName = nameMatch?.[1] ?? "";
      if (fieldName) {
        if (filenameMatch) {
          const filename = filenameMatch[1] ?? "";
          const partType =
            typeLine.split(":").slice(1).join(":").trim() || "application/octet-stream";
          files.push({
            fieldName,
            filename,
            contentType: partType,
            size: bodySlice.length,
            bytes: Buffer.from(bodySlice),
          });
        } else {
          appendField(fields, fieldName, bodySlice.toString("utf8"));
        }
      }
    }
    cursor = nextDelimiter;
  }

  return {
    rawBody: buffer.toString("utf8"),
    fields,
    files,
  };
}

function parseRequestBody(buffer: Buffer, contentType: string): ParsedBody {
  const lower = contentType.toLowerCase();
  if (lower.includes("multipart/form-data")) {
    return parseMultipart(buffer, contentType);
  }
  const rawBody = buffer.toString("utf8");
  const fields: Record<string, string | string[]> = {};
  if (lower.includes("application/json")) {
    try {
      const parsed = JSON.parse(rawBody) as Record<string, unknown>;
      for (const [key, value] of Object.entries(parsed)) {
        if (Array.isArray(value)) {
          for (const item of value) {
            appendField(fields, key, String(item));
          }
        } else if (value !== null && value !== undefined) {
          appendField(fields, key, String(value));
        }
      }
    } catch {
      // 保留空字段表交由调用方观察 rawBody
    }
    return { rawBody, fields, files: [] };
  }
  const params = new URLSearchParams(rawBody);
  for (const [key, value] of params.entries()) {
    appendField(fields, key, value);
  }
  return { rawBody, fields, files: [] };
}

function fileExtensionFromName(filename: string, mime: string): string {
  const dot = filename.lastIndexOf(".");
  if (dot > 0 && dot < filename.length - 1) {
    return filename.slice(dot + 1).toLowerCase();
  }
  if (mime.includes("png")) return "png";
  if (mime.includes("jpeg") || mime.includes("jpg")) return "jpg";
  if (mime.includes("gif")) return "gif";
  if (mime.includes("webp")) return "webp";
  return "txt";
}

function matchesPattern(pattern: string | RegExp, path: string): boolean {
  if (typeof pattern === "string") {
    return path === pattern || path.startsWith(pattern);
  }
  return pattern.test(path);
}

export class ZenTaoMockServer {
  expireOnMyEfforts = false;
  #server: Server;
  #port = 0;
  #profile: MockProfile;
  #responseMode: WriteResponseMode;
  #responseOptions: ResponseModeOptions;
  #routeOverrides: RouteResponseOverride[] = [];
  #enforceSid: string | null;
  #nextLoginSid: string;
  #currentAccount: string;
  #clockTick = 0;

  #tasks = new Map<number, MockTaskRecord>();
  #bugs = new Map<number, MockBugRecord>();
  #stories = new Map<number, MockStoryRecord>();
  #efforts: MockEffortRecord[] = [];
  #files = new Map<number, MockFileRecord>();
  #actions: MockActionRecord[] = [];

  #nextTaskId = 1100;
  #nextBugId = 2100;
  #nextStoryId = 3100;
  #nextEffortId = 10;
  #nextFileId = 500;
  #nextActionId = 100;

  #users: Record<string, string> = {
    demo: "演示用户",
    leader: "项目负责人",
    qa1: "测试工程师",
    pm1: "产品经理",
    dev2: "协作开发",
    other_dev: "其他成员",
  };

  #projects: Record<string, string> = {
    "11": "核心交付项目",
    "12": "核心交付迭代-2",
    "99": "越界项目",
  };

  #products: Record<string, string> = {
    "8": "核心业务产品",
    "99": "越界产品",
  };

  #modules: Record<string, string> = {
    "0": "/",
    "2": "/订单模块",
    "3": "/支付模块",
  };

  #builds: Record<string, string> = {
    trunk: "主干",
    "12": "v1.2.0",
    "13": "v1.3.0",
  };

  #postLog: PostLogEntry[] = [];
  #getLog: GetLogEntry[] = [];

  constructor(options: MockServerOptions = {}) {
    this.#profile = options.profile ?? "biz413";
    this.#responseMode = options.responseMode ?? "ajax_json";
    this.#responseOptions = options.responseOptions ?? {};
    this.#enforceSid = options.enforceSid ?? null;
    this.#nextLoginSid = options.nextLoginSid ?? "sid-mock-fresh-01";
    this.#currentAccount = options.currentAccount ?? "demo";
    this.#seedDefaultState();
    this.#server = createServer((req, res) => {
      void this.#handleRequest(req, res);
    });
  }

  get port(): number {
    return this.#port;
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.#port}`;
  }

  get profile(): MockProfile {
    return this.#profile;
  }

  get postLog(): readonly PostLogEntry[] {
    return this.#postLog;
  }

  get getLog(): readonly GetLogEntry[] {
    return this.#getLog;
  }

  async start(): Promise<void> {
    if (this.#port !== 0) return;
    await new Promise<void>((resolveListen, rejectListen) => {
      this.#server.once("error", rejectListen);
      this.#server.listen(0, "127.0.0.1", () => {
        this.#server.off("error", rejectListen);
        const addr = this.#server.address();
        if (!addr || typeof addr === "string") {
          rejectListen(new Error("Mock Server 监听端口解析失败"));
          return;
        }
        this.#port = addr.port;
        resolveListen();
      });
    });
  }

  async stop(): Promise<void> {
    if (this.#port === 0) return;
    await new Promise<void>((resolveClose) => {
      this.#server.close(() => {
        this.#port = 0;
        resolveClose();
      });
    });
  }

  setProfile(profile: MockProfile): void {
    this.#profile = profile;
  }

  setResponseMode(mode: WriteResponseMode, options: ResponseModeOptions = {}): void {
    this.#responseMode = mode;
    this.#responseOptions = options;
  }

  setRouteResponseMode(
    pattern: string | RegExp,
    mode: WriteResponseMode,
    options: ResponseModeOptions = {},
  ): void {
    this.#routeOverrides.push({ pattern, mode, options });
  }

  clearRouteResponseModes(): void {
    this.#routeOverrides = [];
  }

  setEnforceSid(sid: string | null): void {
    this.#enforceSid = sid;
  }

  setNextLoginSid(sid: string): void {
    this.#nextLoginSid = sid;
  }

  clearLogs(): void {
    this.#postLog = [];
    this.#getLog = [];
  }

  reset(options?: MockServerOptions): void {
    this.expireOnMyEfforts = false;
    if (options?.profile !== undefined) this.#profile = options.profile;
    this.#responseMode = options?.responseMode ?? "ajax_json";
    this.#responseOptions = options?.responseOptions ?? {};
    this.#routeOverrides = [];
    this.#enforceSid = options?.enforceSid ?? null;
    this.#nextLoginSid = options?.nextLoginSid ?? "sid-mock-fresh-01";
    if (options?.currentAccount !== undefined) this.#currentAccount = options.currentAccount;
    this.clearLogs();
    this.#seedDefaultState();
  }

  mutateTask(id: number, patch: Partial<MockTaskRecord>): MockTaskRecord {
    const current = this.#tasks.get(id);
    if (!current) {
      throw new Error(`任务 ${id} 不存在`);
    }
    const updated = { ...current, ...patch, id };
    this.#tasks.set(id, updated);
    return { ...updated };
  }

  mutateBug(id: number, patch: Partial<MockBugRecord>): MockBugRecord {
    const current = this.#bugs.get(id);
    if (!current) {
      throw new Error(`Bug ${id} 不存在`);
    }
    const updated = { ...current, ...patch, id };
    this.#bugs.set(id, updated);
    return { ...updated };
  }

  mutateStory(id: number, patch: Partial<MockStoryRecord>): MockStoryRecord {
    const current = this.#stories.get(id);
    if (!current) {
      throw new Error(`需求 ${id} 不存在`);
    }
    const updated = { ...current, ...patch, id };
    this.#stories.set(id, updated);
    return { ...updated };
  }

  getState(): MockStateSnapshot {
    const tasks: Record<number, MockTaskRecord> = {};
    for (const [id, task] of this.#tasks.entries()) {
      tasks[id] = { ...task, mailto: [...task.mailto] };
    }
    const bugs: Record<number, MockBugRecord> = {};
    for (const [id, bug] of this.#bugs.entries()) {
      bugs[id] = {
        ...bug,
        mailto: [...bug.mailto],
        openedBuild: [...bug.openedBuild],
      };
    }
    const stories: Record<number, MockStoryRecord> = {};
    for (const [id, story] of this.#stories.entries()) {
      stories[id] = { ...story, mailto: [...story.mailto] };
    }
    return {
      tasks,
      bugs,
      stories,
      efforts: this.#efforts.map((entry) => ({ ...entry })),
      files: Array.from(this.#files.values()).map(({ bytes, ...rest }) => ({
        ...rest,
        byteLength: bytes.length,
      })),
      actions: this.#actions.map((action) => ({
        ...action,
        history: action.history.map((item) => ({ ...item })),
      })),
    };
  }

  #nextTimestamp(): string {
    this.#clockTick += 1;
    const totalSeconds = this.#clockTick;
    const minutes = Math.floor(totalSeconds / 60) % 60;
    const seconds = totalSeconds % 60;
    return `2026-12-15 11:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }

  #seedDefaultState(): void {
    this.#clockTick = 0;
    this.#nextTaskId = 1100;
    this.#nextBugId = 2100;
    this.#nextStoryId = 3100;
    this.#nextEffortId = 10;
    this.#nextFileId = 500;
    this.#nextActionId = 100;

    this.#tasks.clear();
    this.#bugs.clear();
    this.#stories.clear();
    this.#efforts = [];
    this.#files.clear();
    this.#actions = [];

    const defaultTasks: MockTaskRecord[] = [
      {
        id: 1001,
        parent: 0,
        project: 11,
        execution: 11,
        product: 8,
        module: 2,
        story: 3001,
        storyVersion: 2,
        fromBug: 0,
        name: "订单状态机联调任务",
        type: "devel",
        pri: 2,
        estimate: 6,
        consumed: 1.5,
        left: 4.5,
        deadline: "2026-12-30",
        status: "wait",
        mode: "",
        mailto: ["leader", "qa1"],
        desc: "<p>完成订单状态流转接口联调并补充单元测试。</p>",
        openedBy: "leader",
        openedDate: "2026-12-10 09:00:00",
        assignedTo: "demo",
        estStarted: "2026-12-15",
        realStarted: "",
        lastEditedBy: "leader",
        lastEditedDate: "2026-12-15 10:00:00",
        deleted: false,
      },
      {
        id: 1002,
        parent: 0,
        project: 11,
        execution: 11,
        product: 8,
        module: 2,
        story: 3001,
        storyVersion: 2,
        fromBug: 0,
        name: "历史复杂富文本编辑保护任务",
        type: "devel",
        pri: 2,
        estimate: 8,
        consumed: 2,
        left: 6,
        deadline: "2026-12-28",
        status: "doing",
        mode: "",
        mailto: ["leader"],
        desc: COMPLEX_RICH_HTML,
        openedBy: "leader",
        openedDate: "2026-12-10 09:30:00",
        assignedTo: "demo",
        estStarted: "2026-12-10",
        realStarted: "2026-12-11",
        lastEditedBy: "leader",
        lastEditedDate: "2026-12-15 10:10:00",
        deleted: false,
      },
      {
        id: 1003,
        parent: 0,
        project: 11,
        execution: 11,
        product: 8,
        module: 2,
        story: 3001,
        storyVersion: 2,
        fromBug: 0,
        name: "已完成待关闭任务",
        type: "devel",
        pri: 3,
        estimate: 4,
        consumed: 4,
        left: 0,
        deadline: "2026-12-20",
        status: "done",
        mode: "",
        mailto: [],
        desc: "<p>开发与自测均已完成。</p>",
        openedBy: "demo",
        openedDate: "2026-12-08 09:00:00",
        assignedTo: "demo",
        estStarted: "2026-12-09",
        realStarted: "2026-12-09",
        lastEditedBy: "demo",
        lastEditedDate: "2026-12-14 18:00:00",
        deleted: false,
      },
      {
        id: 1004,
        parent: 0,
        project: 11,
        execution: 11,
        product: 8,
        module: 2,
        story: 3001,
        storyVersion: 2,
        fromBug: 0,
        name: "已暂停待继续任务",
        type: "devel",
        pri: 3,
        estimate: 5,
        consumed: 2,
        left: 3,
        deadline: "2026-12-26",
        status: "pause",
        mode: "",
        mailto: [],
        desc: "<p>等待外部联调环境恢复后继续。</p>",
        openedBy: "leader",
        openedDate: "2026-12-09 09:00:00",
        assignedTo: "demo",
        estStarted: "2026-12-10",
        realStarted: "2026-12-10",
        lastEditedBy: "demo",
        lastEditedDate: "2026-12-14 17:00:00",
        deleted: false,
      },
      {
        id: 1005,
        parent: -1,
        project: 11,
        execution: 11,
        product: 8,
        module: 2,
        story: 3001,
        storyVersion: 2,
        fromBug: 0,
        name: "支付重构父任务",
        type: "devel",
        pri: 1,
        estimate: 6,
        consumed: 3,
        left: 3,
        deadline: "2026-12-31",
        status: "doing",
        mode: "",
        mailto: ["leader"],
        desc: "<p>已拆分子任务的父任务。</p>",
        openedBy: "leader",
        openedDate: "2026-12-08 09:00:00",
        assignedTo: "",
        estStarted: "2026-12-10",
        realStarted: "2026-12-11",
        lastEditedBy: "leader",
        lastEditedDate: "2026-12-15 09:30:00",
        deleted: false,
      },
      {
        id: 1006,
        parent: 1005,
        project: 11,
        execution: 11,
        product: 8,
        module: 2,
        story: 3001,
        storyVersion: 2,
        fromBug: 0,
        name: "回调验签子任务",
        type: "devel",
        pri: 1,
        estimate: 6,
        consumed: 3,
        left: 3,
        deadline: "2026-12-25",
        status: "doing",
        mode: "",
        mailto: [],
        desc: "<p>实现异步回调验签逻辑。</p>",
        openedBy: "leader",
        openedDate: "2026-12-08 10:00:00",
        assignedTo: "demo",
        estStarted: "2026-12-10",
        realStarted: "2026-12-11",
        lastEditedBy: "demo",
        lastEditedDate: "2026-12-15 09:35:00",
        deleted: false,
      },
      {
        id: 1007,
        parent: 0,
        project: 11,
        execution: 11,
        product: 8,
        module: 2,
        story: 3001,
        storyVersion: 2,
        fromBug: 0,
        name: "多人协同联调任务",
        type: "devel",
        pri: 2,
        estimate: 10,
        consumed: 2,
        left: 8,
        deadline: "2026-12-28",
        status: "doing",
        mode: "multi",
        mailto: ["leader", "dev2"],
        desc: "<p>多人协作任务，禁止拆分子任务。</p>",
        openedBy: "leader",
        openedDate: "2026-12-09 10:00:00",
        assignedTo: "demo",
        estStarted: "2026-12-12",
        realStarted: "2026-12-12",
        lastEditedBy: "leader",
        lastEditedDate: "2026-12-15 09:40:00",
        deleted: false,
      },
      {
        id: 9001,
        parent: 0,
        project: 99,
        execution: 99,
        product: 99,
        module: 0,
        story: 0,
        storyVersion: 0,
        fromBug: 0,
        name: "越界项目任务",
        type: "devel",
        pri: 3,
        estimate: 2,
        consumed: 0,
        left: 2,
        deadline: "",
        status: "wait",
        mode: "",
        mailto: [],
        desc: "<p>用于作用域越界检查测试。</p>",
        openedBy: "leader",
        openedDate: "2026-12-10 09:00:00",
        assignedTo: "demo",
        estStarted: "",
        realStarted: "",
        lastEditedBy: "leader",
        lastEditedDate: "2026-12-15 10:00:00",
        deleted: false,
      },
      {
        id: 9002,
        parent: 0,
        project: 11,
        execution: 11,
        product: 8,
        module: 2,
        story: 3001,
        storyVersion: 2,
        fromBug: 0,
        name: "他人名下任务",
        type: "devel",
        pri: 3,
        estimate: 3,
        consumed: 1,
        left: 2,
        deadline: "",
        status: "doing",
        mode: "",
        mailto: [],
        desc: "<p>用于归属权限检查测试。</p>",
        openedBy: "leader",
        openedDate: "2026-12-10 09:00:00",
        assignedTo: "other_dev",
        estStarted: "",
        realStarted: "",
        lastEditedBy: "other_dev",
        lastEditedDate: "2026-12-15 10:00:00",
        deleted: false,
      },
    ];
    for (const task of defaultTasks) {
      this.#tasks.set(task.id, task);
    }

    const defaultBugs: MockBugRecord[] = [
      {
        id: 2001,
        product: 8,
        branch: 0,
        module: 2,
        project: 11,
        plan: 3,
        story: 3001,
        storyVersion: 2,
        task: 1001,
        title: "并发提交订单时偶发状态覆盖",
        keywords: "订单,并发",
        severity: 2,
        pri: 2,
        type: "codeerror",
        os: "linux",
        browser: "chrome",
        confirmed: false,
        activatedCount: 0,
        mailto: ["dev2", "qa1"],
        openedBy: "qa1",
        openedDate: "2026-12-14 14:00:00",
        openedBuild: ["trunk", "12"],
        assignedTo: "demo",
        deadline: "2026-12-25",
        status: "active",
        resolution: "",
        resolvedBy: "",
        resolvedBuild: "",
        resolvedDate: "",
        duplicateBug: 0,
        lastEditedBy: "qa1",
        lastEditedDate: "2026-12-15 10:00:00",
        deleted: false,
        steps:
          "<p>[步骤] 并发发起两次订单状态更新请求。</p><p>[结果] 后发请求覆盖先发请求状态。</p><p>[期望] 命中并发冲突提示并拒绝覆盖。</p>",
      },
      {
        id: 2002,
        product: 8,
        branch: 0,
        module: 2,
        project: 11,
        plan: 3,
        story: 3001,
        storyVersion: 2,
        task: 1001,
        title: "已解决待关闭缺陷（测试人员创建）",
        keywords: "回归",
        severity: 3,
        pri: 3,
        type: "codeerror",
        os: "linux",
        browser: "chrome",
        confirmed: true,
        activatedCount: 0,
        mailto: [],
        openedBy: "qa1",
        openedDate: "2026-12-12 10:00:00",
        openedBuild: ["trunk"],
        assignedTo: "demo",
        deadline: "2026-12-24",
        status: "resolved",
        resolution: "fixed",
        resolvedBy: "demo",
        resolvedBuild: "12",
        resolvedDate: "2026-12-14 15:00:00",
        duplicateBug: 0,
        lastEditedBy: "demo",
        lastEditedDate: "2026-12-14 15:00:00",
        deleted: false,
        steps: "<p>[步骤] 回归验证。</p>",
      },
      {
        id: 2003,
        product: 8,
        branch: 0,
        module: 2,
        project: 11,
        plan: 3,
        story: 3001,
        storyVersion: 2,
        task: 1001,
        title: "已解决待关闭缺陷（本人创建）",
        keywords: "自测",
        severity: 3,
        pri: 3,
        type: "codeerror",
        os: "linux",
        browser: "chrome",
        confirmed: true,
        activatedCount: 0,
        mailto: [],
        openedBy: "demo",
        openedDate: "2026-12-12 11:00:00",
        openedBuild: ["trunk"],
        assignedTo: "demo",
        deadline: "2026-12-24",
        status: "resolved",
        resolution: "fixed",
        resolvedBy: "demo",
        resolvedBuild: "12",
        resolvedDate: "2026-12-14 16:00:00",
        duplicateBug: 0,
        lastEditedBy: "demo",
        lastEditedDate: "2026-12-14 16:00:00",
        deleted: false,
        steps: "<p>[步骤] 自测验证通过。</p>",
      },
      {
        id: 2004,
        product: 8,
        branch: 0,
        module: 2,
        project: 11,
        plan: 3,
        story: 3001,
        storyVersion: 2,
        task: 1001,
        title: "已关闭待激活缺陷",
        keywords: "复发",
        severity: 2,
        pri: 2,
        type: "codeerror",
        os: "linux",
        browser: "chrome",
        confirmed: true,
        activatedCount: 1,
        mailto: [],
        openedBy: "qa1",
        openedDate: "2026-12-10 11:00:00",
        openedBuild: ["12"],
        assignedTo: "demo",
        deadline: "",
        status: "closed",
        resolution: "fixed",
        resolvedBy: "demo",
        resolvedBuild: "12",
        resolvedDate: "2026-12-11 16:00:00",
        duplicateBug: 0,
        lastEditedBy: "qa1",
        lastEditedDate: "2026-12-12 16:00:00",
        deleted: false,
        steps: "<p>[步骤] 关闭后线上复现。</p>",
      },
    ];
    for (const bug of defaultBugs) {
      this.#bugs.set(bug.id, bug);
    }

    const defaultStories: MockStoryRecord[] = [
      {
        id: 3001,
        product: 8,
        branch: 0,
        module: 2,
        plan: 3,
        source: "po",
        sourceNote: "季度规划评审",
        title: "支持订单异常状态自动补偿",
        keywords: "补偿,订单",
        type: "story",
        pri: 2,
        estimate: 8,
        status: "active",
        stage: "projected",
        version: 2,
        closedReason: "",
        duplicateStory: 0,
        mailto: ["leader", "qa1"],
        openedBy: "pm1",
        openedDate: "2026-12-01 10:00:00",
        assignedTo: "demo",
        lastEditedBy: "pm1",
        lastEditedDate: "2026-12-12 16:00:00",
        deleted: false,
        spec: "<p>当外部支付回调超时时，定时任务自动查询交易状态并补偿订单状态。</p>",
        verify: "<p>1. 超时 5 分钟后自动触发补偿；2. 重复回调保证幂等。</p>",
      },
      {
        id: 3002,
        product: 8,
        branch: 0,
        module: 2,
        plan: 3,
        source: "dev",
        sourceNote: "技术评审",
        title: "草稿态待评审需求",
        keywords: "草稿",
        type: "story",
        pri: 3,
        estimate: 3,
        status: "draft",
        stage: "wait",
        version: 1,
        closedReason: "",
        duplicateStory: 0,
        mailto: [],
        openedBy: "demo",
        openedDate: "2026-12-14 09:00:00",
        assignedTo: "demo",
        lastEditedBy: "demo",
        lastEditedDate: "2026-12-14 09:00:00",
        deleted: false,
        spec: "<p>补充接口降级配置说明。</p>",
        verify: "<p>配置开关可即时生效。</p>",
      },
    ];
    for (const story of defaultStories) {
      this.#stories.set(story.id, story);
    }

    this.#files.set(101, {
      id: 101,
      objectType: "task",
      objectID: 1002,
      title: "状态矩阵图",
      extension: "png",
      mime: "image/png",
      size: SAMPLE_PNG_BYTES.length,
      bytes: Buffer.from(SAMPLE_PNG_BYTES),
    });

    this.#efforts.push({
      id: 1,
      objectType: "task",
      objectID: 1001,
      account: "demo",
      date: "2026-12-14",
      consumed: 1.5,
      left: 4.5,
      work: "梳理接口文档与字段映射",
    });

    this.#actions.push(
      {
        id: 1,
        objectType: "task",
        objectID: 1001,
        action: "opened",
        actor: "leader",
        date: "2026-12-10 09:00:00",
        comment: "创建联调任务",
        history: [],
      },
      {
        id: 10,
        objectType: "bug",
        objectID: 2001,
        action: "opened",
        actor: "qa1",
        date: "2026-12-14 14:00:00",
        comment: "测试环境复现",
        history: [],
      },
      {
        id: 20,
        objectType: "story",
        objectID: 3001,
        action: "opened",
        actor: "pm1",
        date: "2026-12-01 10:00:00",
        comment: "初始需求提交",
        history: [],
      },
    );
  }

  #addAction(
    objectType: "task" | "bug" | "story",
    objectID: number,
    action: string,
    comment: string,
    history: MockHistoryItem[] = [],
  ): MockActionRecord {
    const record: MockActionRecord = {
      id: ++this.#nextActionId,
      objectType,
      objectID,
      action,
      actor: this.#currentAccount,
      date: this.#nextTimestamp(),
      comment,
      history,
    };
    this.#actions.push(record);
    return record;
  }

  #attachFiles(
    objectType: "task" | "bug" | "story" | "upload",
    objectID: number,
    files: PostLogFile[],
    labels: string[],
  ): MockFileRecord[] {
    const saved: MockFileRecord[] = [];
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      if (!file || (file.size === 0 && file.filename.trim() === "")) continue;
      const ext = fileExtensionFromName(file.filename, file.contentType);
      const label = labels[i]?.trim();
      const title =
        label && label.length > 0
          ? label
          : file.filename.replace(/\.[^.]+$/, "") || `attachment-${this.#nextFileId + 1}`;
      const record: MockFileRecord = {
        id: ++this.#nextFileId,
        objectType,
        objectID,
        title,
        extension: ext,
        mime: file.contentType || "application/octet-stream",
        size: file.size,
        bytes: Buffer.from(file.bytes),
      };
      this.#files.set(record.id, record);
      saved.push(record);
    }
    return saved;
  }

  #sendZenTaoJson(res: ServerResponse, payload: unknown): void {
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    const data = JSON.stringify(payload);
    res.end(
      JSON.stringify({
        status: "success",
        data,
        md5: createHash("md5").update(data).digest("hex"),
      }),
    );
  }

  #sendHtml(res: ServerResponse, html: string, statusCode = 200): void {
    res.statusCode = statusCode;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(html);
  }

  #sendLoginRedirect(res: ServerResponse): void {
    const location =
      this.#profile === "oss9x"
        ? "/index.php?m=user&f=login&referer=L215LXRhc2suaHRtbA=="
        : "/user-login.html";
    res.writeHead(302, { Location: location });
    res.end();
  }

  #resolveWriteMode(
    pathname: string,
    defaultModeOverride?: WriteResponseMode,
  ): { mode: WriteResponseMode; options: ResponseModeOptions } {
    for (let i = 0; i < this.#routeOverrides.length; i++) {
      const item = this.#routeOverrides[i];
      if (item && matchesPattern(item.pattern, pathname)) {
        if (item.options.once) {
          this.#routeOverrides.splice(i, 1);
        }
        return { mode: item.mode, options: item.options };
      }
    }
    if (this.#responseMode !== "ajax_json") {
      const result = { mode: this.#responseMode, options: this.#responseOptions };
      if (this.#responseOptions.once) {
        this.#responseMode = "ajax_json";
        this.#responseOptions = {};
      }
      return result;
    }
    if (defaultModeOverride) {
      return { mode: defaultModeOverride, options: {} };
    }
    return { mode: "ajax_json", options: this.#responseOptions };
  }

  #sendPreMutationMode(
    req: IncomingMessage,
    res: ServerResponse,
    mode: WriteResponseMode,
    options: ResponseModeOptions,
    pathname: string,
  ): boolean {
    switch (mode) {
      case "disconnect":
        req.socket.destroy();
        return true;
      case "user_deny": {
        const denyPath =
          options.denyPath ??
          `/user-deny-${pathname.replace(/^\//, "").split("-")[0] ?? "action"}-write.html`;
        res.writeHead(302, { Location: denyPath });
        res.end();
        return true;
      }
      case "login_get_style": {
        const referer = options.loginReferer ?? "L3Rhc2stdmlldy0xMDAxLmh0bWw=";
        res.writeHead(302, { Location: `/index.php?m=user&f=login&referer=${referer}` });
        res.end();
        return true;
      }
      case "script_alert": {
        const msg = (options.alertMessage ?? "当前状态不允许执行此操作").replaceAll("'", "\\'");
        this.#sendHtml(res, `<script>alert('${msg}');history.back();</script>`);
        return true;
      }
      case "script_confirm": {
        const msg = (options.confirmMessage ?? "该操作存在影响，确认继续执行吗？").replaceAll(
          "'",
          "\\'",
        );
        const target = options.confirmTarget ?? `${pathname.replace(/\.json$/, ".html")}`;
        this.#sendHtml(res, `<script>if(confirm('${msg}')) location.href='${target}';</script>`);
        return true;
      }
      default:
        return false;
    }
  }

  #sendWriteSuccess(
    res: ServerResponse,
    mode: WriteResponseMode,
    options: ResponseModeOptions,
    details: {
      id?: number;
      ids?: number[];
      locate: string;
      browsePath?: string;
      extra?: Record<string, unknown>;
    },
  ): void {
    const locate = options.redirectLocation ?? details.locate;
    switch (mode) {
      case "http_302":
        res.writeHead(302, { Location: locate });
        res.end();
        return;
      case "script_locate":
        this.#sendHtml(res, `<script>parent.location='${locate}';</script>`);
        return;
      case "script_reload":
        this.#sendHtml(res, "<script>parent.location.reload();</script>");
        return;
      case "browse_redirect_without_id": {
        const browse = options.redirectLocation ?? details.browsePath ?? "/bug-browse-8.html";
        if (this.#profile === "oss125") {
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.end(JSON.stringify({ result: "success", message: "Saved", locate: browse }));
          return;
        }
        this.#sendHtml(res, `<script>parent.location='${browse}';</script>`);
        return;
      }
      default:
        this.#sendZenTaoJson(res, {
          result: "success",
          locate,
          ...(details.id !== undefined ? { id: details.id } : {}),
          ...(details.ids !== undefined ? { ids: details.ids } : {}),
          ...(details.extra ?? {}),
        });
    }
  }

  #serializeTaskView(task: MockTaskRecord): Record<string, unknown> {
    const children = Array.from(this.#tasks.values())
      .filter((item) => item.parent === task.id && !item.deleted)
      .map((child) => ({
        id: String(child.id),
        parent: String(child.parent),
        name: child.name,
        status: child.status,
        assignedTo: child.assignedTo,
        estimate: String(child.estimate),
        consumed: String(child.consumed),
        left: String(child.left),
      }));
    const files: Record<string, Record<string, string>> = {};
    for (const file of this.#files.values()) {
      if (file.objectType === "task" && file.objectID === task.id) {
        files[String(file.id)] = {
          id: String(file.id),
          title: file.title,
          extension: file.extension,
          size: String(file.size),
        };
      }
    }
    const actions: Record<string, unknown> = {};
    for (const action of this.#actions) {
      if (action.objectType === "task" && action.objectID === task.id) {
        actions[String(action.id)] = {
          id: String(action.id),
          actor: action.actor,
          action: action.action,
          date: action.date,
          comment: action.comment,
          history: action.history,
        };
      }
    }
    const efforts = this.#efforts
      .filter((item) => item.objectType === "task" && item.objectID === task.id)
      .map((item) => ({
        id: String(item.id),
        account: item.account,
        date: item.date,
        consumed: String(item.consumed),
        left: String(item.left),
        work: item.work,
      }));
    const taskPayload: Record<string, unknown> = {
      id: String(task.id),
      project: String(task.project),
      product: String(task.product),
      module: String(task.module),
      story: String(task.story),
      storyVersion: String(task.storyVersion),
      fromBug: String(task.fromBug),
      name: task.name,
      type: task.type,
      pri: String(task.pri),
      estimate: String(task.estimate),
      consumed: String(task.consumed),
      left: String(task.left),
      deadline: task.deadline || "0000-00-00",
      status: task.status,
      mailto: task.mailto.join(","),
      desc: task.desc,
      openedBy: task.openedBy,
      openedDate: task.openedDate,
      assignedTo: task.assignedTo,
      estStarted: task.estStarted || "0000-00-00",
      realStarted: task.realStarted || "0000-00-00",
      lastEditedBy: task.lastEditedBy,
      lastEditedDate: task.lastEditedDate,
      deleted: task.deleted ? "1" : "0",
      files,
    };
    if (this.#profile !== "oss9x") {
      taskPayload.parent = String(task.parent);
      taskPayload.mode = task.mode;
      taskPayload.children = children;
    }
    if (this.#profile === "modern15x") {
      taskPayload.execution = String(task.execution);
    }
    return {
      task: taskPayload,
      users: this.#users,
      projects: this.#projects,
      products: this.#products,
      modules: this.#modules,
      actions,
      efforts,
    };
  }

  #serializeBugView(bug: MockBugRecord): Record<string, unknown> {
    const files: Record<string, Record<string, string>> = {};
    for (const file of this.#files.values()) {
      if (file.objectType === "bug" && file.objectID === bug.id) {
        files[String(file.id)] = {
          id: String(file.id),
          title: file.title,
          extension: file.extension,
          size: String(file.size),
        };
      }
    }
    const actions: Record<string, unknown> = {};
    for (const action of this.#actions) {
      if (action.objectType === "bug" && action.objectID === bug.id) {
        actions[String(action.id)] = {
          id: String(action.id),
          actor: action.actor,
          action: action.action,
          date: action.date,
          comment: action.comment,
          history: action.history,
        };
      }
    }
    const efforts = this.#efforts
      .filter((item) => item.objectType === "bug" && item.objectID === bug.id)
      .map((item) => ({
        id: String(item.id),
        account: item.account,
        date: item.date,
        consumed: String(item.consumed),
        left: String(item.left),
        work: item.work,
      }));
    const bugPayload: Record<string, unknown> = {
      id: String(bug.id),
      product: String(bug.product),
      module: String(bug.module),
      project: String(bug.project),
      plan: String(bug.plan),
      story: String(bug.story),
      storyVersion: String(bug.storyVersion),
      task: String(bug.task),
      title: bug.title,
      keywords: bug.keywords,
      severity: String(bug.severity),
      pri: String(bug.pri),
      type: bug.type,
      os: bug.os,
      browser: bug.browser,
      confirmed: bug.confirmed ? "1" : "0",
      activatedCount: String(bug.activatedCount),
      mailto: bug.mailto.join(","),
      openedBy: bug.openedBy,
      openedDate: bug.openedDate,
      openedBuild: bug.openedBuild.join(","),
      assignedTo: bug.assignedTo,
      deadline: bug.deadline || "0000-00-00",
      status: bug.status,
      resolution: bug.resolution,
      resolvedBy: bug.resolvedBy,
      resolvedBuild: bug.resolvedBuild,
      resolvedDate: bug.resolvedDate || "0000-00-00 00:00:00",
      duplicateBug: String(bug.duplicateBug),
      lastEditedBy: bug.lastEditedBy,
      lastEditedDate: bug.lastEditedDate,
      deleted: bug.deleted ? "1" : "0",
      steps: bug.steps,
      files,
    };
    if (this.#profile !== "oss9x") {
      bugPayload.branch = String(bug.branch);
    }
    return {
      bug: bugPayload,
      users: this.#users,
      products: this.#products,
      projects: this.#projects,
      modules: this.#modules,
      actions,
      efforts,
    };
  }

  #serializeStoryView(story: MockStoryRecord): Record<string, unknown> {
    const files: Record<string, Record<string, string>> = {};
    for (const file of this.#files.values()) {
      if (file.objectType === "story" && file.objectID === story.id) {
        files[String(file.id)] = {
          id: String(file.id),
          title: file.title,
          extension: file.extension,
          size: String(file.size),
        };
      }
    }
    const actions: Record<string, unknown> = {};
    for (const action of this.#actions) {
      if (action.objectType === "story" && action.objectID === story.id) {
        actions[String(action.id)] = {
          id: String(action.id),
          actor: action.actor,
          action: action.action,
          date: action.date,
          comment: action.comment,
          history: action.history,
        };
      }
    }
    return {
      story: {
        id: String(story.id),
        product: String(story.product),
        branch: String(story.branch),
        module: String(story.module),
        plan: String(story.plan),
        source: story.source,
        sourceNote: story.sourceNote,
        title: story.title,
        keywords: story.keywords,
        type: story.type,
        pri: String(story.pri),
        estimate: String(story.estimate),
        status: story.status,
        stage: story.stage,
        version: String(story.version),
        closedReason: story.closedReason,
        duplicateStory: String(story.duplicateStory),
        mailto: story.mailto.join(","),
        openedBy: story.openedBy,
        openedDate: story.openedDate,
        assignedTo: story.assignedTo,
        lastEditedBy: story.lastEditedBy,
        lastEditedDate: story.lastEditedDate,
        deleted: story.deleted ? "1" : "0",
        spec: story.spec,
        verify: story.verify,
        files,
      },
      users: this.#users,
      products: this.#products,
      modules: this.#modules,
      actions,
    };
  }

  #userOptionList(includeEmpty = true): Array<[string, string]> {
    const list: Array<[string, string]> = includeEmpty ? [["", ""]] : [];
    for (const [account, realname] of Object.entries(this.#users)) {
      if (account === "other_dev") continue;
      list.push([account, realname]);
    }
    return list;
  }

  #moduleOptionList(): Array<[string, string]> {
    return Object.entries(this.#modules);
  }

  #buildOptionList(): Array<[string, string]> {
    if (this.#profile === "enterprise-custom") {
      return [["rel-2026-q4", "2026 Q4 发布版"]];
    }
    return Object.entries(this.#builds);
  }

  #formTagOpen(action: string, multipart = false): string {
    const enctype = multipart ? ' enctype="multipart/form-data"' : "";
    if (this.#profile === "oss11x" || this.#profile === "oss9x") {
      return `<form method="post" target="hiddenwin"${enctype} action="${escapeHtml(action)}">`;
    }
    return `<form id="ajaxForm" class="main-form" method="post"${enctype} action="${escapeHtml(action)}">`;
  }

  async #handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawUrl = req.url ?? "/";
    const parsedUrl = new URL(rawUrl, "http://127.0.0.1");
    const pathname = parsedUrl.pathname;
    const search = parsedUrl.search;
    const cookie = String(req.headers.cookie ?? "");

    if (req.method === "POST") {
      await this.#handlePost(req, res, rawUrl, pathname, search, cookie);
      return;
    }

    this.#getLog.push({
      method: "GET",
      path: rawUrl,
      pathname,
      search,
      headers: { ...req.headers },
      cookie,
    });

    if (pathname === "/user-logout.json") {
      this.#sendZenTaoJson(res, {});
      return;
    }

    if (this.#enforceSid && cookie !== `zentaosid=${this.#enforceSid}`) {
      this.#sendLoginRedirect(res);
      return;
    }

    this.#handleGet(res, pathname);
  }

  #handleGet(res: ServerResponse, pathname: string): void {
    // 1. 详情与列表 JSON
    let match = /^\/(task|bug|story)-view-(\d+)\.json$/.exec(pathname);
    if (match) {
      const kind = match[1];
      const id = Number(match[2]);
      if (kind === "task") {
        const task = this.#tasks.get(id);
        if (!task) {
          this.#sendZenTaoJson(res, { task: false });
          return;
        }
        this.#sendZenTaoJson(res, this.#serializeTaskView(task));
        return;
      }
      if (kind === "bug") {
        const bug = this.#bugs.get(id);
        if (!bug) {
          this.#sendZenTaoJson(res, { bug: false });
          return;
        }
        this.#sendZenTaoJson(res, this.#serializeBugView(bug));
        return;
      }
      const story = this.#stories.get(id);
      if (!story) {
        this.#sendZenTaoJson(res, { story: false });
        return;
      }
      this.#sendZenTaoJson(res, this.#serializeStoryView(story));
      return;
    }

    match = /^\/my-(task|bug|story)(?:-([a-zA-Z]+))?.*\.json$/.exec(pathname);
    if (match) {
      const kind = match[1];
      const role = match[2] ?? "assignedTo";
      const paging = /-id_desc-\d+-(\d+)-(\d+)\.json$/.exec(pathname);
      const limit = Number(paging?.[1] ?? 20);
      const offset = (Number(paging?.[2] ?? 1) - 1) * limit;
      const filterByRole = (
        openedBy: string,
        assignedTo: string,
        resolvedBy = "",
        finishedBy = "",
      ): boolean => {
        if (role === "openedBy") return openedBy === this.#currentAccount;
        if (role === "assignedTo") return assignedTo === this.#currentAccount;
        if (role === "resolvedBy") return resolvedBy === this.#currentAccount;
        if (role === "finishedBy") return finishedBy === this.#currentAccount;
        return true;
      };
      if (kind === "task") {
        const tasks = Array.from(this.#tasks.values())
          .filter(
            (item) =>
              !item.deleted &&
              filterByRole(
                item.openedBy,
                item.assignedTo,
                "",
                item.status === "done" || item.status === "closed" ? item.lastEditedBy : "",
              ),
          )
          .sort((a, b) => b.id - a.id)
          .map((item) => ({
            id: String(item.id),
            name: item.name,
            status: item.status,
            project: String(item.project),
            parent: String(item.parent),
            story: String(item.story),
            product: String(item.product),
            assignedTo: item.assignedTo,
            openedBy: item.openedBy,
            openedDate: item.openedDate,
            lastEditedDate: item.lastEditedDate,
            estimate: String(item.estimate),
            consumed: String(item.consumed),
            left: String(item.left),
          }));
        this.#sendZenTaoJson(res, {
          tasks: tasks.slice(offset, offset + limit),
          users: this.#users,
          projects: this.#projects,
          products: this.#products,
          pager: { recTotal: String(tasks.length) },
        });
        return;
      }
      if (kind === "bug") {
        const bugs = Array.from(this.#bugs.values())
          .filter(
            (item) =>
              !item.deleted && filterByRole(item.openedBy, item.assignedTo, item.resolvedBy),
          )
          .sort((a, b) => b.id - a.id)
          .map((item) => ({
            id: String(item.id),
            title: item.title,
            status: item.status,
            product: String(item.product),
            project: String(item.project),
            module: String(item.module),
            severity: String(item.severity),
            pri: String(item.pri),
            confirmed: item.confirmed ? "1" : "0",
            assignedTo: item.assignedTo,
            openedBy: item.openedBy,
            openedDate: item.openedDate,
            openedBuild: item.openedBuild.join(","),
            lastEditedDate: item.lastEditedDate,
          }));
        this.#sendZenTaoJson(res, {
          bugs: bugs.slice(offset, offset + limit),
          users: this.#users,
          products: this.#products,
          projects: this.#projects,
          pager: { recTotal: String(bugs.length) },
        });
        return;
      }
      const stories = Array.from(this.#stories.values())
        .filter((item) => !item.deleted && filterByRole(item.openedBy, item.assignedTo))
        .sort((a, b) => b.id - a.id)
        .map((item) => ({
          id: String(item.id),
          title: item.title,
          status: item.status,
          product: String(item.product),
          version: String(item.version),
          assignedTo: item.assignedTo,
          openedBy: item.openedBy,
          openedDate: item.openedDate,
          lastEditedDate: item.lastEditedDate,
        }));
      const page = stories.slice(offset, offset + limit);
      this.#sendZenTaoJson(res, {
        stories:
          this.#profile === "oss125" ? Object.fromEntries(page.map((row) => [row.id, row])) : page,
        users: this.#users,
        products: this.#products,
        pager: { recTotal: String(stories.length) },
      });
      return;
    }

    const taskList = /^\/project-task-(\d+)-all-0-id_desc-0-(\d+)-(\d+)\.json$/.exec(pathname);
    const bugList = /^\/bug-browse-(\d+)-0-all-0-id_desc-0-(\d+)-(\d+)\.json$/.exec(pathname);
    const storyList =
      /^\/product-browse-(\d+)-0-allstory-0-story-id_desc-0-(\d+)-(\d+)\.json$/.exec(pathname);
    const list = taskList ?? bugList ?? storyList;
    if (list) {
      const container = Number(list[1]);
      const limit = Number(list[2]);
      const offset = (Number(list[3]) - 1) * limit;
      const rows = taskList
        ? Array.from(this.#tasks.values()).filter((row) => row.project === container)
        : bugList
          ? Array.from(this.#bugs.values()).filter((row) => row.product === container)
          : Array.from(this.#stories.values()).filter((row) => row.product === container);
      const visible = rows.filter((row) => !row.deleted).sort((a, b) => b.id - a.id);
      const page = visible.slice(offset, offset + limit);
      this.#sendZenTaoJson(res, {
        [taskList ? "projectID" : "productID"]: String(container),
        [taskList ? "tasks" : bugList ? "bugs" : "stories"]: bugList
          ? page
          : Object.fromEntries(page.map((row) => [row.id, row])),
        users: this.#users,
        products: this.#products,
        projects: this.#projects,
        modules: this.#modules,
        pager: { recTotal: String(visible.length) },
      });
      return;
    }

    const projectList = /^\/project-all-all-0-id_desc-0-0-(\d+)-(\d+)\.json$/.exec(pathname);
    const productList = /^\/product-all-0-0-all-id_desc-0-(\d+)-(\d+)\.json$/.exec(pathname);
    const directory = projectList ?? productList;
    if (directory) {
      const limit = Number(directory[1]);
      const offset = (Number(directory[2]) - 1) * limit;
      const rows = Object.entries(projectList ? this.#projects : this.#products)
        .map(([id, name]) => ({ id, name, status: projectList ? "doing" : "normal" }))
        .sort((a, b) => Number(b.id) - Number(a.id));
      this.#sendZenTaoJson(res, {
        [projectList ? "projectStats" : "productStats"]: rows.slice(offset, offset + limit),
        pager: { recTotal: String(rows.length) },
      });
      return;
    }

    if (pathname === "/project-team-99.json") {
      res.writeHead(302, { Location: "/user-deny-project-team.html" });
      res.end();
      return;
    }
    if (pathname === "/project-team-11.json") {
      this.#sendZenTaoJson(res, {
        project: { id: "11" },
        teamMembers: {
          demo: {
            root: "11",
            account: "demo",
            realname: "演示用户",
            email: "hidden@example.invalid",
            mobile: "mock-mobile",
          },
          qa1: { root: "11", account: "qa1", realname: "测试工程师", email: "qa@example.invalid" },
        },
      });
      return;
    }

    if (/^\/my-effort-all-date_desc-0-\d+-1\.json$/.test(pathname)) {
      if (this.expireOnMyEfforts) {
        this.#sendHtml(res, "", 401);
        return;
      }
      if (this.#profile === "oss125") {
        this.#sendHtml(res, "<h1>404 Not Found</h1>", 404);
        return;
      }
      this.#sendZenTaoJson(res, {
        efforts: [
          {
            id: 11,
            objectType: "task",
            objectID: "1001",
            date: "2026-12-01",
            work: "检查 List<User> {12.png}",
            consumed: "0.5",
          },
        ],
        pager: { recTotal: "1", pageID: "1" },
      });
      return;
    }

    if (pathname === "/testcase-browse-8-0-all-0-id_desc-0-20-1.json") {
      this.#sendZenTaoJson(res, {
        productID: "8",
        cases: { 41: { id: 41, title: "订单校验", status: "normal", product: 8 } },
        pager: { recTotal: 1 },
      });
      return;
    }
    if (pathname === "/testcase-view-41.json") {
      this.#sendZenTaoJson(res, {
        case: {
          id: 41,
          title: "订单校验",
          product: 8,
          status: "normal",
          steps: [{ id: 42, desc: "提交订单", expect: "<p>显示订单号 {13.png}</p>" }],
        },
      });
      return;
    }

    if (pathname === "/product-build-8-0.json") {
      this.#sendZenTaoJson(res, {
        product: { id: "8" },
        builds: { 12: { id: "12", name: this.#builds["12"], product: "8", project: "11" } },
      });
      return;
    }
    if (pathname === "/build-view-12.html") {
      this.#sendHtml(
        res,
        `<div id="mainContent">
        <a data-toggle="dropdown"><span class="label-id">12</span> ${this.#builds["12"]}</a>
        <form><table id="storyList"><tr><td><a href="/story-view-3001.html">订单补偿</a></td></tr></table></form>
        <form><table id="bugList"></table></form>
      </div>`,
      );
      return;
    }

    if (pathname === "/project-build-11-all-0.json") {
      this.#sendZenTaoJson(res, {
        projectID: "11",
        projectBuilds: {
          "8": [{ id: "12", name: this.#builds["12"], product: "8", project: "11" }],
          "99": [{ id: "13", name: this.#builds["13"], product: "99", project: "11" }],
        },
      });
      return;
    }

    // 2. 附件读取
    match = /^\/file-(?:read|download)-(\d+)\.(?:html|json|png|jpe?g|gif|webp|txt|log)$/i.exec(
      pathname,
    );
    if (match) {
      const file = this.#files.get(Number(match[1]));
      if (!file) {
        res.statusCode = 404;
        res.end("file not found");
        return;
      }
      res.statusCode = 200;
      res.setHeader("Content-Type", file.mime);
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${file.title}.${file.extension}"`,
      );
      res.end(file.bytes);
      return;
    }

    // 3. 评论详情页表单
    match = /^\/(task|bug|story)-view-(\d+)\.html$/.exec(pathname);
    if (match) {
      const kind = match[1];
      const id = Number(match[2]);
      if (this.#profile === "biz413") {
        this.#sendHtml(
          res,
          `<div id="mainContent"><div class="main-col"><div class="detail-content">单据详情</div></div></div>
          <script>$('.action').on('click', function () {
            if (confirm("继续？")) location.href = "/index.html";
            else alert("未执行");
          });</script><script>function onSaved() { location.reload(); }</script>`,
        );
        return;
      }
      this.#sendHtml(
        res,
        `${this.#formTagOpen(`/action-comment-${kind}-${id}.html`)}<textarea name="comment"></textarea><input type="hidden" name="uid" value="comment-uid-${id}" /></form>`,
      );
      return;
    }

    // 4. 任务相关表单
    match = /^\/task-start-(\d+)\.html$/.exec(pathname);
    if (match) {
      const id = Number(match[1]);
      const task = this.#tasks.get(id);
      if (!task) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      this.#sendHtml(
        res,
        `${this.#formTagOpen(`/task-start-${id}.html`)}<input name="realStarted" value="${escapeHtml(task.realStarted || "2026-12-15")}" /><input name="consumed" value="${task.consumed}" /><input name="left" value="${task.left}" required /><textarea name="comment"></textarea><input type="hidden" name="uid" value="start-uid-${id}" /></form>`,
      );
      return;
    }

    match = /^\/task-finish-(\d+)\.html$/.exec(pathname);
    if (match) {
      const id = Number(match[1]);
      const task = this.#tasks.get(id);
      if (!task) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      const currentConsumedField =
        this.#profile === "oss11x" || this.#profile === "oss9x"
          ? ""
          : '<input name="currentConsumed" value="0" />';
      this.#sendHtml(
        res,
        `${this.#formTagOpen(`/task-finish-${id}.html`)}${currentConsumedField}<input name="consumed" value="${task.consumed}" /><input name="finishedDate" value="2026-12-15" /><select name="assignedTo">${renderOptions(this.#userOptionList(false), task.openedBy || "leader")}</select><textarea name="comment"></textarea><input type="hidden" name="uid" value="finish-uid-${id}" /></form>`,
      );
      return;
    }

    match = /^\/task-assignTo-(?:(\d+)-)?(\d+)\.html$/.exec(pathname);
    if (match) {
      const projectId = match[1] ? Number(match[1]) : undefined;
      const taskId = Number(match[2]);
      const task = this.#tasks.get(taskId);
      if (!task) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      const resolvedProject = projectId && projectId > 0 ? projectId : task.project;
      const actionPath =
        this.#profile === "modern15x"
          ? `/task-assignTo-${taskId}.html`
          : `/task-assignTo-${resolvedProject}-${taskId}.html`;
      this.#sendHtml(
        res,
        `${this.#formTagOpen(actionPath)}<table><tr><th>指派给</th><td><select name="assignedTo">${renderOptions(this.#userOptionList(true), task.assignedTo)}</select></td></tr><tr><th class="required">预计剩余</th><td><input name="left" value="${task.left}" required /></td></tr><tr><th>抄送给</th><td><select name="mailto[]" multiple="multiple">${renderOptions(this.#userOptionList(false), task.mailto)}</select></td></tr><tr><th>备注</th><td><textarea name="comment"></textarea></td></tr></table><input type="hidden" name="uid" value="assign-uid-${taskId}" /><input type="hidden" name="token" value="csrf-assign-${taskId}" /></form>`,
      );
      return;
    }

    match = /^\/task-(pause|close|cancel)-(\d+)\.html$/.exec(pathname);
    if (match) {
      const action = match[1];
      const id = Number(match[2]);
      if (!this.#tasks.has(id)) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      this.#sendHtml(
        res,
        `${this.#formTagOpen(`/task-${action}-${id}.html`)}<textarea name="comment"></textarea><input type="hidden" name="uid" value="${action}-uid-${id}" /></form>`,
      );
      return;
    }

    match = /^\/task-restart-(\d+)\.html$/.exec(pathname);
    if (match) {
      const id = Number(match[1]);
      const task = this.#tasks.get(id);
      if (!task) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      this.#sendHtml(
        res,
        `${this.#formTagOpen(`/task-restart-${id}.html`)}<input name="realStarted" value="${escapeHtml(task.realStarted || "2026-12-15")}" /><input name="consumed" value="${task.consumed}" /><input name="left" value="${task.left}" required /><textarea name="comment"></textarea><input type="hidden" name="uid" value="restart-uid-${id}" /></form>`,
      );
      return;
    }

    match = /^\/task-activate-(\d+)\.html$/.exec(pathname);
    if (match) {
      const id = Number(match[1]);
      const task = this.#tasks.get(id);
      if (!task) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      this.#sendHtml(
        res,
        `${this.#formTagOpen(`/task-activate-${id}.html`)}<select name="assignedTo">${renderOptions(this.#userOptionList(false), task.assignedTo || "demo")}</select><input name="left" value="${task.left || 2}" required /><textarea name="comment"></textarea><input type="hidden" name="uid" value="activate-uid-${id}" /></form>`,
      );
      return;
    }

    match = /^\/task-recordEstimate-(\d+)\.html$/.exec(pathname);
    if (match) {
      const id = Number(match[1]);
      if (!this.#tasks.has(id)) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      if (this.#profile === "biz413") {
        res.writeHead(302, { Location: `/effort-createForObject-task-${id}.html?onlybody=yes` });
        res.end();
        return;
      }
      this.#sendHtml(
        res,
        `${this.#formTagOpen(`/task-recordEstimate-${id}.html`)}<input type="hidden" name="id[]" value="1" /><input name="dates[]" value="2026-12-15" required /><input name="consumed[]" value="" required /><input name="left[]" value="" required /><input name="work[]" value="" /><input type="hidden" name="uid" value="estimate-uid-${id}" /></form>`,
      );
      return;
    }

    match = /^\/task-create(?:-(\d+)(?:-(\d+))?(?:-(\d+))?)?\.html$/.exec(pathname);
    if (match) {
      const projectId = match[1] ?? "11";
      const storyId = match[2] ?? "0";
      const moduleId = match[3] ?? "0";
      const biz = this.#profile === "biz413";
      // 生产页没有 action。以合成的重复行模拟选模块后减少的 180 个控件，避免携带真实成员信息。
      const form = biz
        ? '<form id="ajaxForm" method="post" enctype="multipart/form-data">'
        : this.#formTagOpen(`/task-create-${projectId}-${storyId}-${moduleId}.html`, true);
      const repeated = biz
        ? '<tr><td><select name="team[]"></select><input name="teamEstimate[]" /><input name="teamLeft[]" /><input name="teamConsumed[]" /><input name="teamStart[]" /><input name="teamEnd[]" /></td></tr>'.repeat(
            moduleId === "0" ? 31 : 1,
          )
        : "";
      const storyOptions =
        biz && storyId === "0"
          ? '<option value="0" selected></option>'
          : renderOptions(
              [
                ["0", ""],
                ["3001", "测试需求"],
              ],
              storyId,
            );
      const executionField =
        this.#profile === "modern15x"
          ? `<tr><th class="required">所属执行</th><td><select name="execution" required><option value="${escapeHtml(projectId)}" selected>核心交付迭代-1</option><option value="12">核心交付迭代-2</option></select></td></tr>`
          : "";
      const customRequiredField =
        this.#profile === "enterprise-custom"
          ? '<tr><th class="required">审批单号</th><td><input name="custom_approval_no" value="" required /></td></tr>'
          : "";
      this.#sendHtml(
        res,
        `${form}<table>${repeated}<tr><th class="required">所属项目</th><td><select name="project"><option value="${escapeHtml(projectId)}" selected>核心交付项目</option></select></td></tr>${executionField}<tr><th class="required">任务类型</th><td><select name="type" required>${renderOptions(
          [
            ["devel", "开发"],
            ["test", "测试"],
            ["design", "设计"],
            ["study", "研究"],
            ["discuss", "讨论"],
            ["ui", "界面"],
            ["affair", "事务"],
            ["misc", "其他"],
          ],
          "devel",
        )}</select></td></tr><tr><th>所属模块</th><td><select name="module">${renderOptions(this.#moduleOptionList(), moduleId)}</select></td></tr><tr><th>指派给</th><td><select name="assignedTo[]">${renderOptions(this.#userOptionList(true), "")}</select></td></tr><tr><th>相关需求</th><td><select name="story">${storyOptions}</select></td></tr><tr><th class="required">任务名称</th><td><input name="name" value="" required /></td></tr>${customRequiredField}<tr><th>优先级</th><td><select name="pri">${renderOptions(
          [
            ["1", "1"],
            ["2", "2"],
            ["3", "3"],
            ["4", "4"],
          ],
          "3",
        )}</select></td></tr><tr><th>最初预计</th><td><input name="estimate" value="0" /></td></tr><tr><th>预计开始</th><td><input name="estStarted" value="" /></td></tr><tr><th>截止日期</th><td><input name="deadline" value="" /></td></tr><tr><th>任务描述</th><td><textarea name="desc"></textarea></td></tr><tr><th>抄送给</th><td><select name="mailto[]" multiple="multiple">${renderOptions(this.#userOptionList(false), [])}</select></td></tr><tr><th>附件</th><td><input type="file" name="files[]" /><input name="labels[]" value="" /></td></tr></table><input type="hidden" name="uid" value="task-create-uid" />${biz ? "" : '<input type="hidden" name="token" value="csrf-task-create" />'}</form>`,
      );
      return;
    }

    match = /^\/task-batchCreate-(\d+)(?:-(\d+))?(?:-(\d+))?(?:-(\d+))?\.html$/.exec(pathname);
    if (match) {
      if (this.#profile === "oss9x") {
        this.#sendHtml(res, "<h1>404 Not Found</h1>", 404);
        return;
      }
      const projectId = match[1] ?? "11";
      const storyId = match[2] ?? "0";
      const moduleId = match[3] ?? "0";
      const parentId = match[4] ?? "0";
      this.#sendHtml(
        res,
        `${this.#formTagOpen(`/task-batchCreate-${projectId}-${storyId}-${moduleId}-${parentId}.html`)}<table><tr><td><select name="module[0]">${renderOptions(this.#moduleOptionList(), moduleId !== "0" ? moduleId : "2")}</select></td><td><select name="story[0]"><option value="${escapeHtml(storyId)}" selected>${escapeHtml(storyId)}</option></select></td><td><input name="name[0]" value="" required /></td><td><select name="type[0]" required>${renderOptions(
          [
            ["devel", "开发"],
            ["test", "测试"],
            ["design", "设计"],
            ["misc", "其他"],
          ],
          "devel",
        )}</select></td><td><select name="assignedTo[0]">${renderOptions(this.#userOptionList(true), "")}</select></td><td><input name="estimate[0]" value="" /></td><td><input name="estStarted[0]" value="" /></td><td><input name="deadline[0]" value="" /></td><td><textarea name="desc[0]"></textarea></td><td><select name="pri[0]">${renderOptions(
          [
            ["1", "1"],
            ["2", "2"],
            ["3", "3"],
            ["4", "4"],
          ],
          "3",
        )}</select></td></tr></table><input type="hidden" name="parent[0]" value="${escapeHtml(parentId)}" /><input type="hidden" name="uid" value="task-batch-uid" /></form>`,
      );
      return;
    }

    match = /^\/task-edit-(\d+)\.html$/.exec(pathname);
    if (match) {
      const id = Number(match[1]);
      const task = this.#tasks.get(id);
      if (!task) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      const executionField =
        this.#profile === "modern15x"
          ? `<tr><th class="required">所属执行</th><td><select name="execution" required><option value="${task.execution}" selected>核心交付迭代-1</option><option value="12">核心交付迭代-2</option></select></td></tr>`
          : "";
      this.#sendHtml(
        res,
        `${this.#formTagOpen(`/task-edit-${id}.html`, true)}<table>${executionField}<tr><th class="required">任务名称</th><td><input name="name" value="${escapeHtml(task.name)}" required /></td></tr><tr><th>所属项目</th><td><select name="project"><option value="${task.project}" selected>核心交付项目</option></select></td></tr><tr><th>所属模块</th><td><select name="module">${renderOptions(this.#moduleOptionList(), String(task.module))}</select></td></tr><tr><th>相关需求</th><td><select name="story"><option value="0"${task.story === 0 ? " selected" : ""}></option><option value="3001"${task.story === 3001 ? " selected" : ""}>3001</option></select></td></tr><tr><th>父任务</th><td><input name="parent" value="${task.parent}" /></td></tr><tr><th>指派给</th><td><select name="assignedTo">${renderOptions(this.#userOptionList(true), task.assignedTo)}</select></td></tr><tr><th class="required">任务类型</th><td><select name="type" required>${renderOptions(
          [
            ["devel", "开发"],
            ["test", "测试"],
            ["design", "设计"],
            ["study", "研究"],
            ["misc", "其他"],
          ],
          task.type,
        )}</select></td></tr><tr><th>任务状态</th><td><select name="status">${renderOptions(
          [
            ["wait", "未开始"],
            ["doing", "进行中"],
            ["done", "已完成"],
            ["pause", "已暂停"],
            ["cancel", "已取消"],
            ["closed", "已关闭"],
          ],
          task.status,
        )}</select></td></tr><tr><th>优先级</th><td><select name="pri">${renderOptions(
          [
            ["1", "1"],
            ["2", "2"],
            ["3", "3"],
            ["4", "4"],
          ],
          String(task.pri),
        )}</select></td></tr><tr><th>最初预计</th><td><input name="estimate" value="${task.estimate}" /></td></tr><tr><th>总计消耗</th><td><input type="hidden" name="consumed" value="${task.consumed}" /></td></tr><tr><th>预计剩余</th><td><input name="left" value="${task.left}" /></td></tr><tr><th>预计开始</th><td><input name="estStarted" value="${escapeHtml(task.estStarted)}" /></td></tr><tr><th>实际开始</th><td><input name="realStarted" value="${escapeHtml(task.realStarted)}" /></td></tr><tr><th>截止日期</th><td><input name="deadline" value="${escapeHtml(task.deadline)}" /></td></tr><tr><th>任务描述</th><td><textarea name="desc">${escapeHtml(task.desc)}</textarea></td></tr><tr><th>抄送给</th><td><select name="mailto[]" multiple="multiple">${renderOptions(this.#userOptionList(false), task.mailto)}</select></td></tr><tr><th>附件</th><td><input type="file" name="files[]" /><input name="labels[]" value="" /></td></tr><tr><th>备注</th><td><textarea name="comment"></textarea></td></tr></table><input type="hidden" name="lastEditedDate" value="${escapeHtml(task.lastEditedDate)}" /><input type="hidden" name="uid" value="task-edit-uid-${id}" /><input type="hidden" name="token" value="csrf-task-edit-${id}" /></form>`,
      );
      return;
    }

    // 5. 企业版工时表单
    match = /^\/effort-createForObject-(task|bug)-(\d+)\.html$/.exec(pathname);
    if (match) {
      if (this.#profile === "oss125" || this.#profile === "oss9x") {
        this.#sendHtml(res, "<h1>404 Not Found</h1>", 404);
        return;
      }
      const entity = match[1];
      const id = Number(match[2]);
      const leftField = entity === "task" ? '<input name="left[]" value="" />' : "";
      this.#sendHtml(
        res,
        `${this.#formTagOpen(`/effort-createForObject-${entity}-${id}.html`)}<input name="id[]" value="" /><input name="dates[]" value="2026-12-15" /><input name="consumed[]" value="" />${leftField}<input name="work[]" value="" /><input name="objectType[]" value="${entity}" /><input name="objectID[]" value="${id}" /></form>`,
      );
      return;
    }

    // 6. Bug 相关表单
    match = /^\/bug-resolve-(\d+)\.html$/.exec(pathname);
    if (match) {
      const id = Number(match[1]);
      const bug = this.#bugs.get(id);
      if (!bug) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      const resolutions: Array<[string, string]> =
        this.#profile === "enterprise-custom"
          ? [
              ["fixed", "已解决"],
              ["bydesign", "设计如此"],
            ]
          : [
              ["fixed", "已解决"],
              ["duplicate", "重复Bug"],
              ["bydesign", "设计如此"],
              ["external", "外部原因"],
              ["notrepro", "无法重现"],
              ["postponed", "延期处理"],
              ["willnotfix", "不予解决"],
            ];
      const builds = this.#buildOptionList();
      this.#sendHtml(
        res,
        `${this.#formTagOpen(`/bug-resolve-${id}.html`)}<select name="resolution" required>${renderOptions(resolutions, "fixed")}</select><select name="resolvedBuild" required>${renderOptions(builds, builds[0]?.[0] ?? "trunk")}</select><input name="duplicateBug" value="" /><input name="resolvedDate" value="2026-12-15" /><select name="assignedTo">${renderOptions(this.#userOptionList(false), bug.openedBy || "qa1")}</select><textarea name="comment"></textarea><input type="hidden" name="uid" value="resolve-uid-${id}" /></form>`,
      );
      return;
    }

    match = /^\/bug-assignTo-(\d+)\.html$/.exec(pathname);
    if (match) {
      const id = Number(match[1]);
      const bug = this.#bugs.get(id);
      if (!bug) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      this.#sendHtml(
        res,
        `${this.#formTagOpen(`/bug-assignTo-${id}.html`)}<select name="assignedTo">${renderOptions(this.#userOptionList(true), bug.assignedTo)}</select><select name="mailto[]" multiple="multiple">${renderOptions(this.#userOptionList(false), bug.mailto)}</select><textarea name="comment"></textarea><input type="hidden" name="uid" value="bug-assign-uid-${id}" /></form>`,
      );
      return;
    }

    match = /^\/bug-confirmBug-(\d+)\.html$/.exec(pathname);
    if (match) {
      const id = Number(match[1]);
      const bug = this.#bugs.get(id);
      if (!bug) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      this.#sendHtml(
        res,
        `${this.#formTagOpen(`/bug-confirmBug-${id}.html`)}<select name="assignedTo">${renderOptions(this.#userOptionList(false), bug.assignedTo || "demo")}</select><select name="type">${renderOptions(
          [
            ["codeerror", "代码错误"],
            ["config", "配置相关"],
            ["performance", "性能问题"],
            ["security", "安全相关"],
            ["others", "其他"],
          ],
          bug.type,
        )}</select><select name="pri">${renderOptions(
          [
            ["1", "1"],
            ["2", "2"],
            ["3", "3"],
            ["4", "4"],
          ],
          String(bug.pri),
        )}</select><select name="mailto[]" multiple="multiple">${renderOptions(this.#userOptionList(false), bug.mailto)}</select><textarea name="comment"></textarea><input type="hidden" name="uid" value="bug-confirm-uid-${id}" /></form>`,
      );
      return;
    }

    match = /^\/bug-close-(\d+)\.html$/.exec(pathname);
    if (match) {
      const id = Number(match[1]);
      if (!this.#bugs.has(id)) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      this.#sendHtml(
        res,
        `${this.#formTagOpen(`/bug-close-${id}.html`)}<textarea name="comment"></textarea><input type="hidden" name="uid" value="bug-close-uid-${id}" /></form>`,
      );
      return;
    }

    match = /^\/bug-activate-(\d+)\.html$/.exec(pathname);
    if (match) {
      const id = Number(match[1]);
      const bug = this.#bugs.get(id);
      if (!bug) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      this.#sendHtml(
        res,
        `${this.#formTagOpen(`/bug-activate-${id}.html`, true)}<select name="assignedTo">${renderOptions(this.#userOptionList(false), bug.assignedTo || "demo")}</select><select name="openedBuild[]" multiple="multiple" required>${renderOptions(this.#buildOptionList(), bug.openedBuild.length > 0 ? bug.openedBuild : ["trunk"])}</select><input type="file" name="files[]" /><input name="labels[]" value="" /><textarea name="comment"></textarea><input type="hidden" name="uid" value="bug-activate-uid-${id}" /></form>`,
      );
      return;
    }

    match = /^\/bug-create(?:-(\d+)(?:-([^/.]+))?(?:-([^/.]+))?)?\.html$/.exec(pathname);
    if (match) {
      const productId = match[1] ?? "8";
      const branchField =
        this.#profile === "oss9x"
          ? ""
          : '<tr><th>分支</th><td><select name="branch"><option value="0" selected>主干</option></select></td></tr>';
      const actionPath =
        this.#profile === "oss9x"
          ? `/bug-create-${productId}-moduleID=0.html`
          : `/bug-create-${productId}-0-moduleID=0.html`;
      this.#sendHtml(
        res,
        `${this.#formTagOpen(actionPath, true)}<table><tr><th class="required">所属产品</th><td><select name="product" required><option value="${escapeHtml(productId)}" selected>核心业务产品</option></select></td></tr>${branchField}<tr><th>所属模块</th><td><select name="module">${renderOptions(this.#moduleOptionList(), "0")}</select></td></tr><tr><th>所属项目</th><td><select name="project"><option value="11" selected>核心交付项目</option></select></td></tr><tr><th class="required">影响版本</th><td><select name="openedBuild[]" multiple="multiple" required>${renderOptions(this.#buildOptionList(), ["trunk"])}</select></td></tr><tr><th>当前指派</th><td><select name="assignedTo">${renderOptions(this.#userOptionList(true), "")}</select></td></tr><tr><th>截止日期</th><td><input name="deadline" value="" /></td></tr><tr><th>Bug类型</th><td><select name="type">${renderOptions(
          [
            ["codeerror", "代码错误"],
            ["config", "配置相关"],
            ["performance", "性能问题"],
            ["security", "安全相关"],
            ["others", "其他"],
          ],
          "codeerror",
        )}</select></td></tr><tr><th>操作系统</th><td><select name="os">${renderOptions(
          [
            ["", ""],
            ["all", "全部"],
            ["linux", "Linux"],
            ["windows", "Windows"],
            ["osx", "macOS"],
          ],
          "",
        )}</select></td></tr><tr><th>浏览器</th><td><select name="browser">${renderOptions(
          [
            ["", ""],
            ["all", "全部"],
            ["chrome", "Chrome"],
            ["firefox", "Firefox"],
          ],
          "",
        )}</select></td></tr><tr><th class="required">Bug标题</th><td><input name="title" value="" required /></td></tr><tr><th>严重程度</th><td><select name="severity">${renderOptions(
          [
            ["1", "1"],
            ["2", "2"],
            ["3", "3"],
            ["4", "4"],
          ],
          "3",
        )}</select></td></tr><tr><th>优先级</th><td><select name="pri">${renderOptions(
          [
            ["1", "1"],
            ["2", "2"],
            ["3", "3"],
            ["4", "4"],
          ],
          "3",
        )}</select></td></tr><tr><th>重现步骤</th><td><textarea name="steps">&lt;p&gt;[步骤]&lt;/p&gt;</textarea></td></tr><tr><th>相关需求</th><td><select name="story"><option value="0" selected></option><option value="3001">3001</option></select></td></tr><tr><th>相关任务</th><td><select name="task"><option value="0" selected></option><option value="1001">1001</option></select></td></tr><tr><th>抄送给</th><td><select name="mailto[]" multiple="multiple">${renderOptions(this.#userOptionList(false), [])}</select></td></tr><tr><th>关键词</th><td><input name="keywords" value="" /></td></tr><tr><th>附件</th><td><input type="file" name="files[]" /><input name="labels[]" value="" /></td></tr></table><input type="hidden" name="uid" value="bug-create-uid" /></form>`,
      );
      return;
    }

    match = /^\/bug-edit-(\d+)\.html$/.exec(pathname);
    if (match) {
      const id = Number(match[1]);
      const bug = this.#bugs.get(id);
      if (!bug) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      const branchField =
        this.#profile === "oss9x"
          ? ""
          : `<tr><th>分支</th><td><select name="branch"><option value="${bug.branch}" selected>主干</option></select></td></tr>`;
      this.#sendHtml(
        res,
        `${this.#formTagOpen(`/bug-edit-${id}.html`, true)}<table><tr><th class="required">所属产品</th><td><select name="product" required><option value="${bug.product}" selected>核心业务产品</option></select></td></tr>${branchField}<tr><th>所属模块</th><td><select name="module">${renderOptions(this.#moduleOptionList(), String(bug.module))}</select></td></tr><tr><th>所属项目</th><td><select name="project"><option value="0"${bug.project === 0 ? " selected" : ""}></option><option value="11"${bug.project === 11 ? " selected" : ""}>核心交付项目</option></select></td></tr><tr><th class="required">影响版本</th><td><select name="openedBuild[]" multiple="multiple" required>${renderOptions(this.#buildOptionList(), bug.openedBuild)}</select></td></tr><tr><th>当前指派</th><td><select name="assignedTo">${renderOptions(this.#userOptionList(true), bug.assignedTo)}</select></td></tr><tr><th>截止日期</th><td><input name="deadline" value="${escapeHtml(bug.deadline)}" /></td></tr><tr><th>Bug类型</th><td><select name="type">${renderOptions(
          [
            ["codeerror", "代码错误"],
            ["config", "配置相关"],
            ["performance", "性能问题"],
            ["security", "安全相关"],
            ["others", "其他"],
          ],
          bug.type,
        )}</select></td></tr><tr><th>操作系统</th><td><select name="os">${renderOptions(
          [
            ["", ""],
            ["all", "全部"],
            ["linux", "Linux"],
            ["windows", "Windows"],
            ["osx", "macOS"],
          ],
          bug.os,
        )}</select></td></tr><tr><th>浏览器</th><td><select name="browser">${renderOptions(
          [
            ["", ""],
            ["all", "全部"],
            ["chrome", "Chrome"],
            ["firefox", "Firefox"],
          ],
          bug.browser,
        )}</select></td></tr><tr><th class="required">Bug标题</th><td><input name="title" value="${escapeHtml(bug.title)}" required /></td></tr><tr><th>严重程度</th><td><select name="severity">${renderOptions(
          [
            ["1", "1"],
            ["2", "2"],
            ["3", "3"],
            ["4", "4"],
          ],
          String(bug.severity),
        )}</select></td></tr><tr><th>优先级</th><td><select name="pri">${renderOptions(
          [
            ["1", "1"],
            ["2", "2"],
            ["3", "3"],
            ["4", "4"],
          ],
          String(bug.pri),
        )}</select></td></tr><tr><th>Bug状态</th><td><select name="status">${renderOptions(
          [
            ["active", "激活"],
            ["resolved", "已解决"],
            ["closed", "已关闭"],
          ],
          bug.status,
        )}</select></td></tr><tr><th>是否确认</th><td><select name="confirmed">${renderOptions(
          [
            ["0", "未确认"],
            ["1", "已确认"],
          ],
          bug.confirmed ? "1" : "0",
        )}</select></td></tr><tr><th>相关需求</th><td><select name="story"><option value="0"${bug.story === 0 ? " selected" : ""}></option><option value="3001"${bug.story === 3001 ? " selected" : ""}>3001</option></select></td></tr><tr><th>相关任务</th><td><select name="task"><option value="0"${bug.task === 0 ? " selected" : ""}></option><option value="1001"${bug.task === 1001 ? " selected" : ""}>1001</option></select></td></tr><tr><th>重现步骤</th><td><textarea name="steps">${escapeHtml(bug.steps)}</textarea></td></tr><tr><th>抄送给</th><td><select name="mailto[]" multiple="multiple">${renderOptions(this.#userOptionList(false), bug.mailto)}</select></td></tr><tr><th>关键词</th><td><input name="keywords" value="${escapeHtml(bug.keywords)}" /></td></tr><tr><th>附件</th><td><input type="file" name="files[]" /><input name="labels[]" value="" /></td></tr><tr><th>备注</th><td><textarea name="comment"></textarea></td></tr></table><input type="hidden" name="lastEditedDate" value="${escapeHtml(bug.lastEditedDate)}" /><input type="hidden" name="uid" value="bug-edit-uid-${id}" /></form>`,
      );
      return;
    }

    // 7. 需求相关表单
    match = /^\/story-create(?:-(\d+)(?:-(\d+))?(?:-(\d+))?)?\.html$/.exec(pathname);
    if (match) {
      const productId = match[1] ?? "8";
      this.#sendHtml(
        res,
        `${this.#formTagOpen(`/story-create-${productId}-0-0.html`, true)}<table><tr><th class="required">所属产品</th><td><select name="product" required><option value="${escapeHtml(productId)}" selected>核心业务产品</option></select></td></tr><tr><th>分支</th><td><select name="branch"><option value="0" selected>主干</option></select></td></tr><tr><th>所属模块</th><td><select name="module">${renderOptions(this.#moduleOptionList(), "0")}</select></td></tr><tr><th>所属计划</th><td><select name="plan"><option value=""></option><option value="3">v1.3迭代计划</option></select></td></tr><tr><th>需求来源</th><td><select name="source">${renderOptions(
          [
            ["", ""],
            ["po", "产品经理"],
            ["dev", "开发人员"],
            ["qa", "测试人员"],
            ["customer", "客户"],
          ],
          "po",
        )}</select></td></tr><tr><th>来源备注</th><td><input name="sourceNote" value="" /></td></tr><tr><th>由谁评审</th><td><select name="assignedTo">${renderOptions(this.#userOptionList(true), "pm1")}</select></td></tr><tr><th class="required">需求名称</th><td><input name="title" value="" required /></td></tr><tr><th>优先级</th><td><select name="pri">${renderOptions(
          [
            ["1", "1"],
            ["2", "2"],
            ["3", "3"],
            ["4", "4"],
          ],
          "3",
        )}</select></td></tr><tr><th>预计工时</th><td><input name="estimate" value="0" /></td></tr><tr><th>需求描述</th><td><textarea name="spec"></textarea></td></tr><tr><th>验收标准</th><td><textarea name="verify"></textarea></td></tr><tr><th>抄送给</th><td><select name="mailto[]" multiple="multiple">${renderOptions(this.#userOptionList(false), [])}</select></td></tr><tr><th>关键词</th><td><input name="keywords" value="" /></td></tr><tr><th>附件</th><td><input type="file" name="files[]" /><input name="labels[]" value="" /></td></tr><tr><th>不需要评审</th><td><input type="checkbox" name="needNotReview" value="1" /></td></tr></table><input type="hidden" name="uid" value="story-create-uid" /></form>`,
      );
      return;
    }

    match = /^\/story-(edit|assignTo|activate)-(\d+)\.html$/.exec(pathname);
    if (match) {
      const method = match[1];
      const story = this.#stories.get(Number(match[2]));
      if (!story) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      const assignedTo = method === "activate" ? "pm1" : story.assignedTo;
      const status =
        method === "activate"
          ? '<select name="status"><option value="draft">草稿</option><option value="active" selected>激活</option></select>'
          : `<input type="hidden" name="status" value="${escapeHtml(story.status)}" />`;
      const attributes =
        method === "edit"
          ? `<input type="hidden" name="color" value="#123456" />
           <input name="title" value="${escapeHtml(story.title)}" disabled />
           <input type="hidden" name="lastEditedDate" value="${escapeHtml(story.lastEditedDate)}" />
           <select name="product">${renderOptions(Object.entries(this.#products), String(story.product))}</select>
           <select name="module">${renderOptions(this.#moduleOptionList(), String(story.module))}</select>
           <select name="plan[]" multiple>${renderOptions(
             [
               ["3", "迭代三"],
               ["4", "迭代四"],
             ],
             String(story.plan),
           )}</select>
           <select name="source">${renderOptions(
             [
               ["po", "产品经理"],
               ["dev", "开发"],
             ],
             story.source,
           )}</select>
           <input name="sourceNote" value="${escapeHtml(story.sourceNote)}" />
           <select name="pri">${renderOptions(
             [
               ["1", "1"],
               ["2", "2"],
               ["3", "3"],
               ["4", "4"],
             ],
             String(story.pri),
           )}</select>
           <input name="estimate" value="${story.estimate}" />
           <input name="keywords" value="${escapeHtml(story.keywords)}" />
           <input name="linkStories[]" type="checkbox" value="3002" checked />
           <select name="mailto[]" multiple>${renderOptions(this.#userOptionList(false), story.mailto)}</select>`
          : "";
      this.#sendHtml(
        res,
        `${this.#formTagOpen(pathname)}${attributes}${status}
          <select name="assignedTo">${renderOptions(this.#userOptionList(), assignedTo)}</select>
          <textarea name="comment"></textarea></form>`,
      );
      return;
    }

    match = /^\/story-change-(\d+)\.html$/.exec(pathname);
    if (match) {
      const id = Number(match[1]);
      const story = this.#stories.get(id);
      if (!story) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      this.#sendHtml(
        res,
        `${this.#formTagOpen(`/story-change-${id}.html`, true)}<select name="assignedTo">${renderOptions(this.#userOptionList(false), story.assignedTo || "pm1")}</select><input name="title" value="${escapeHtml(story.title)}" required /><textarea name="spec">${escapeHtml(story.spec)}</textarea><textarea name="verify">${escapeHtml(story.verify)}</textarea><input type="file" name="files[]" /><input name="labels[]" value="" /><textarea name="comment"></textarea><input type="checkbox" name="needNotReview" value="1" /><input type="hidden" name="version" value="${story.version}" /><input type="hidden" name="lastEditedDate" value="${escapeHtml(story.lastEditedDate)}" /><input type="hidden" name="uid" value="story-change-uid-${id}" /></form>`,
      );
      return;
    }

    match = /^\/story-review-(\d+)\.html$/.exec(pathname);
    if (match) {
      const id = Number(match[1]);
      const story = this.#stories.get(id);
      if (!story) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      this.#sendHtml(
        res,
        `${this.#formTagOpen(`/story-review-${id}.html`)}<input name="reviewedDate" value="2026-12-15" /><select name="result" required>${renderOptions(
          [
            ["pass", "确认通过"],
            ["revert", "撤销变更"],
            ["clarify", "有待明确"],
            ["reject", "拒绝"],
          ],
          "pass",
        )}</select><select name="closedReason">${renderOptions(
          [
            ["", ""],
            ["done", "已完成"],
            ["duplicate", "重复"],
            ["postponed", "延期"],
            ["willnotdo", "不做"],
            ["cancel", "已取消"],
            ["bydesign", "设计如此"],
          ],
          "",
        )}</select><input name="duplicateStory" value="" /><select name="assignedTo">${renderOptions(this.#userOptionList(false), story.assignedTo || "demo")}</select><select name="reviewedBy[]" multiple="multiple">${renderOptions(this.#userOptionList(false), ["pm1"])}</select><textarea name="comment"></textarea><input type="hidden" name="uid" value="story-review-uid-${id}" /></form>`,
      );
      return;
    }

    match = /^\/story-close-(\d+)\.html$/.exec(pathname);
    if (match) {
      const id = Number(match[1]);
      if (!this.#stories.has(id)) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      this.#sendHtml(
        res,
        `${this.#formTagOpen(`/story-close-${id}.html`)}<select name="closedReason" required>${renderOptions(
          [
            ["done", "已完成"],
            ["subdivided", "已细分"],
            ["duplicate", "重复"],
            ["postponed", "延期"],
            ["willnotdo", "不做"],
            ["cancel", "已取消"],
            ["bydesign", "设计如此"],
          ],
          "done",
        )}</select><input name="duplicateStory" value="" /><textarea name="comment"></textarea><input type="hidden" name="uid" value="story-close-uid-${id}" /></form>`,
      );
      return;
    }

    res.statusCode = 404;
    res.end("not found");
  }

  async #handlePost(
    req: IncomingMessage,
    res: ServerResponse,
    rawUrl: string,
    pathname: string,
    search: string,
    cookie: string,
  ): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawBuffer = Buffer.concat(chunks);
    const contentType = String(req.headers["content-type"] ?? "");
    const parsed = parseRequestBody(rawBuffer, contentType);

    if (pathname === "/user-login.json") {
      res.setHeader("Set-Cookie", `zentaosid=${this.#nextLoginSid}; HttpOnly; Secure`);
      this.#enforceSid = this.#nextLoginSid;
      this.#sendZenTaoJson(res, {});
      return;
    }

    const logEntry: PostLogEntry = {
      method: "POST",
      path: rawUrl,
      pathname,
      search,
      contentType,
      headers: { ...req.headers },
      cookie,
      rawBody: parsed.rawBody,
      fields: parsed.fields,
      files: parsed.files,
      routeParams: {},
    };
    this.#postLog.push(logEntry);

    if (this.#enforceSid && cookie !== `zentaosid=${this.#enforceSid}`) {
      this.#sendLoginRedirect(res);
      return;
    }

    const isCreateRoute = /^\/(?:(?:bug|story|task)-create|task-batchCreate)-/.test(pathname);
    const profileDefaultMode =
      this.#profile === "oss125" && isCreateRoute ? "browse_redirect_without_id" : undefined;
    const { mode, options } = this.#resolveWriteMode(pathname, profileDefaultMode);
    if (this.#sendPreMutationMode(req, res, mode, options, pathname)) {
      return;
    }

    const { fields, files } = parsed;
    const labels = getIndexedArray(fields, "labels");

    if (/^\/file-ajaxUpload-[a-zA-Z0-9]+\.html$/.test(pathname) && search === "?dir=image") {
      const image = files[0];
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify(
          image?.fieldName === "imgFile" && files.length === 1
            ? { error: 0, url: options.redirectLocation ?? `/file-read-${++this.#nextFileId}.png` }
            : { error: 1, message: "缺少上传的图片" },
        ),
      );
      return;
    }

    // 1. 评论 action-comment-{task|bug|story}-{id}
    let match = /^\/action-comment-(task|bug|story)-(\d+)\.(?:json|html)$/.exec(pathname);
    if (match) {
      const entity = match[1] as "task" | "bug" | "story";
      const id = Number(match[2]);
      logEntry.routeParams = { entity, id: String(id) };
      const comment = getStringField(fields, "comment");
      const now = this.#nextTimestamp();
      if (entity === "task") {
        const task = this.#tasks.get(id);
        if (!task) {
          res.statusCode = 404;
          res.end("not found");
          return;
        }
        task.lastEditedDate = now;
        this.#addAction("task", id, "commented", comment);
      } else if (entity === "bug") {
        const bug = this.#bugs.get(id);
        if (!bug) {
          res.statusCode = 404;
          res.end("not found");
          return;
        }
        bug.lastEditedDate = now;
        this.#addAction("bug", id, "commented", comment);
      } else {
        const story = this.#stories.get(id);
        if (!story) {
          res.statusCode = 404;
          res.end("not found");
          return;
        }
        story.lastEditedDate = now;
        this.#addAction("story", id, "commented", comment);
      }
      this.#sendWriteSuccess(res, mode, options, { id, locate: `/${entity}-view-${id}.html` });
      return;
    }

    // 3. 任务开始 task-start-{id}
    match = /^\/task-start-(\d+)\.(?:json|html)$/.exec(pathname);
    if (match) {
      const id = Number(match[1]);
      logEntry.routeParams = { taskId: String(id) };
      const task = this.#tasks.get(id);
      if (!task) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      const prevStatus = task.status;
      task.status = "doing";
      task.consumed = getNumberField(fields, task.consumed, "consumed");
      task.left = getNumberField(fields, task.left, "left");
      const realStarted = getStringField(fields, "realStarted");
      if (realStarted) task.realStarted = realStarted;
      task.lastEditedDate = this.#nextTimestamp();
      this.#addAction("task", id, "started", getStringField(fields, "comment"), [
        { field: "status", old: prevStatus, new: "doing" },
      ]);
      this.#sendWriteSuccess(res, mode, options, { id, locate: `/task-view-${id}.html` });
      return;
    }

    // 4. 任务完成 task-finish-{id}
    match = /^\/task-finish-(\d+)\.(?:json|html)$/.exec(pathname);
    if (match) {
      const id = Number(match[1]);
      logEntry.routeParams = { taskId: String(id) };
      const task = this.#tasks.get(id);
      if (!task) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      const prevStatus = task.status;
      task.status = "done";
      task.consumed = getNumberField(fields, task.consumed, "consumed");
      task.left = 0;
      const assignedTo = getStringField(fields, "assignedTo");
      if (assignedTo) task.assignedTo = assignedTo;
      task.lastEditedDate = this.#nextTimestamp();
      this.#attachFiles("task", id, files, labels);
      this.#addAction("task", id, "finished", getStringField(fields, "comment"), [
        { field: "status", old: prevStatus, new: "done" },
      ]);
      this.#sendWriteSuccess(res, mode, options, { id, locate: `/task-view-${id}.html` });
      return;
    }

    // 5. 企业版工时 effort-createForObject-{task|bug}-{id}
    match = /^\/effort-createForObject-(task|bug)-(\d+)\.(?:json|html)$/.exec(pathname);
    if (match) {
      if (this.#profile === "oss125" || this.#profile === "oss9x") {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      const entity = match[1] as "task" | "bug";
      const id = Number(match[2]);
      logEntry.routeParams = { entity, id: String(id) };
      const dates = getIndexedArray(fields, "dates");
      const consumedList = getIndexedArray(fields, "consumed");
      const leftList = getIndexedArray(fields, "left");
      const workList = getIndexedArray(fields, "work");
      const hours = Number(consumedList[0] ?? "0");
      const date = dates[0] || "2026-12-15";
      const work = workList[0] ?? "";
      if (entity === "task") {
        const task = this.#tasks.get(id);
        if (!task) {
          res.statusCode = 404;
          res.end("not found");
          return;
        }
        const nextLeft =
          leftList[0] !== undefined && leftList[0] !== "" ? Number(leftList[0]) : task.left;
        task.consumed = Number((task.consumed + hours).toFixed(4));
        task.left = nextLeft;
        task.lastEditedDate = this.#nextTimestamp();
        this.#efforts.push({
          id: ++this.#nextEffortId,
          objectType: "task",
          objectID: id,
          account: this.#currentAccount,
          date,
          consumed: hours,
          left: nextLeft,
          work,
        });
      } else {
        const bug = this.#bugs.get(id);
        if (!bug) {
          res.statusCode = 404;
          res.end("not found");
          return;
        }
        bug.lastEditedDate = this.#nextTimestamp();
        this.#efforts.push({
          id: ++this.#nextEffortId,
          objectType: "bug",
          objectID: id,
          account: this.#currentAccount,
          date,
          consumed: hours,
          left: Number(leftList[0] ?? "0"),
          work,
        });
      }
      this.#sendWriteSuccess(res, mode, options, { id, locate: `/${entity}-view-${id}.html` });
      return;
    }

    // 6. 开源版任务工时 task-recordEstimate-{id}
    match = /^\/task-recordEstimate-(\d+)\.(?:json|html)$/.exec(pathname);
    if (match) {
      const id = Number(match[1]);
      logEntry.routeParams = { taskId: String(id) };
      const task = this.#tasks.get(id);
      if (!task) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      const dates = getIndexedArray(fields, "dates");
      const consumedList = getIndexedArray(fields, "consumed");
      const leftList = getIndexedArray(fields, "left");
      const workList = getIndexedArray(fields, "work");
      const count = Math.max(consumedList.length, workList.length, 1);
      for (let i = 0; i < count; i++) {
        const hours = Number(consumedList[i] ?? "0");
        if (!Number.isFinite(hours) || hours <= 0) continue;
        const leftVal =
          leftList[i] !== undefined && leftList[i] !== "" ? Number(leftList[i]) : task.left;
        task.consumed = Number((task.consumed + hours).toFixed(4));
        task.left = leftVal;
        this.#efforts.push({
          id: ++this.#nextEffortId,
          objectType: "task",
          objectID: id,
          account: this.#currentAccount,
          date: dates[i] || "2026-12-15",
          consumed: hours,
          left: leftVal,
          work: workList[i] ?? "",
        });
      }
      task.lastEditedDate = this.#nextTimestamp();
      this.#addAction("task", id, "recordestimate", workList[0] ?? "");
      this.#sendWriteSuccess(res, mode, options, { id, locate: `/task-view-${id}.html` });
      return;
    }

    // 7. 任务指派 task-assignTo-{project}-{id} 或 task-assignTo-{id}
    match = /^\/task-assignTo-(?:(\d+)-)?(\d+)\.(?:json|html)$/.exec(pathname);
    if (match) {
      const projectId = match[1];
      const taskId = Number(match[2]);
      logEntry.routeParams = projectId
        ? { projectId, taskId: String(taskId) }
        : { taskId: String(taskId) };
      const task = this.#tasks.get(taskId);
      if (!task) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      const prevAssigned = task.assignedTo;
      task.assignedTo = getStringField(fields, "assignedTo");
      // 模拟禅道真实行为：指派表单若未传 left，剩余工时会被归零。
      task.left = hasField(fields, "left") ? getNumberField(fields, 0, "left") : 0;
      if (hasField(fields, "mailto[]", "mailto")) {
        task.mailto = getArrayField(fields, "mailto[]", "mailto");
      }
      task.lastEditedDate = this.#nextTimestamp();
      this.#addAction("task", taskId, "assigned", getStringField(fields, "comment"), [
        { field: "assignedTo", old: prevAssigned, new: task.assignedTo },
      ]);
      this.#sendWriteSuccess(res, mode, options, {
        id: taskId,
        locate: `/task-view-${taskId}.html`,
      });
      return;
    }

    // 8. 任务生命周期：pause / restart / activate / close / cancel
    match = /^\/task-(pause|restart|activate|close|cancel)-(\d+)\.(?:json|html)$/.exec(pathname);
    if (match) {
      const action = match[1];
      const id = Number(match[2]);
      logEntry.routeParams = { action, taskId: String(id) };
      const task = this.#tasks.get(id);
      if (!task) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      const prevStatus = task.status;
      if (action === "pause") {
        task.status = "pause";
      } else if (action === "restart") {
        task.status = "doing";
        const realStarted = getStringField(fields, "realStarted");
        if (realStarted) task.realStarted = realStarted;
        task.consumed = getNumberField(fields, task.consumed, "consumed");
        task.left = getNumberField(fields, task.left, "left");
      } else if (action === "activate") {
        task.status = "doing";
        const assignedTo = getStringField(fields, "assignedTo");
        if (assignedTo) task.assignedTo = assignedTo;
        task.left = getNumberField(fields, task.left, "left");
      } else if (action === "close") {
        task.status = "closed";
      } else if (action === "cancel") {
        task.status = "cancel";
      }
      task.lastEditedDate = this.#nextTimestamp();
      this.#addAction("task", id, action, getStringField(fields, "comment"), [
        { field: "status", old: prevStatus, new: task.status },
      ]);
      this.#sendWriteSuccess(res, mode, options, { id, locate: `/task-view-${id}.html` });
      return;
    }

    // 9. 新建任务 task-create(-{project}(-{story}(-{module}))?)
    match = /^\/task-create(?:-(\d+)(?:-(\d+))?(?:-(\d+))?)?\.(?:json|html)$/.exec(pathname);
    if (match) {
      const routeProject = match[1] ? Number(match[1]) : 11;
      const routeStory = match[2] ? Number(match[2]) : 0;
      const routeModule = match[3] ? Number(match[3]) : 0;
      logEntry.routeParams = {
        projectId: String(routeProject),
        storyId: String(routeStory),
        moduleId: String(routeModule),
      };
      const id = ++this.#nextTaskId;
      const now = this.#nextTimestamp();
      const estimate = getNumberField(fields, 0, "estimate");
      const assignedList = getArrayField(fields, "assignedTo[]", "assignedTo");
      const task: MockTaskRecord = {
        id,
        parent: getNumberField(fields, 0, "parent"),
        project: getNumberField(fields, routeProject, "project"),
        execution: getNumberField(fields, routeProject, "execution"),
        product: 8,
        module: getNumberField(fields, routeModule, "module"),
        story: getNumberField(fields, routeStory, "story"),
        storyVersion: 2,
        fromBug: getNumberField(fields, 0, "fromBug"),
        name: getStringField(fields, "name"),
        type: getStringField(fields, "type") || "devel",
        pri: getNumberField(fields, 3, "pri"),
        estimate,
        consumed: 0,
        left: estimate,
        deadline: getStringField(fields, "deadline"),
        status: "wait",
        mode: "",
        mailto: getArrayField(fields, "mailto[]", "mailto"),
        desc: getStringField(fields, "desc"),
        openedBy: this.#currentAccount,
        openedDate: now,
        assignedTo: assignedList[0] ?? "",
        estStarted: getStringField(fields, "estStarted"),
        realStarted: "",
        lastEditedBy: this.#currentAccount,
        lastEditedDate: now,
        deleted: false,
      };
      this.#tasks.set(id, task);
      this.#attachFiles("task", id, files, labels);
      this.#addAction("task", id, "opened", "");
      this.#sendWriteSuccess(res, mode, options, {
        id,
        locate: `/task-view-${id}.html`,
        browsePath: `/project-task-${task.project}.html`,
      });
      return;
    }

    // 9. 批量创建任务/拆分子任务 task-batchCreate-{project}-{story}-{module}-{parent}
    match = /^\/task-batchCreate(?:-(\d+)(?:-(\d+))?(?:-(\d+))?(?:-(\d+))?)?\.(?:json|html)$/.exec(
      pathname,
    );
    if (match) {
      if (this.#profile === "oss9x") {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      const routeProject = match[1] ? Number(match[1]) : 11;
      const routeStory = match[2] ? Number(match[2]) : 0;
      const routeModule = match[3] ? Number(match[3]) : 0;
      const routeParent = match[4] ? Number(match[4]) : 0;
      logEntry.routeParams = {
        projectId: String(routeProject),
        storyId: String(routeStory),
        moduleId: String(routeModule),
        parentId: String(routeParent),
      };
      const names = getIndexedArray(fields, "name");
      const types = getIndexedArray(fields, "type");
      const modules = getIndexedArray(fields, "module");
      const stories = getIndexedArray(fields, "story");
      const assignees = getIndexedArray(fields, "assignedTo");
      const estimates = getIndexedArray(fields, "estimate");
      const estStarteds = getIndexedArray(fields, "estStarted");
      const deadlines = getIndexedArray(fields, "deadline");
      const descs = getIndexedArray(fields, "desc");
      const pris = getIndexedArray(fields, "pri");
      const parents = getIndexedArray(fields, "parent");

      const createdIds: number[] = [];
      const touchedParents = new Set<number>();

      for (let i = 0; i < names.length; i++) {
        const name = (names[i] ?? "").trim();
        if (!name) continue;
        const parentId = Number(parents[i] ?? routeParent) || 0;
        const id = ++this.#nextTaskId;
        const now = this.#nextTimestamp();
        const estimate = Number(estimates[i] ?? "0") || 0;
        const child: MockTaskRecord = {
          id,
          parent: parentId,
          project: routeProject,
          execution: routeProject,
          product: 8,
          module: Number(modules[i] ?? "0") || 0,
          story: Number(stories[i] ?? routeStory) || 0,
          storyVersion: 2,
          fromBug: 0,
          name,
          type: types[i] || "devel",
          pri: Number(pris[i] ?? "3") || 3,
          estimate,
          consumed: 0,
          left: estimate,
          deadline: deadlines[i] ?? "",
          status: "wait",
          mode: "",
          mailto: [],
          desc: descs[i] ?? "",
          openedBy: this.#currentAccount,
          openedDate: now,
          assignedTo: assignees[i] ?? "",
          estStarted: estStarteds[i] ?? "",
          realStarted: "",
          lastEditedBy: this.#currentAccount,
          lastEditedDate: now,
          deleted: false,
        };
        this.#tasks.set(id, child);
        this.#addAction("task", id, "opened", "");
        createdIds.push(id);
        if (parentId > 0) touchedParents.add(parentId);
      }

      for (const parentId of touchedParents) {
        const parentTask = this.#tasks.get(parentId);
        if (!parentTask) continue;
        // 首次拆子任务时，将父任务 parent 字段不可逆转为 -1。
        if (parentTask.parent === 0) {
          // 12.5.3 首次拆分已消耗工时的任务时会另建一条克隆子项承接历史工时。
          if (this.#profile === "oss125" && parentTask.consumed > 0) {
            const id = ++this.#nextTaskId;
            this.#tasks.set(id, { ...parentTask, id, parent: parentId });
          }
          parentTask.parent = -1;
        }
        parentTask.lastEditedDate = this.#nextTimestamp();
        this.#addAction("task", parentId, "edited", "拆分子任务");
      }

      const firstParent = Array.from(touchedParents)[0];
      this.#sendWriteSuccess(res, mode, options, {
        ...(createdIds[0] !== undefined ? { id: createdIds[0] } : {}),
        ids: createdIds,
        locate: firstParent
          ? `/task-view-${firstParent}.html`
          : `/project-task-${routeProject}.html`,
        browsePath: `/project-task-${routeProject}.html`,
      });
      return;
    }

    // 11. 编辑任务 task-edit-{id}（严格全量 PUT 覆盖模拟器）
    match = /^\/task-edit-(\d+)\.(?:json|html)$/.exec(pathname);
    if (match) {
      const id = Number(match[1]);
      logEntry.routeParams = { taskId: String(id) };
      const task = this.#tasks.get(id);
      if (!task) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      const prevDesc = task.desc;
      task.name = hasField(fields, "name") ? getStringField(fields, "name") : "";
      task.desc = hasField(fields, "desc") ? getStringField(fields, "desc") : "";
      task.module = hasField(fields, "module") ? getNumberField(fields, 0, "module") : 0;
      task.story = hasField(fields, "story") ? getNumberField(fields, 0, "story") : 0;
      task.parent = hasField(fields, "parent") ? getNumberField(fields, 0, "parent") : 0;
      task.assignedTo = hasField(fields, "assignedTo") ? getStringField(fields, "assignedTo") : "";
      task.type = hasField(fields, "type") ? getStringField(fields, "type") : "";
      task.pri = hasField(fields, "pri") ? getNumberField(fields, 0, "pri") : 0;
      task.estimate = hasField(fields, "estimate") ? getNumberField(fields, 0, "estimate") : 0;
      task.consumed = hasField(fields, "consumed") ? getNumberField(fields, 0, "consumed") : 0;
      task.left = hasField(fields, "left") ? getNumberField(fields, 0, "left") : 0;
      task.estStarted = hasField(fields, "estStarted") ? getStringField(fields, "estStarted") : "";
      task.realStarted = hasField(fields, "realStarted")
        ? getStringField(fields, "realStarted")
        : "";
      task.deadline = hasField(fields, "deadline") ? getStringField(fields, "deadline") : "";
      task.mailto = hasField(fields, "mailto[]", "mailto")
        ? getArrayField(fields, "mailto[]", "mailto")
        : [];
      if (hasField(fields, "project")) {
        task.project = getNumberField(fields, task.project, "project");
      }
      if (hasField(fields, "execution")) {
        task.execution = getNumberField(fields, task.execution, "execution");
      }
      if (hasField(fields, "status")) {
        const nextStatus = getStringField(fields, "status");
        if (nextStatus) task.status = nextStatus;
      }
      task.lastEditedBy = this.#currentAccount;
      task.lastEditedDate = this.#nextTimestamp();
      this.#attachFiles("task", id, files, labels);
      this.#addAction("task", id, "edited", getStringField(fields, "comment"), [
        { field: "desc", old: prevDesc, new: task.desc },
      ]);
      this.#sendWriteSuccess(res, mode, options, { id, locate: `/task-view-${id}.html` });
      return;
    }

    // 12. 解决 Bug bug-resolve-{id}
    match = /^\/bug-resolve-(\d+)\.(?:json|html)$/.exec(pathname);
    if (match) {
      const id = Number(match[1]);
      logEntry.routeParams = { bugId: String(id) };
      const bug = this.#bugs.get(id);
      if (!bug) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      const prevStatus = bug.status;
      bug.status = "resolved";
      bug.resolution = getStringField(fields, "resolution");
      bug.resolvedBuild = getStringField(fields, "resolvedBuild");
      bug.resolvedDate = getStringField(fields, "resolvedDate") || "2026-12-15";
      bug.resolvedBy = this.#currentAccount;
      bug.duplicateBug = getNumberField(fields, 0, "duplicateBug");
      const assignedTo = getStringField(fields, "assignedTo");
      if (assignedTo) bug.assignedTo = assignedTo;
      bug.lastEditedDate = this.#nextTimestamp();
      this.#attachFiles("bug", id, files, labels);
      this.#addAction("bug", id, "resolved", getStringField(fields, "comment"), [
        { field: "status", old: prevStatus, new: "resolved" },
      ]);
      this.#sendWriteSuccess(res, mode, options, { id, locate: `/bug-view-${id}.html` });
      return;
    }

    // 13. Bug 指派 bug-assignTo-{id}
    match = /^\/bug-assignTo-(\d+)\.(?:json|html)$/.exec(pathname);
    if (match) {
      const id = Number(match[1]);
      logEntry.routeParams = { bugId: String(id) };
      const bug = this.#bugs.get(id);
      if (!bug) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      const prevAssigned = bug.assignedTo;
      bug.assignedTo = getStringField(fields, "assignedTo");
      if (hasField(fields, "mailto[]", "mailto")) {
        bug.mailto = getArrayField(fields, "mailto[]", "mailto");
      }
      bug.lastEditedDate = this.#nextTimestamp();
      this.#addAction("bug", id, "assigned", getStringField(fields, "comment"), [
        { field: "assignedTo", old: prevAssigned, new: bug.assignedTo },
      ]);
      this.#sendWriteSuccess(res, mode, options, { id, locate: `/bug-view-${id}.html` });
      return;
    }

    // 14. 确认 Bug bug-confirmBug-{id}
    match = /^\/bug-confirmBug-(\d+)\.(?:json|html)$/.exec(pathname);
    if (match) {
      const id = Number(match[1]);
      logEntry.routeParams = { bugId: String(id) };
      const bug = this.#bugs.get(id);
      if (!bug) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      bug.confirmed = true;
      if (hasField(fields, "assignedTo")) {
        const assignedTo = getStringField(fields, "assignedTo");
        if (assignedTo) bug.assignedTo = assignedTo;
      }
      if (hasField(fields, "type")) {
        const type = getStringField(fields, "type");
        if (type) bug.type = type;
      }
      if (hasField(fields, "pri")) {
        bug.pri = getNumberField(fields, bug.pri, "pri");
      }
      if (hasField(fields, "mailto[]", "mailto")) {
        bug.mailto = getArrayField(fields, "mailto[]", "mailto");
      }
      bug.lastEditedDate = this.#nextTimestamp();
      this.#addAction("bug", id, "bugconfirmed", getStringField(fields, "comment"), [
        { field: "confirmed", old: "0", new: "1" },
      ]);
      this.#sendWriteSuccess(res, mode, options, { id, locate: `/bug-view-${id}.html` });
      return;
    }

    // 15. 关闭 / 激活 Bug
    match = /^\/bug-(close|activate)-(\d+)\.(?:json|html)$/.exec(pathname);
    if (match) {
      const action = match[1];
      const id = Number(match[2]);
      logEntry.routeParams = { action, bugId: String(id) };
      const bug = this.#bugs.get(id);
      if (!bug) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      const prevStatus = bug.status;
      if (action === "close") {
        bug.status = "closed";
      } else {
        bug.status = "active";
        bug.activatedCount += 1;
        bug.resolution = "";
        bug.resolvedBuild = "";
        bug.resolvedDate = "";
        const assignedTo = getStringField(fields, "assignedTo");
        if (assignedTo) bug.assignedTo = assignedTo;
        if (hasField(fields, "openedBuild[]", "openedBuild")) {
          bug.openedBuild = getArrayField(fields, "openedBuild[]", "openedBuild");
        }
        this.#attachFiles("bug", id, files, labels);
      }
      bug.lastEditedDate = this.#nextTimestamp();
      this.#addAction(
        "bug",
        id,
        action === "close" ? "closed" : "activated",
        getStringField(fields, "comment"),
        [{ field: "status", old: prevStatus, new: bug.status }],
      );
      this.#sendWriteSuccess(res, mode, options, { id, locate: `/bug-view-${id}.html` });
      return;
    }

    // 16. 创建 Bug bug-create(-{product}...)
    match = /^\/bug-create(?:-(\d+)(?:-([^/.]+))?(?:-([^/.]+))?)?\.(?:json|html)$/.exec(pathname);
    if (match) {
      const routeProduct = match[1] ? Number(match[1]) : 8;
      logEntry.routeParams = { productId: String(routeProduct) };
      const id = ++this.#nextBugId;
      const now = this.#nextTimestamp();
      const productId = getNumberField(fields, routeProduct, "product");
      const openedBuild = getArrayField(fields, "openedBuild[]", "openedBuild");
      const bug: MockBugRecord = {
        id,
        product: productId,
        branch: this.#profile === "oss9x" ? 0 : getNumberField(fields, 0, "branch"),
        module: getNumberField(fields, 0, "module"),
        project: getNumberField(fields, 11, "project"),
        plan: getNumberField(fields, 0, "plan"),
        story: getNumberField(fields, 0, "story"),
        storyVersion: 2,
        task: getNumberField(fields, 0, "task"),
        title: getStringField(fields, "title"),
        keywords: getStringField(fields, "keywords"),
        severity: getNumberField(fields, 3, "severity"),
        pri: getNumberField(fields, 3, "pri"),
        type: getStringField(fields, "type") || "codeerror",
        os: getStringField(fields, "os"),
        browser: getStringField(fields, "browser"),
        confirmed: false,
        activatedCount: 0,
        mailto: getArrayField(fields, "mailto[]", "mailto"),
        openedBy: this.#currentAccount,
        openedDate: now,
        openedBuild: openedBuild.length > 0 ? openedBuild : ["trunk"],
        assignedTo: getStringField(fields, "assignedTo"),
        deadline: getStringField(fields, "deadline"),
        status: "active",
        resolution: "",
        resolvedBy: "",
        resolvedBuild: "",
        resolvedDate: "",
        duplicateBug: 0,
        lastEditedBy: this.#currentAccount,
        lastEditedDate: now,
        deleted: false,
        steps: getStringField(fields, "steps"),
      };
      this.#bugs.set(id, bug);
      this.#attachFiles("bug", id, files, labels);
      this.#addAction("bug", id, "opened", "");
      this.#sendWriteSuccess(res, mode, options, {
        id,
        locate: `/bug-view-${id}.html`,
        browsePath: `/bug-browse-${productId}.html`,
      });
      return;
    }

    // 17. 编辑 Bug bug-edit-{id}（严格全量 PUT 覆盖模拟器）
    match = /^\/bug-edit-(\d+)\.(?:json|html)$/.exec(pathname);
    if (match) {
      const id = Number(match[1]);
      logEntry.routeParams = { bugId: String(id) };
      const bug = this.#bugs.get(id);
      if (!bug) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      const prevSteps = bug.steps;
      bug.title = hasField(fields, "title") ? getStringField(fields, "title") : "";
      bug.steps = hasField(fields, "steps") ? getStringField(fields, "steps") : "";
      bug.module = hasField(fields, "module") ? getNumberField(fields, 0, "module") : 0;
      bug.project = hasField(fields, "project") ? getNumberField(fields, 0, "project") : 0;
      bug.openedBuild = hasField(fields, "openedBuild[]", "openedBuild")
        ? getArrayField(fields, "openedBuild[]", "openedBuild")
        : [];
      bug.assignedTo = hasField(fields, "assignedTo") ? getStringField(fields, "assignedTo") : "";
      bug.deadline = hasField(fields, "deadline") ? getStringField(fields, "deadline") : "";
      bug.type = hasField(fields, "type") ? getStringField(fields, "type") : "";
      bug.os = hasField(fields, "os") ? getStringField(fields, "os") : "";
      bug.browser = hasField(fields, "browser") ? getStringField(fields, "browser") : "";
      bug.severity = hasField(fields, "severity") ? getNumberField(fields, 0, "severity") : 0;
      bug.pri = hasField(fields, "pri") ? getNumberField(fields, 0, "pri") : 0;
      bug.story = hasField(fields, "story") ? getNumberField(fields, 0, "story") : 0;
      bug.task = hasField(fields, "task") ? getNumberField(fields, 0, "task") : 0;
      bug.mailto = hasField(fields, "mailto[]", "mailto")
        ? getArrayField(fields, "mailto[]", "mailto")
        : [];
      bug.keywords = hasField(fields, "keywords") ? getStringField(fields, "keywords") : "";
      if (hasField(fields, "product")) {
        bug.product = getNumberField(fields, bug.product, "product");
      }
      if (hasField(fields, "branch")) {
        bug.branch = getNumberField(fields, bug.branch, "branch");
      }
      if (hasField(fields, "status")) {
        const nextStatus = getStringField(fields, "status");
        if (nextStatus) bug.status = nextStatus;
      }
      if (hasField(fields, "confirmed")) {
        bug.confirmed = getStringField(fields, "confirmed") === "1";
      }
      bug.lastEditedBy = this.#currentAccount;
      bug.lastEditedDate = this.#nextTimestamp();
      this.#attachFiles("bug", id, files, labels);
      this.#addAction("bug", id, "edited", getStringField(fields, "comment"), [
        { field: "steps", old: prevSteps, new: bug.steps },
      ]);
      this.#sendWriteSuccess(res, mode, options, { id, locate: `/bug-view-${id}.html` });
      return;
    }

    // 18. 需求创建 story-create(-{product}...)
    match = /^\/story-create(?:-(\d+)(?:-(\d+))?(?:-(\d+))?)?\.(?:json|html)$/.exec(pathname);
    if (match) {
      const routeProduct = match[1] ? Number(match[1]) : 8;
      logEntry.routeParams = { productId: String(routeProduct) };
      const id = ++this.#nextStoryId;
      const now = this.#nextTimestamp();
      const needNotReview = getStringField(fields, "needNotReview") === "1";
      const productId = getNumberField(fields, routeProduct, "product");
      const story: MockStoryRecord = {
        id,
        product: productId,
        branch: getNumberField(fields, 0, "branch"),
        module: getNumberField(fields, 0, "module"),
        plan: getNumberField(fields, 0, "plan"),
        source: getStringField(fields, "source") || "po",
        sourceNote: getStringField(fields, "sourceNote"),
        title: getStringField(fields, "title"),
        keywords: getStringField(fields, "keywords"),
        type: "story",
        pri: getNumberField(fields, 3, "pri"),
        estimate: getNumberField(fields, 0, "estimate"),
        status: needNotReview ? "active" : "draft",
        stage: "wait",
        version: 1,
        closedReason: "",
        duplicateStory: 0,
        mailto: getArrayField(fields, "mailto[]", "mailto"),
        openedBy: this.#currentAccount,
        openedDate: now,
        assignedTo: getStringField(fields, "assignedTo"),
        lastEditedBy: this.#currentAccount,
        lastEditedDate: now,
        deleted: false,
        spec: getStringField(fields, "spec"),
        verify: getStringField(fields, "verify"),
      };
      this.#stories.set(id, story);
      this.#attachFiles("story", id, files, labels);
      this.#addAction("story", id, "opened", "");
      this.#sendWriteSuccess(res, mode, options, {
        id,
        locate: `/story-view-${id}.html`,
        browsePath: `/product-browse-${productId}.html`,
      });
      return;
    }

    match = /^\/story-(edit|assignTo|activate)-(\d+)\.(?:json|html)$/.exec(pathname);
    if (match) {
      const method = match[1];
      const id = Number(match[2]);
      logEntry.routeParams = { storyId: String(id) };
      const story = this.#stories.get(id);
      if (!story) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      if (method === "edit") {
        if (hasField(fields, "title")) story.title = getStringField(fields, "title");
        story.module = getNumberField(fields, 0, "module");
        story.plan = getNumberField(fields, 0, "plan[]", "plan");
        story.pri = getNumberField(fields, 0, "pri");
        story.estimate = getNumberField(fields, 0, "estimate");
        story.keywords = getStringField(fields, "keywords");
        story.source = getStringField(fields, "source");
        story.sourceNote = getStringField(fields, "sourceNote");
        story.mailto = getArrayField(fields, "mailto[]");
      } else if (method === "activate") {
        story.closedReason = "";
        story.duplicateStory = 0;
      }
      story.assignedTo = getStringField(fields, "assignedTo");
      story.status = getStringField(fields, "status");
      story.lastEditedBy = this.#currentAccount;
      story.lastEditedDate = this.#nextTimestamp();
      const action =
        method === "edit" ? "edited" : method === "assignTo" ? "assigned" : "activated";
      this.#addAction("story", id, action, getStringField(fields, "comment"));
      this.#sendWriteSuccess(res, mode, options, { id, locate: `/story-view-${id}.html` });
      return;
    }

    // 19. 需求变更 story-change-{id}
    match = /^\/story-change-(\d+)\.(?:json|html)$/.exec(pathname);
    if (match) {
      const id = Number(match[1]);
      logEntry.routeParams = { storyId: String(id) };
      const story = this.#stories.get(id);
      if (!story) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      const prevVersion = story.version;
      story.version += 1;
      if (hasField(fields, "title")) story.title = getStringField(fields, "title");
      if (hasField(fields, "spec")) story.spec = getStringField(fields, "spec");
      if (hasField(fields, "verify")) story.verify = getStringField(fields, "verify");
      if (hasField(fields, "assignedTo")) {
        const assignedTo = getStringField(fields, "assignedTo");
        if (assignedTo) story.assignedTo = assignedTo;
      }
      const needNotReview = getStringField(fields, "needNotReview") === "1";
      story.status = needNotReview ? "active" : "changed";
      story.lastEditedBy = this.#currentAccount;
      story.lastEditedDate = this.#nextTimestamp();
      this.#attachFiles("story", id, files, labels);
      this.#addAction("story", id, "changed", getStringField(fields, "comment"), [
        { field: "version", old: String(prevVersion), new: String(story.version) },
      ]);
      this.#sendWriteSuccess(res, mode, options, { id, locate: `/story-view-${id}.html` });
      return;
    }

    // 20. 需求评审 story-review-{id}
    match = /^\/story-review-(\d+)\.(?:json|html)$/.exec(pathname);
    if (match) {
      const id = Number(match[1]);
      logEntry.routeParams = { storyId: String(id) };
      const story = this.#stories.get(id);
      if (!story) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      const prevStatus = story.status;
      const result = getStringField(fields, "result");
      if (result === "pass" || result === "revert") {
        story.status = "active";
      } else if (result === "clarify") {
        story.status = "draft";
      } else if (result === "reject") {
        story.status = "closed";
        story.closedReason = getStringField(fields, "closedReason") || "cancel";
        story.duplicateStory = getNumberField(fields, 0, "duplicateStory");
      }
      const assignedTo = getStringField(fields, "assignedTo");
      if (assignedTo) story.assignedTo = assignedTo;
      story.lastEditedBy = this.#currentAccount;
      story.lastEditedDate = this.#nextTimestamp();
      this.#addAction("story", id, "reviewed", getStringField(fields, "comment"), [
        { field: "status", old: prevStatus, new: story.status },
      ]);
      this.#sendWriteSuccess(res, mode, options, { id, locate: `/story-view-${id}.html` });
      return;
    }

    // 21. 需求关闭 story-close-{id}
    match = /^\/story-close-(\d+)\.(?:json|html)$/.exec(pathname);
    if (match) {
      const id = Number(match[1]);
      logEntry.routeParams = { storyId: String(id) };
      const story = this.#stories.get(id);
      if (!story) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      const prevStatus = story.status;
      story.status = "closed";
      story.closedReason = getStringField(fields, "closedReason") || "done";
      story.duplicateStory = getNumberField(fields, 0, "duplicateStory");
      story.lastEditedBy = this.#currentAccount;
      story.lastEditedDate = this.#nextTimestamp();
      this.#addAction("story", id, "closed", getStringField(fields, "comment"), [
        { field: "status", old: prevStatus, new: "closed" },
      ]);
      this.#sendWriteSuccess(res, mode, options, { id, locate: `/story-view-${id}.html` });
      return;
    }

    res.statusCode = 404;
    res.end("not found");
  }
}

export function createZenTaoMockServer(options?: MockServerOptions): ZenTaoMockServer {
  return new ZenTaoMockServer(options);
}

export async function startZenTaoMockServer(
  options?: MockServerOptions,
): Promise<ZenTaoMockServer> {
  const server = new ZenTaoMockServer(options);
  await server.start();
  return server;
}
