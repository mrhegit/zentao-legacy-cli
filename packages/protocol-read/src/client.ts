import { setTimeout as delay } from "node:timers/promises";
import { CliError, checkId, type EntityKind } from "@ztcli/domain";
import {
  buildSiteUrl,
  type Config,
  getBaseUrlOrigin,
  normalizeBaseUrl,
  stripBasePath,
} from "@ztcli/security";
import type { Dispatcher } from "undici";
import type { FormProbe } from "./probe.js";
import { HtmlParserRequiredError, normalizeJsonFast } from "./wire-json.js";

export { checkId };

const DEFAULT_TIMEOUT_MS = 15_000;
const STREAM_HEADERS_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RESPONSE_BYTES = 20 * 1024 * 1024;
const HTML_SNIFF_BYTES = 64 * 1024;

// 纯 JSON 响应走零 cheerio 快路径；仅在收到 HTML/脚本页或含标签错误提示时按需加载完整解析器。
async function normalizeWire(
  body: string,
  format: "json" | "html" = "json",
  probeAction?: string,
): Promise<unknown> {
  if (format === "json") {
    try {
      return normalizeJsonFast(body);
    } catch (error) {
      if (!(error instanceof HtmlParserRequiredError)) throw error;
    }
  }
  const { normalizeResponse } = await import("./wire.js");
  return normalizeResponse(body, format, probeAction);
}

export function checkKind(value: string): EntityKind {
  if (value !== "task" && value !== "story" && value !== "bug")
    throw new CliError("INVALID_ARGUMENT", "仅支持 task、story、bug");
  return value;
}

export function detailPath(kind: EntityKind | "case" | "build", id: number): string {
  // 12.5.3 的 build-view.json 无法序列化分页对象，成功响应中的 data 固定为 false。
  if (kind === "build") return `/build-view-${checkId(id)}.html`;
  const module = kind === "case" ? "testcase" : checkKind(kind);
  return `/${module}-view-${checkId(id)}.json`;
}

export type FormPathOptions = {
  projectId?: number | undefined;
  productId?: number | undefined;
  storyId?: number | undefined;
  moduleId?: number | undefined;
  parentId?: number | undefined;
  branch?: number | undefined;
  extras?: string | undefined;
  objectType?: "task" | "bug" | undefined;
};

export type ProbeOptions = FormPathOptions & {
  knownFields?: ReadonlySet<string> | undefined;
  preserveHiddenFields?: ReadonlySet<string> | undefined;
};

export type ProbeWithHtmlResult = {
  probe: FormProbe;
  html: string;
  path: string;
};

export type MyListRole = "assignedTo" | "openedBy" | "resolvedBy" | "finishedBy";

export const MY_LIST_ROLES_BY_KIND: Readonly<Record<EntityKind, readonly MyListRole[]>> = {
  task: ["assignedTo", "openedBy", "finishedBy"],
  bug: ["assignedTo", "openedBy", "resolvedBy"],
  story: ["assignedTo", "openedBy"],
};

export function checkListRole(kind: EntityKind, role: string): MyListRole {
  const allowed = MY_LIST_ROLES_BY_KIND[checkKind(kind)];
  if (!allowed.includes(role as MyListRole)) {
    throw new CliError("INVALID_ARGUMENT", `${kind} 列表仅支持角色：${allowed.join("、")}`);
  }
  return role as MyListRole;
}

function checkNonNegativeId(value: unknown, label = "编号"): number {
  if (
    (typeof value !== "string" && typeof value !== "number") ||
    !/^(?:0|[1-9]\d{0,9})$/.test(String(value))
  ) {
    throw new CliError("INVALID_ARGUMENT", `${label}必须为 0 至 10 位非负整数`);
  }
  return Number(value);
}

function checkExtras(value: string): string {
  const trimmed = value.trim();
  if (
    !/^[a-zA-Z][a-zA-Z0-9_]*=[a-zA-Z0-9_]+(?:,[a-zA-Z][a-zA-Z0-9_]*=[a-zA-Z0-9_]+)*$/.test(trimmed)
  ) {
    throw new CliError(
      "INVALID_ARGUMENT",
      "附加路由参数 extras 格式无效，仅允许 key=value 逗号列表",
    );
  }
  return trimmed;
}

const forms: Readonly<Record<string, readonly string[]>> = {
  task: [
    "start",
    "finish",
    "pause",
    "restart",
    "activate",
    "assignTo",
    "edit",
    "close",
    "cancel",
    "recordEstimate",
    "view",
    "create",
    "batchCreate",
  ],
  bug: ["resolve", "confirmBug", "close", "activate", "assignTo", "edit", "view", "create"],
  story: ["create", "edit", "assignTo", "change", "review", "close", "activate", "view"],
  effort: ["createForObject"],
};

// 表单探测只读取 HTML，绝不跟随表单 action。草稿只生成浏览器地址。
export function formPath(
  module: string,
  action: string,
  id?: number,
  story?: number,
  objectType: "task" | "bug" = "task",
  options?: FormPathOptions,
) {
  if (!Object.hasOwn(forms, module) || !forms[module]?.includes(action))
    throw new CliError("INVALID_ARGUMENT", "未开放此表单");
  const effectiveObjectType = options?.objectType ?? objectType;
  const parts: (string | number)[] = [module, action];

  if (module === "effort") {
    if (effectiveObjectType !== "task" && effectiveObjectType !== "bug")
      throw new CliError("INVALID_ARGUMENT", "工时表单仅支持 task 或 bug");
    if (id === undefined) throw new CliError("INVALID_ARGUMENT", "此表单需要单号");
    parts.push(effectiveObjectType, checkId(id));
    return `/${parts.join("-")}.html`;
  }

  if (module === "task" && action === "assignTo") {
    if (id === undefined) throw new CliError("INVALID_ARGUMENT", "此表单需要单号");
    const projectId = options?.projectId !== undefined ? checkId(options.projectId) : 0;
    parts.push(projectId, checkId(id));
    return `/${parts.join("-")}.html`;
  }

  if (module === "task" && action === "batchCreate") {
    const projectId = id ?? options?.projectId;
    if (projectId === undefined)
      throw new CliError("INVALID_ARGUMENT", "批量创建任务表单需要项目编号");
    const storyId = story ?? options?.storyId;
    const moduleId = options?.moduleId;
    const parentId = options?.parentId;
    parts.push(
      checkId(projectId),
      storyId === undefined ? 0 : checkNonNegativeId(storyId, "需求编号"),
    );
    if (parentId !== undefined) {
      parts.push(
        moduleId === undefined ? 0 : checkNonNegativeId(moduleId, "模块编号"),
        checkId(parentId),
      );
    } else if (moduleId !== undefined) {
      parts.push(checkNonNegativeId(moduleId, "模块编号"));
    }
    return `/${parts.join("-")}.html`;
  }

  if (action === "create") {
    const targetId = id ?? (module === "task" ? options?.projectId : options?.productId);
    if (targetId === undefined) {
      return `/${parts.join("-")}.html`;
    }
    parts.push(checkId(targetId));
    if (module === "task") {
      const storyId = story ?? options?.storyId;
      parts.push(storyId === undefined ? 0 : checkNonNegativeId(storyId, "需求编号"));
      if (options?.moduleId !== undefined)
        parts.push(checkNonNegativeId(options.moduleId, "模块编号"));
    } else if (module === "story") {
      const branch =
        options?.branch === undefined ? 0 : checkNonNegativeId(options.branch, "分支编号");
      const moduleId =
        options?.moduleId === undefined ? 0 : checkNonNegativeId(options.moduleId, "模块编号");
      parts.push(branch, moduleId);
    } else if (module === "bug") {
      const branch =
        options?.branch === undefined ? 0 : checkNonNegativeId(options.branch, "分支编号");
      let extras: string;
      if (options?.extras !== undefined) {
        extras = checkExtras(options.extras);
      } else if (
        options?.projectId !== undefined ||
        options?.moduleId !== undefined ||
        options?.storyId !== undefined
      ) {
        const pairs: string[] = [];
        if (options.projectId !== undefined) pairs.push(`projectID=${checkId(options.projectId)}`);
        if (options.storyId !== undefined)
          pairs.push(`storyID=${checkNonNegativeId(options.storyId, "需求编号")}`);
        pairs.push(
          `moduleID=${options.moduleId !== undefined ? checkNonNegativeId(options.moduleId, "模块编号") : 0}`,
        );
        extras = pairs.join(",");
      } else {
        extras = "moduleID=0";
      }
      parts.push(branch, extras);
    }
    return `/${parts.join("-")}.html`;
  }

  if (id === undefined) throw new CliError("INVALID_ARGUMENT", "此表单需要单号");
  parts.push(checkId(id));
  return `/${parts.join("-")}.html`;
}

export function myEffortsPath(limit: number, page: number): string {
  return `/my-effort-all-date_desc-0-${checkId(limit)}-${checkId(page)}.json`;
}

export function listPath(
  kind: EntityKind,
  limit: number,
  page: number,
  role: MyListRole = "assignedTo",
) {
  const checkedKind = checkKind(kind);
  const checkedRole = checkListRole(checkedKind, role);
  return `/my-${checkedKind}-${checkedRole}-id_desc-0-${checkId(limit)}-${checkId(page)}.json`;
}

// 用固定列表视图，避免 bySearch 读写同一会话中的查询条件。
export function browsePath(
  kind: EntityKind | "case",
  containerId: number,
  limit: number,
  page: number,
): string {
  const id = checkId(containerId);
  const suffix = `id_desc-0-${checkId(limit)}-${checkId(page)}.json`;
  if (kind === "case") return `/testcase-browse-${id}-0-all-0-${suffix}`;
  switch (checkKind(kind)) {
    case "task":
      return `/project-task-${id}-all-0-${suffix}`;
    case "bug":
      return `/bug-browse-${id}-0-all-0-${suffix}`;
    case "story":
      return `/product-browse-${id}-0-allstory-0-story-${suffix}`;
  }
}

export type DirectoryKind = "product" | "project" | "user" | "module" | "build" | "productBuild";

export function directoryPath(
  kind: DirectoryKind,
  containerId?: number,
  limit = 100,
  page = 1,
): string {
  switch (kind) {
    case "product":
      return `/product-all-0-0-all-id_desc-0-${checkId(limit)}-${checkId(page)}.json`;
    case "project":
      return `/project-all-all-0-id_desc-0-0-${checkId(limit)}-${checkId(page)}.json`;
    case "user":
      return `/project-team-${checkId(containerId)}.json`;
    case "module":
      return browsePath("story", checkId(containerId), 1, 1);
    case "build":
      return `/project-build-${checkId(containerId)}-all-0.json`;
    case "productBuild":
      return `/product-build-${checkId(containerId)}-0.json`;
    default:
      throw new CliError("INVALID_ARGUMENT", "不支持的目录类型");
  }
}

export type SessionRefresher = (
  failedSid: string | null,
) => Promise<{ sid: string; refreshed: boolean }>;

export type ReaderOptions = {
  retry?: boolean;
  signal?: AbortSignal;
  onSessionExpired?: SessionRefresher;
  alreadyRefreshed?: boolean;
};

function findCliError(error: unknown): CliError | null {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current; depth++) {
    if (current instanceof CliError) return current;
    if (typeof current === "object" && "cause" in current) {
      current = (current as { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return null;
}

// 仅在配置代理环境变量或开启 allow_insecure_tls 时创建定制 Dispatcher，常态复用 Node 原生连接池。
export async function createSafeDispatcher(config: Config): Promise<Dispatcher | undefined> {
  const proxy = [
    process.env.HTTPS_PROXY,
    process.env.https_proxy,
    process.env.HTTP_PROXY,
    process.env.http_proxy,
  ].find((v) => v?.trim());
  if (!proxy && !config.allow_insecure_tls) {
    return undefined;
  }
  const { Agent, EnvHttpProxyAgent } = await import("undici");
  if (proxy) {
    return new EnvHttpProxyAgent(
      config.allow_insecure_tls ? { requestTls: { rejectUnauthorized: false } } : undefined,
    );
  }
  return new Agent({
    connect: { rejectUnauthorized: false },
  });
}

async function transport(config: Config, sharedDispatcher?: Dispatcher, signal?: AbortSignal) {
  const dispatcher = sharedDispatcher ?? (await createSafeDispatcher(config));
  return {
    redirect: "manual" as const,
    signal: signal ?? AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    ...(dispatcher ? { dispatcher } : {}),
  };
}

function checkStatus(response: Response, baseUrl: string, estimateTaskId?: number) {
  const status = response.status;
  if (status >= 300 && status < 400) {
    const origin = getBaseUrlOrigin(baseUrl);
    const target = new URL(
      response.headers.get("location") ?? "/",
      `${normalizeBaseUrl(baseUrl)}/`,
    );
    if (target.origin !== origin || target.username || target.password) {
      throw new CliError("SECURITY_CROSS_ORIGIN_REDIRECT", "拒绝跨站跳转");
    }
    const relPath = stripBasePath(target.pathname, baseUrl);
    if (relPath.startsWith("/user-login") || /[?&]m=user&f=login\b/i.test(target.search)) {
      throw new CliError("SESSION_EXPIRED", undefined, { login_redirect: true });
    }
    if (
      /(?:^|\/)user-deny(?:[-.?/]|$)/i.test(relPath) ||
      /[?&]m=user&f=deny\b/i.test(target.search)
    ) {
      throw new CliError("FORBIDDEN");
    }
    if (
      status === 302 &&
      estimateTaskId !== undefined &&
      relPath === formPath("effort", "createForObject", estimateTaskId) &&
      target.search === "?onlybody=yes" &&
      !target.hash
    ) {
      throw new CliError(
        "CAPABILITY_UNSUPPORTED",
        `当前禅道实例使用日志工时，请改用 effort add --task ${estimateTaskId}`,
        {
          entity_type: "task",
          suggested_action: "effort.add",
          remediation: `请改用 ztcli effort add --task ${estimateTaskId} --hours <小时> --left <剩余> --work "<内容>"`,
        },
      );
    }
    throw new CliError("PROTOCOL_PARSE_ERROR", "拒绝未预期的页面跳转");
  }
  if (status === 401) throw new CliError("SESSION_EXPIRED");
  if (status === 403) throw new CliError("FORBIDDEN");
  if (status === 404) throw new CliError("NOT_FOUND");
  if (status === 429) throw new CliError("RATE_LIMITED");
  if (status >= 500) throw new CliError("SERVER_ERROR");
  if (!response.ok) throw new CliError("VALIDATION_ERROR");
}

async function receive(response: Response, maxBytes?: number) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (response.body) {
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (maxBytes !== undefined && size > maxBytes) {
        throw new CliError("POLICY_DENIED", "响应体超过限定大小");
      }
      chunks.push(chunk);
    }
  }
  return Buffer.concat(chunks, size);
}

function assertWhitelistedFilePath(path: string, baseUrl: string): void {
  const normalizedPath = stripBasePath(path.split(/[?#]/)[0] ?? path, baseUrl);
  const isWhitelistedFile =
    /^\/file-(?:read-[1-9]\d{0,9}\.[a-z0-9]{1,8}|download-[1-9]\d{0,9}\.(?:html|json))$/i.test(
      normalizedPath,
    ) ||
    (/^\/data\/upload\/[^\s]+$/i.test(normalizedPath) && !normalizedPath.includes(".."));
  if (!isWhitelistedFile) {
    throw new CliError("POLICY_DENIED", "禁止请求非附件路径");
  }
}

// 登录单独构造，固定认证路径；失败不重放口令，也不把服务端回显带入错误详情。
export async function login(config: Config, account: string, password: string) {
  const options = await transport(config);
  try {
    const loginUrl = buildSiteUrl(config.base_url, "/user-login.json");
    const response = await fetch(loginUrl, {
      ...options,
      method: "POST",
      body: new URLSearchParams({ account, password }),
    });
    checkStatus(response, config.base_url);
    const text = (await receive(response, 1024 * 1024)).toString();
    await normalizeWire(text);
    const result = JSON.parse(text);
    const sid = response.headers
      .getSetCookie()
      .map((v) => /^zentaosid=([^;\s]+)/i.exec(v)?.[1])
      .findLast(Boolean);
    if (!sid || !(result.status === "success" || result.result === "success")) {
      throw new CliError("AUTH_REQUIRED");
    }
    return sid;
  } catch (error) {
    const cliError = findCliError(error);
    if (cliError) {
      if (["AUTH_REQUIRED", "VALIDATION_ERROR", "SESSION_EXPIRED"].includes(cliError.code)) {
        throw new CliError("AUTH_REQUIRED", "认证失败，请核对账户与密码");
      }
      throw new CliError(
        cliError.code,
        cliError.code === "POLICY_DENIED" ? cliError.message : "登录请求未获确认",
      );
    }
    throw new CliError("NETWORK_ERROR", "登录请求未完成，请检查网络连接");
  } finally {
    await options.dispatcher?.destroy();
  }
}

export class Reader {
  #retry: boolean;
  #signal: AbortSignal | undefined;
  #onSessionExpired: SessionRefresher | undefined;
  #refreshedOnce: boolean;
  #sessionRefreshed: boolean;
  #refreshPromise: Promise<{ sid: string; refreshed: boolean }> | null = null;
  #dispatcher: Dispatcher | undefined;
  #dispatcherPromise: Promise<Dispatcher | undefined> | undefined;

  constructor(
    private config: Config,
    private sid: string,
    options?: ReaderOptions,
  ) {
    this.#signal = options?.signal;
    this.#retry = options?.retry !== false;
    this.#onSessionExpired = options?.onSessionExpired;
    this.#refreshedOnce = Boolean(options?.alreadyRefreshed);
    this.#sessionRefreshed = Boolean(options?.alreadyRefreshed);
  }

  get currentSid(): string {
    return this.sid;
  }

  get sessionRefreshed(): boolean {
    return this.#sessionRefreshed;
  }

  async getSharedDispatcher(): Promise<Dispatcher | undefined> {
    return this.#getDispatcher();
  }

  async #getDispatcher(): Promise<Dispatcher | undefined> {
    if (this.#dispatcher) return this.#dispatcher;
    if (!this.#dispatcherPromise) {
      this.#dispatcherPromise = createSafeDispatcher(this.config).then(
        (dispatcher) => {
          this.#dispatcher = dispatcher;
          return dispatcher;
        },
        (error) => {
          this.#dispatcherPromise = undefined;
          throw error;
        },
      );
    }
    return this.#dispatcherPromise;
  }

  async close(): Promise<void> {
    const pending = this.#dispatcherPromise;
    this.#dispatcherPromise = undefined;
    const current =
      this.#dispatcher ?? (pending ? await pending.catch(() => undefined) : undefined);
    this.#dispatcher = undefined;
    if (current) {
      await current.destroy();
    }
  }

  // 服务端确认会话失效后最多自动重新登录一次，并发请求共享结果。
  async #withAutoRefresh<T>(op: () => Promise<T>): Promise<T> {
    const usedSid = this.sid;
    try {
      return await op();
    } catch (error) {
      if (!(error instanceof CliError) || error.code !== "SESSION_EXPIRED") {
        throw error;
      }
      if (this.sid !== usedSid) {
        return op();
      }
      if (!this.#onSessionExpired) {
        throw error;
      }
      if (!this.#refreshPromise) {
        if (this.#refreshedOnce) {
          throw error;
        }
        this.#refreshedOnce = true;
        this.#refreshPromise = this.#onSessionExpired(usedSid)
          .then((refreshed) => {
            this.sid = refreshed.sid;
            if (refreshed.refreshed) this.#sessionRefreshed = true;
            return refreshed;
          })
          .finally(() => {
            this.#refreshPromise = null;
          });
      }
      await this.#refreshPromise;
      return op();
    }
  }

  async #fetchResponse(path: string, estimateTaskId?: number, headersOnlyTimeout = false) {
    const url = buildSiteUrl(this.config.base_url, path);
    for (let attempt = 0; ; attempt++) {
      const dispatcher = await this.#getDispatcher();
      const controller = headersOnlyTimeout ? new AbortController() : undefined;
      const timer = controller
        ? setTimeout(() => controller.abort(), STREAM_HEADERS_TIMEOUT_MS)
        : undefined;
      const options = await transport(this.config, dispatcher, controller?.signal);
      try {
        if (this.#signal) {
          this.#signal.throwIfAborted();
          options.signal = AbortSignal.any([this.#signal, options.signal]);
        }
        const response = await fetch(url, {
          ...options,
          headers: { Cookie: `zentaosid=${this.sid}` },
        });
        if (timer) clearTimeout(timer);
        const retryable = response.status === 429 || response.status >= 500;
        if (this.#retry && retryable && attempt < 2 && path !== "/user-logout.json") {
          await response.body?.cancel();
          await delay(200 * 2 ** attempt, undefined, { signal: this.#signal });
          continue;
        }
        checkStatus(response, this.config.base_url, estimateTaskId);
        return response;
      } catch (error) {
        if (timer) clearTimeout(timer);
        const cliError = findCliError(error);
        if (cliError) throw cliError;
        throw new CliError("NETWORK_ERROR", "请求超时或连接失败");
      }
    }
  }

  async #get(path: string, maxBytes = DEFAULT_MAX_RESPONSE_BYTES, estimateTaskId?: number) {
    const response = await this.#fetchResponse(path, estimateTaskId);
    try {
      const bytes = await receive(response, maxBytes);
      return { bytes, headers: response.headers, status: response.status };
    } catch (error) {
      const cliError = findCliError(error);
      if (cliError) throw cliError;
      throw new CliError("NETWORK_ERROR", "读取响应超时或连接中断");
    }
  }

  async #getJson(
    path: string,
    containerId?: number,
    field: "project" | "product" = "project",
  ): Promise<unknown> {
    const payload = await this.#withAutoRefresh(async () =>
      normalizeWire((await this.#get(path)).bytes.toString()),
    );
    if (containerId !== undefined) {
      const root = payload as {
        projectID?: unknown;
        productID?: unknown;
        project?: { id?: unknown };
        product?: { id?: unknown };
      } | null;
      // 不同视图使用顶层编号或嵌套对象。两处都有值时必须同时匹配。
      const ids = [root?.[`${field}ID`], root?.[field]?.id].filter((value) => value != null);
      if (!ids.length || ids.some((id) => typeof id !== "string" && typeof id !== "number")) {
        throw new CliError("PROTOCOL_PARSE_ERROR", "响应缺少项目或产品编号");
      }
      if (ids.some((id) => String(id) !== String(containerId))) {
        throw new CliError("PROTOCOL_INTEGRITY_ERROR", "返回的项目或产品编号与请求不一致");
      }
    }
    return payload;
  }

  async detail(kind: EntityKind | "case" | "build", id: number) {
    const path = detailPath(kind, id);
    if (kind === "build") {
      return this.#withAutoRefresh(async () =>
        normalizeWire((await this.#get(path)).bytes.toString(), "html", "view"),
      );
    }
    return this.#getJson(path);
  }

  // 仅在查询可选工时模块时将 HTTP 404 视为接口缺失，保留详情和业务响应的 NOT_FOUND。
  async #effortText(path: string, estimateTaskId?: number): Promise<string> {
    try {
      const response = await this.#get(path, DEFAULT_MAX_RESPONSE_BYTES, estimateTaskId);
      return response.bytes.toString().trim();
    } catch (error) {
      if (error instanceof CliError && error.code === "NOT_FOUND") return "";
      throw error;
    }
  }

  async efforts(kind: "task" | "bug", id: number): Promise<unknown> {
    const payload = await this.detail(kind, id);
    const root = payload as { efforts?: unknown } & Partial<
      Record<"task" | "bug", { id?: unknown; efforts?: unknown }>
    >;
    if (
      String(root?.[kind]?.id) !== String(id) ||
      root?.efforts != null ||
      root?.[kind]?.efforts != null
    )
      return payload;
    // 企业版工时表单提供明细，缺失时仅任务能再从登记页读取。
    return this.#withAutoRefresh(async () => {
      const text = await this.#effortText(`/effort-createForObject-${kind}-${id}.json`);
      if (text) return normalizeWire(text);
      if (kind === "bug")
        throw new CliError("CAPABILITY_UNSUPPORTED", "当前禅道未提供缺陷工时明细");
      const estimates = await this.#effortText(`/task-recordEstimate-${id}.json`, id);
      if (!estimates) throw new CliError("CAPABILITY_UNSUPPORTED", "当前禅道未提供任务工时明细");
      return normalizeWire(estimates);
    });
  }

  async myEfforts(limit: number, page: number): Promise<unknown> {
    return this.#withAutoRefresh(async () => {
      const text = await this.#effortText(myEffortsPath(limit, page));
      if (!text) throw new CliError("CAPABILITY_UNSUPPORTED", "当前禅道未提供个人工时接口");
      return normalizeWire(text);
    });
  }

  async list(kind: EntityKind, limit: number, page: number, role?: MyListRole) {
    return this.#getJson(listPath(kind, limit, page, role));
  }

  async browse(
    kind: EntityKind | "case",
    containerId: number,
    limit: number,
    page: number,
  ): Promise<unknown> {
    return this.#getJson(
      browsePath(kind, containerId, limit, page),
      containerId,
      kind === "task" ? "project" : "product",
    );
  }

  async directory(
    kind: DirectoryKind,
    containerId?: number,
    limit?: number,
    page?: number,
  ): Promise<unknown> {
    return this.#getJson(
      directoryPath(kind, containerId, limit, page),
      containerId,
      kind === "productBuild" || kind === "module" ? "product" : "project",
    );
  }

  async check() {
    const payload = (await this.list("task", 1, 1)) as { tasks?: unknown } | null;
    if (!payload?.tasks || typeof payload.tasks !== "object") {
      throw new CliError("PROTOCOL_PARSE_ERROR", "会话检查未返回任务列表");
    }
  }

  // 主检查已核验会话，可选探测只复用当前会话，不能触发重登或清理凭据。
  async probeCapabilities(): Promise<{ effort_module: boolean | null }> {
    try {
      const text = await this.#effortText(myEffortsPath(1, 1));
      if (!text) return { effort_module: false };
      const payload = await normalizeWire(text);
      const { parseMyEfforts } = await import("./entities.js");
      parseMyEfforts(payload, 1);
      return { effort_module: true };
    } catch (error) {
      if (
        error instanceof CliError &&
        (error.exitCode === 7 ||
          error.code === "FORBIDDEN" ||
          error.code === "PROTOCOL_PARSE_ERROR" ||
          error.code === "VALIDATION_ERROR")
      ) {
        return { effort_module: null };
      }
      throw error;
    }
  }

  async logout() {
    try {
      const text = (await this.#get("/user-logout.json")).bytes.toString();
      await normalizeWire(text);
      const result = JSON.parse(text);
      return result.status === "success" || result.result === "success";
    } catch (error) {
      if (
        error instanceof CliError &&
        error.code === "SESSION_EXPIRED" &&
        error.details.login_redirect === true
      ) {
        return true;
      }
      throw error;
    }
  }

  async probeRawHtml(
    module: string,
    action: string,
    id?: number,
    objectTypeOrOptions?: "task" | "bug" | ProbeOptions,
    extraOptions?: ProbeOptions,
  ): Promise<ProbeWithHtmlResult> {
    const options: ProbeOptions | undefined =
      typeof objectTypeOrOptions === "object" && objectTypeOrOptions !== null
        ? objectTypeOrOptions
        : extraOptions;
    const objectType: "task" | "bug" =
      typeof objectTypeOrOptions === "string"
        ? objectTypeOrOptions
        : (options?.objectType ?? "task");
    const path = formPath(module, action, id, options?.storyId, objectType, options);
    const estimateTaskId = module === "task" && action === "recordEstimate" ? id : undefined;
    return this.#withAutoRefresh(async () => {
      let emptyEffort = module === "effort" && action === "createForObject";
      for (const suffix of ["?onlybody=yes", ""]) {
        const { bytes, status } = await this.#get(
          path + suffix,
          DEFAULT_MAX_RESPONSE_BYTES,
          estimateTaskId,
        );
        const html = bytes.toString();
        if (status !== 200 || bytes.length > 0) emptyEffort = false;
        await normalizeWire(html, "html", action);
        const { parseForm } = await import("./probe.js");
        const form = parseForm(html, {
          module,
          action,
          knownFields: options?.knownFields,
          preserveHiddenFields: options?.preserveHiddenFields,
        });
        if (form && (!suffix || form.fields.length)) return { probe: form, html, path };
      }
      if (emptyEffort) {
        throw new CliError("CAPABILITY_UNSUPPORTED", "当前禅道实例未提供企业版日志工时表单");
      }
      throw new CliError("PROTOCOL_PARSE_ERROR", "未找到可识别的表单");
    });
  }

  async probe(
    module: string,
    action: string,
    id?: number,
    objectTypeOrOptions?: "task" | "bug" | ProbeOptions,
    extraOptions?: ProbeOptions,
  ): Promise<FormProbe> {
    const result = await this.probeRawHtml(module, action, id, objectTypeOrOptions, extraOptions);
    return result.probe;
  }

  // 正文图片读入内存，使用与普通响应相同的默认上限。
  async file(path: string, maxBytes?: number) {
    assertWhitelistedFilePath(path, this.config.base_url);
    return this.#withAutoRefresh(async () => {
      const result = await this.#get(path, maxBytes);
      if (result.headers.get("content-type")?.toLowerCase().includes("text/html")) {
        await normalizeWire(result.bytes.toString(), "html");
      }
      return { bytes: result.bytes, headers: result.headers };
    });
  }

  // 打开附件流式响应，供直接流式落盘（零大内存缓冲、无文件大小上限）。
  async openFile(path: string): Promise<{
    body: ReadableStream<Uint8Array> | null;
    headers: Headers;
  }> {
    assertWhitelistedFilePath(path, this.config.base_url);
    return this.#withAutoRefresh(async () => {
      const response = await this.#fetchResponse(path, undefined, true);
      if (response.headers.get("content-type")?.toLowerCase().includes("text/html")) {
        if (!response.body) {
          return { body: null, headers: response.headers };
        }
        // 仅读取流前部最多 64 KiB 原始字节嗅探登录/无权限页；通过后原样拼回原始字节流，保留 GBK 等编码且无 20 MiB 截断。
        const reader = response.body.getReader();
        const prefixChunks: Uint8Array[] = [];
        let prefixLen = 0;
        let doneReading = false;
        try {
          while (prefixLen < HTML_SNIFF_BYTES) {
            const { value, done } = await reader.read();
            if (done) {
              doneReading = true;
              break;
            }
            if (value && value.byteLength > 0) {
              prefixChunks.push(value);
              prefixLen += value.byteLength;
            }
          }
        } catch (error) {
          await reader.cancel().catch(() => {});
          const cliError = findCliError(error);
          if (cliError) throw cliError;
          throw new CliError("NETWORK_ERROR", "读取响应超时或连接中断");
        }
        const preview = Buffer.concat(prefixChunks, prefixLen)
          .subarray(0, HTML_SNIFF_BYTES)
          .toString("utf8");
        try {
          await normalizeWire(preview, "html");
        } catch (error) {
          await reader.cancel().catch(() => {});
          throw error;
        }
        let prefixIndex = 0;
        const stream = new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (prefixIndex < prefixChunks.length) {
              controller.enqueue(prefixChunks[prefixIndex++]);
              return;
            }
            while (!doneReading) {
              const { value, done } = await reader.read();
              if (done) {
                doneReading = true;
                break;
              }
              if (value && value.byteLength > 0) {
                controller.enqueue(value);
                return;
              }
            }
            controller.close();
          },
          async cancel(reason) {
            await reader.cancel(reason).catch(() => {});
          },
        });
        return { body: stream, headers: response.headers };
      }
      return { body: response.body, headers: response.headers };
    });
  }
}
