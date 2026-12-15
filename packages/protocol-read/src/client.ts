import { lookup } from "node:dns";
import { DEFAULT_MIN_VERSION } from "node:tls";
import { CliError, type EntityKind } from "@ztcli/domain";
import { afterRequest, assertSafeResolvedIp, beforeRequest, type Policy } from "@ztcli/security";
import type { Dispatcher } from "undici";
import { parseForm } from "./probe.js";
import { normalizeResponse } from "./wire.js";

export function checkId(value: unknown): number {
  if (
    (typeof value !== "string" && typeof value !== "number") ||
    !/^[1-9]\d{0,9}$/.test(String(value))
  )
    throw new CliError("INVALID_ARGUMENT", "单号必须是 1 至 10 位正整数");
  return Number(value);
}
export function checkKind(value: string): EntityKind {
  if (value !== "task" && value !== "story" && value !== "bug")
    throw new CliError("INVALID_ARGUMENT", "仅支持 task、story、bug");
  return value;
}
export function detailPath(kind: EntityKind, id: number) {
  return `/${checkKind(kind)}-view-${checkId(id)}.json`;
}

const forms: Record<string, string[]> = {
  task: ["start", "finish", "view", "create"],
  bug: ["resolve", "view", "create"],
  story: ["create", "change", "review", "view"],
  effort: ["createForObject"],
};
// 表单探测只读取 HTML，绝不跟随表单 action。草稿只生成浏览器地址。
export function formPath(
  module: string,
  action: string,
  id?: number,
  story?: number,
  objectType: "task" | "bug" = "task",
) {
  if (!Object.hasOwn(forms, module) || !forms[module]?.includes(action))
    throw new CliError("INVALID_ARGUMENT", "未开放此表单");
  const parts: (string | number)[] = [module, action];
  if (module === "effort") {
    if (objectType !== "task" && objectType !== "bug")
      throw new CliError("INVALID_ARGUMENT", "工时表单仅支持 task 或 bug");
    parts.push(objectType);
  }
  if (id !== undefined) parts.push(checkId(id));
  else if (action !== "create") throw new CliError("INVALID_ARGUMENT", "此表单需要单号");
  if (action === "create" && id !== undefined) {
    if (module === "task") parts.push(story === undefined ? 0 : checkId(story));
    if (module === "story") parts.push(0, 0);
    if (module === "bug") parts.push(0, "moduleID=0");
  }
  return `/${parts.join("-")}.html`;
}
export function listPath(kind: EntityKind, limit: number, page: number) {
  return `/my-${checkKind(kind)}-assignedTo-id_desc-0-${checkId(limit)}-${checkId(page)}.json`;
}

export type SessionRefresher = (
  failedSid: string | null,
) => Promise<{ sid: string; refreshed: boolean }>;
export type ReaderOptions = {
  onSessionExpired?: SessionRefresher;
  alreadyRefreshed?: boolean;
};

function assertTlsPolicy(): void {
  if (
    process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0" ||
    !["TLSv1.2", "TLSv1.3"].includes(DEFAULT_MIN_VERSION)
  ) {
    throw new CliError("POLICY_DENIED", "必须启用证书验证与 TLS 1.2 以上协议");
  }
}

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

// 代理环境变量存在时使用 EnvHttpProxyAgent；直连模式使用自定义 lookup 校验全部解析 IP，阻断 SSRF 与 DNS 重绑定。
export async function createSafeDispatcher(policy: Policy): Promise<Dispatcher | undefined> {
  assertTlsPolicy();
  const proxy =
    process.env.HTTPS_PROXY ??
    process.env.https_proxy ??
    process.env.HTTP_PROXY ??
    process.env.http_proxy;
  const { Agent, EnvHttpProxyAgent } = await import("undici");
  if (proxy) {
    return new EnvHttpProxyAgent();
  }
  return new Agent({
    connect: {
      lookup(hostname, options, callback) {
        const wantsAll = typeof options === "object" && options !== null && Boolean(options.all);
        const lookupOpts =
          typeof options === "object" && options !== null
            ? { ...options, all: true as const }
            : typeof options === "number"
              ? { family: options, all: true as const }
              : { all: true as const };
        lookup(hostname, lookupOpts, (err, addresses) => {
          if (err) {
            callback(err, wantsAll ? [] : "");
            return;
          }
          if (!addresses || addresses.length === 0) {
            callback(
              new CliError(
                "NETWORK_ERROR",
                "域名未解析到有效地址",
              ) as unknown as NodeJS.ErrnoException,
              wantsAll ? [] : "",
            );
            return;
          }
          try {
            for (const entry of addresses) {
              assertSafeResolvedIp(entry.address, policy.allow_private_host);
            }
          } catch (ipError) {
            callback(ipError as NodeJS.ErrnoException, wantsAll ? [] : "");
            return;
          }
          if (wantsAll) {
            callback(null, addresses);
          } else {
            callback(null, addresses[0].address, addresses[0].family);
          }
        });
      },
    },
  });
}

async function transport(policy: Policy, sharedDispatcher?: Dispatcher) {
  assertTlsPolicy();
  const dispatcher = sharedDispatcher ?? (await createSafeDispatcher(policy));
  return {
    redirect: "manual" as const,
    signal: AbortSignal.timeout(15000),
    ...(dispatcher ? { dispatcher } : {}),
  };
}

function checkStatus(response: Response, origin: string) {
  const status = response.status;
  if (status >= 300 && status < 400) {
    const target = new URL(response.headers.get("location") ?? "/", origin);
    if (target.origin !== origin || target.username || target.password)
      throw new CliError("SECURITY_CROSS_ORIGIN_REDIRECT", "拒绝跨站跳转");
    if (target.pathname.startsWith("/user-login") || /[?&]m=user&f=login\b/i.test(target.search))
      throw new CliError("SESSION_EXPIRED", undefined, { login_redirect: true });
    if (
      /(?:^|\/)user-deny(?:[-.?/]|$)/i.test(target.pathname) ||
      /[?&]m=user&f=deny\b/i.test(target.search)
    )
      throw new CliError("FORBIDDEN");
    throw new CliError("PROTOCOL_PARSE_ERROR", "拒绝未预期的页面跳转");
  }
  if (status === 401) throw new CliError("SESSION_EXPIRED");
  if (status === 403) throw new CliError("FORBIDDEN");
  if (status === 404) throw new CliError("NOT_FOUND");
  if (status === 429) throw new CliError("RATE_LIMITED");
  if (status >= 500) throw new CliError("SERVER_ERROR");
  if (!response.ok) throw new CliError("VALIDATION_ERROR");
}

async function receive(response: Response, maxBytes: number) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (response.body)
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > maxBytes) throw new CliError("POLICY_DENIED", "响应体超过限定大小");
      chunks.push(chunk);
    }
  return Buffer.concat(chunks, size);
}

// 登录单独构造，目标、方法和表单不可由业务请求指定。失败不重放密码。
export async function login(policy: Policy, account: string, password: string) {
  await beforeRequest(policy.rate_limit.max_consecutive_auth_failures);
  const options = await transport(policy);
  let authSuccess: boolean | undefined;
  let failed = false;
  try {
    // biome-ignore lint/style/useTemplate: 隔离门禁校验唯一认证路径的字面量
    const response = await fetch(policy.allowed_host + "/user-login.json", {
      ...options,
      method: "POST",
      body: new URLSearchParams({ account, password }),
    });
    failed = response.status === 429 || response.status >= 500 || response.status === 403;
    checkStatus(response, policy.allowed_host);
    const text = (await receive(response, 1024 * 1024)).toString();
    normalizeResponse(text);
    const result = JSON.parse(text);
    const sid = response.headers
      .getSetCookie()
      .map((v) => /^zentaosid=([^;\s]+)/i.exec(v)?.[1])
      .findLast(Boolean);
    if (!sid || !(result.status === "success" || result.result === "success"))
      throw new CliError("AUTH_REQUIRED");
    authSuccess = true;
    return sid;
  } catch (error) {
    const cliError = findCliError(error);
    if (cliError) {
      if (["AUTH_REQUIRED", "VALIDATION_ERROR", "SESSION_EXPIRED"].includes(cliError.code)) {
        failed = false;
        authSuccess = false;
        throw new CliError("AUTH_REQUIRED", "认证失败，请人工核对账户");
      }
      if (["RATE_LIMITED", "SERVER_ERROR", "FORBIDDEN", "NETWORK_ERROR"].includes(cliError.code)) {
        failed = true;
      }
      // 认证异常不得将服务端可能回显的口令或表单内容带入错误详情。
      throw new CliError(
        cliError.code,
        cliError.code === "POLICY_DENIED" ? cliError.message : "登录请求未获确认",
      );
    }
    failed = true;
    throw new CliError("NETWORK_ERROR", "登录请求未完成，请人工确认");
  } finally {
    await afterRequest(failed, authSuccess);
    await options.dispatcher?.destroy();
  }
}

export class Reader {
  #onSessionExpired: SessionRefresher | undefined;
  #refreshedOnce: boolean;
  #sessionRefreshed: boolean;
  #dispatcher: Dispatcher | undefined;
  #dispatcherPromise: Promise<Dispatcher | undefined> | undefined;

  constructor(
    private policy: Policy,
    private sid: string,
    options?: ReaderOptions,
  ) {
    this.#onSessionExpired = options?.onSessionExpired;
    this.#refreshedOnce = Boolean(options?.alreadyRefreshed);
    this.#sessionRefreshed = Boolean(options?.alreadyRefreshed);
  }

  get sessionRefreshed(): boolean {
    return this.#sessionRefreshed;
  }

  async #getDispatcher(): Promise<Dispatcher | undefined> {
    if (this.#dispatcher) return this.#dispatcher;
    if (!this.#dispatcherPromise) {
      this.#dispatcherPromise = createSafeDispatcher(this.policy).then(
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

  // 释放实例复用的代理/直连连接池。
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

  // 仅在服务端明确判定会话失效时触发单次自动刷新，其他错误直接上抛。
  async #withAutoRefresh<T>(op: () => Promise<T>): Promise<T> {
    try {
      return await op();
    } catch (error) {
      if (
        !(error instanceof CliError) ||
        error.code !== "SESSION_EXPIRED" ||
        this.#refreshedOnce ||
        !this.#onSessionExpired
      ) {
        throw error;
      }
      this.#refreshedOnce = true;
      const refreshed = await this.#onSessionExpired(this.sid);
      this.sid = refreshed.sid;
      if (refreshed.refreshed) this.#sessionRefreshed = true;
      return op();
    }
  }

  async #get(path: string, maxBytes = 16 * 1024 * 1024) {
    const origin = this.policy.allowed_host;
    for (let attempt = 0; ; attempt++) {
      await beforeRequest();
      const dispatcher = await this.#getDispatcher();
      const options = await transport(this.policy, dispatcher);
      let failed = false;
      try {
        const response = await fetch(origin + path, {
          ...options,
          // biome-ignore lint/style/useTemplate: 只读门禁固定校验唯一的会话传输方式
          headers: { Cookie: "zentaosid=" + this.sid },
        });
        failed = response.status === 429 || response.status >= 500 || response.status === 403;
        if (failed && response.status !== 403 && attempt < 2 && path !== "/user-logout.json") {
          await response.body?.cancel();
          await new Promise((resolve) => setTimeout(resolve, 200 * 2 ** attempt));
          continue;
        }
        checkStatus(response, origin);
        const bytes = await receive(response, maxBytes);
        return { bytes, headers: response.headers };
      } catch (error) {
        const cliError = findCliError(error);
        if (cliError) throw cliError;
        failed = true;
        throw new CliError("NETWORK_ERROR", "请求超时或连接失败");
      } finally {
        await afterRequest(failed);
      }
    }
  }
  async detail(kind: EntityKind, id: number) {
    const path = detailPath(kind, id);
    return this.#withAutoRefresh(async () =>
      normalizeResponse((await this.#get(path)).bytes.toString()),
    );
  }
  async list(kind: EntityKind, limit: number, page: number) {
    const path = listPath(kind, limit, page);
    return this.#withAutoRefresh(async () =>
      normalizeResponse((await this.#get(path)).bytes.toString()),
    );
  }
  async check() {
    return this.#withAutoRefresh(async () => {
      normalizeResponse((await this.#get("/my-task.json")).bytes.toString());
    });
  }
  async logout() {
    try {
      const text = (await this.#get("/user-logout.json")).bytes.toString();
      normalizeResponse(text);
      const result = JSON.parse(text);
      return result.status === "success" || result.result === "success";
    } catch (error) {
      // 旧版禅道注销接口常直接同源 302 或返回脚本跳转至登录页，均确认服务端已吊销会话。
      if (
        error instanceof CliError &&
        error.code === "SESSION_EXPIRED" &&
        error.details.login_redirect === true
      )
        return true;
      throw error;
    }
  }
  async probe(module: string, action: string, id?: number, objectType: "task" | "bug" = "task") {
    const path = formPath(module, action, id, undefined, objectType);
    return this.#withAutoRefresh(async () => {
      for (const suffix of ["?onlybody=yes", ""]) {
        const html = (await this.#get(path + suffix)).bytes.toString();
        normalizeResponse(html, "html");
        const form = parseForm(html, { action });
        if (form) return form;
      }
      throw new CliError("PROTOCOL_PARSE_ERROR", "未找到可识别的表单");
    });
  }
  async file(path: string, maxBytes: number) {
    if (
      !/^\/file-(?:read-[1-9]\d{0,9}\.(?:html|json|png|jpe?g|gif|webp)|download-[1-9]\d{0,9}\.(?:html|json))$/i.test(
        path,
      )
    )
      throw new CliError("POLICY_DENIED", "禁止请求非附件路径");
    const limit = Math.min(maxBytes, 10 * 1024 * 1024);
    return this.#withAutoRefresh(async () => {
      const result = await this.#get(path, limit);
      if (result.headers.get("content-type")?.includes("text/html"))
        normalizeResponse(result.bytes.toString(), "html");
      return result;
    });
  }
}
