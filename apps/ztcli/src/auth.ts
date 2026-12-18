import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { type Meta, output } from "@ztcli/cli-shared";
import { CliError } from "@ztcli/domain";
import { login, Reader } from "@ztcli/protocol-read";
import {
  accountSchema,
  type Config,
  ConfigSchema,
  checkAutoReloginCooldown,
  clearAutoReloginCooldown,
  clearCredential,
  clearSession,
  getBaseUrlOrigin,
  getCredential,
  getSession,
  hasCredential,
  loadConfigOptional,
  recordAutoRelogin,
  saveConfig,
  saveCredential,
  saveSession,
  withSessionLock,
} from "@ztcli/security";
import { resolveOutputFormat } from "./config-cmd.js";
import { recordActivity, stopKeepAlive } from "./keep-alive.js";

export function canAutoRelogin(config: Config): boolean {
  return config.allow_auto_relogin && config.session_store !== "file";
}

// 在 JSON / raw-json 模式或非 TTY 环境下静默自动重登成功提示（结果已写入 meta.session_refreshed）。
export function shouldQuietAutoReloginSuccess(format: string): boolean {
  return format === "json" || format === "raw-json" || !process.stderr.isTTY;
}

export async function clearLoginCredential(
  config: Config,
): Promise<{ cleared: boolean; config: Config; warning: string }> {
  const cleared = await clearCredential(config);
  if (cleared !== null) return { cleared, config, warning: "" };

  let warning = "无法确认旧密码已清除，请检查系统凭据库。";
  if (config.allow_auto_relogin) {
    const current = await loadConfigOptional();
    if (
      current?.base_url === config.base_url &&
      current.default_account === config.default_account &&
      current.allow_auto_relogin
    ) {
      const saved = await saveConfig({ ...current, allow_auto_relogin: false });
      warning += "已将 allow_auto_relogin 设为 false，禁用自动重新登录。";
      return { cleared: false, config: saved, warning };
    }
  }
  return { cleared: false, config, warning };
}

// 等待会话锁期间，其他进程可能切换站点、账号或调整连接设置。
async function tryAutoRefreshSession(
  config: Config,
  failedSid: string | null,
  options?: { quietSuccess?: boolean },
): Promise<{ sid: string; refreshed: boolean }> {
  return withSessionLock(async () => {
    const current = await loadConfigOptional();
    if (
      current?.base_url !== config.base_url ||
      current.default_account !== config.default_account ||
      current.allow_insecure_tls !== config.allow_insecure_tls
    ) {
      throw new CliError("SESSION_EXPIRED", "站点、登录账号或 TLS 设置已变更，请核对当前配置");
    }
    const latest = await getSession(current);
    if (latest && latest.sid !== failedSid) {
      return { sid: latest.sid, refreshed: false };
    }
    if (!canAutoRelogin(current)) {
      throw new CliError("SESSION_EXPIRED", "未启用自动重新登录，请运行 ztcli auth login");
    }
    const gate = await checkAutoReloginCooldown();
    if (!gate.allowed) {
      const waitSeconds = Math.max(1, Math.ceil(gate.retry_after_ms / 1000));
      throw new CliError("SESSION_EXPIRED", `自动重新登录间隔过短，约 ${waitSeconds} 秒后可重试`, {
        reason: "cooldown",
        retry_after_ms: gate.retry_after_ms,
        remediation: `请稍候约 ${waitSeconds} 秒重试，或运行 ztcli auth login 重新登录`,
      });
    }
    const cred = await getCredential(current);
    if (!cred) {
      throw new CliError("SESSION_EXPIRED", "登录会话已失效且系统凭据库中未保存密码");
    }
    await stopKeepAlive().catch(() => {
      process.stderr.write("未确认旧保活进程已停止，请检查保活状态。\n");
    });
    try {
      const sid = await login(current, cred.account, cred.password);
      const { store, warning } = await saveSession(current.base_url, cred.account, sid, true);
      if (warning) process.stderr.write(`${warning}\n`);
      if (store === "file") {
        await saveConfig({ ...current, session_store: store });
        process.stderr.write(
          "密钥环无法保存新会话，已改存 ~/.config/ztcli/session.json，文件模式下不会自动重新登录。\n",
        );
      }
      await recordAutoRelogin();
      if (!options?.quietSuccess) {
        process.stderr.write("已使用系统凭据库中的密码自动重新登录。\n");
      }
      return { sid, refreshed: true };
    } catch (error) {
      if (error instanceof CliError && error.code === "AUTH_REQUIRED") {
        const { cleared, warning } = await clearLoginCredential(current);
        const sessionCleared = await clearSession(current);
        await recordAutoRelogin().catch(() => {});
        throw new CliError(
          "AUTH_REQUIRED",
          (warning
            ? `自动重新登录失败。${warning}`
            : "自动重新登录失败，系统凭据库中已无保存的密码。") +
            (sessionCleared === null ? "无法确认本地会话已清除，请检查会话存储。" : ""),
          {
            auto_refresh_failed: true,
            credential_cleared: cleared,
            remediation: "请重新运行 ztcli auth login",
          },
        );
      }
      await recordAutoRelogin().catch(() => {});
      throw error;
    }
  });
}

export async function createReader(
  config: Config,
  allowRefresh: boolean,
  options?: { quietSuccess?: boolean },
): Promise<{
  reader: Reader;
  account: string | null;
  getSid: () => string;
  wasRefreshed: () => boolean;
}> {
  const session = await getSession(config);
  const canRefresh = allowRefresh && canAutoRelogin(config);
  if (session) {
    const reader = new Reader(
      config,
      session.sid,
      canRefresh
        ? { onSessionExpired: (failedSid) => tryAutoRefreshSession(config, failedSid, options) }
        : undefined,
    );
    return {
      reader,
      account: session.account,
      getSid: () => reader.currentSid,
      wasRefreshed: () => reader.sessionRefreshed,
    };
  }
  if (canRefresh && (await hasCredential(config))) {
    const refreshed = await tryAutoRefreshSession(config, null, options);
    const reader = new Reader(config, refreshed.sid, { alreadyRefreshed: true });
    return {
      reader,
      account: config.default_account ?? null,
      getSid: () => reader.currentSid,
      wasRefreshed: () => refreshed.refreshed,
    };
  }
  throw new CliError("AUTH_REQUIRED");
}

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks)
    .toString("utf8")
    .replace(/[\r\n]+$/, "");
}

function buildCandidateConfig(baseUrl: string, existing: Config | null): Config {
  const parsed = ConfigSchema.safeParse({
    ...(existing ?? {}),
    base_url: baseUrl,
  });
  if (!parsed.success) {
    throw new CliError(
      "CONFIG_INVALID",
      "请输入合法的 http:// 或 https:// 禅道地址（不得包含内嵌用户名/密码、查询参数或片段）",
    );
  }
  if (existing && existing.base_url !== parsed.data.base_url) {
    delete parsed.data.default_account;
    delete parsed.data.session_store;
    parsed.data.allow_insecure_tls = false;
  }
  return parsed.data;
}

// 仅在内存中校验并构造候选配置，绝不在登录成功前覆写本地 config.json。
async function ensureLoginConfig(
  urlOption: string | undefined,
  askBaseUrl?: () => Promise<string>,
): Promise<Config> {
  const existing = await loadConfigOptional();
  if (urlOption) {
    return buildCandidateConfig(urlOption, existing);
  }
  if (existing) return existing;
  if (askBaseUrl) {
    return buildCandidateConfig(await askBaseUrl(), null);
  }
  throw new CliError(
    "CONFIG_INVALID",
    "首次使用非交互登录请指定 --url <base_url>，或在交互终端中运行 ztcli auth login",
  );
}

async function performLogin(
  meta: Meta,
  config: Config,
  account: string,
  password: string,
  opts: { savePassword?: boolean; keepAlive?: boolean; output?: string },
) {
  if (!accountSchema.safeParse(account).success) {
    throw new CliError("INVALID_ARGUMENT", "账号格式无效");
  }
  if (!password) throw new CliError("EMPTY_INPUT", "密码不能为空");
  const format = resolveOutputFormat(opts.output, config.default_output);
  const wantSavePassword = opts.savePassword !== false;

  await withSessionLock(async () => {
    const latestOnDisk = await loadConfigOptional();
    // 只允许沿用目标站点自己的证书例外，首次连接新站点时必须校验证书。
    const allowInsecureTls =
      latestOnDisk?.base_url === config.base_url && latestOnDisk.allow_insecure_tls;
    if (allowInsecureTls !== config.allow_insecure_tls) {
      throw new CliError("STATE_CONFLICT", "TLS 设置已变更，请核对配置后重新登录");
    }
    const sid = await login(config, account, password);
    const {
      session,
      store: session_store,
      warning,
    } = await saveSession(config.base_url, account, sid);
    if (warning) meta.warnings.push(warning);
    await stopKeepAlive(meta).catch(() => {
      meta.warnings.push("未确认旧保活进程已停止，请检查保活状态。");
    });
    let savedConfig = await saveConfig({
      ...(latestOnDisk ?? config),
      base_url: config.base_url,
      allow_insecure_tls: config.allow_insecure_tls,
      default_account: account,
      session_store,
    });
    const credential_saved =
      session_store === "keyring" &&
      wantSavePassword &&
      (await saveCredential(config.base_url, account, password));
    let note: string;
    if (credential_saved) {
      note = savedConfig.allow_auto_relogin
        ? "密码已保存至系统凭据库，已启用自动重新登录。"
        : "密码已保存至系统凭据库，配置已禁用自动重新登录。";
    } else {
      const cleanup = await clearLoginCredential(savedConfig);
      savedConfig = cleanup.config;
      if (cleanup.warning) meta.warnings.push(cleanup.warning);
      note =
        session_store === "file"
          ? "会话已保存至 ~/.config/ztcli/session.json（0600），本次未保存密码。"
          : wantSavePassword
            ? "系统凭据库未能保存本次密码，会话失效后需重新登录。"
            : "已按 --no-save-password 跳过密码保存，会话失效后需重新登录。";
    }
    await clearAutoReloginCooldown().catch(() => {});
    if (opts.keepAlive !== false) await recordActivity(savedConfig, sid, meta);
    process.stderr.write(`${note}\n`);
    await output(
      meta,
      {
        base_url: savedConfig.base_url,
        origin: getBaseUrlOrigin(config.base_url),
        account,
        session_store,
        credential_saved,
        allow_auto_relogin: savedConfig.allow_auto_relogin,
        auto_relogin_enabled: canAutoRelogin(savedConfig) && credential_saved,
        issued_at: session.issued_at,
        last_refreshed_at: session.last_refreshed_at ?? null,
        note,
      },
      format === "text" ? note : undefined,
    );
  });
}

// 交互登录关闭密码回显与历史记录；同时支持 --password-stdin 适配无头环境，绝不提供明文 --password 参数。
export async function handleAuthLogin(
  meta: Meta,
  opts: {
    url?: string;
    account?: string;
    passwordStdin?: boolean;
    savePassword?: boolean;
    keepAlive?: boolean;
    output?: string;
  },
) {
  if (opts.passwordStdin) {
    const config = await ensureLoginConfig(opts.url);
    const account = (opts.account ?? config.default_account ?? "").trim();
    if (!account) {
      throw new CliError("INVALID_ARGUMENT", "使用 --password-stdin 时必须指定 --account <账号>");
    }
    const password = await readStdinText();
    await performLogin(meta, config, account, password, opts);
    return;
  }

  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    throw new CliError(
      "AUTH_REQUIRED",
      "非交互终端请使用 --account <账号> --password-stdin，或在独立终端运行 ztcli auth login",
    );
  }
  let hidden = false;
  const rl = createInterface({
    input: process.stdin,
    terminal: true,
    historySize: 0,
    output: new Writable({
      write(chunk, _encoding, done) {
        if (!hidden) process.stderr.write(chunk);
        done();
      },
    }),
  });
  const abort = new AbortController();
  rl.on("SIGINT", () => abort.abort());
  const ask = (prompt: string) => rl.question(prompt, { signal: abort.signal });
  try {
    const config = await ensureLoginConfig(opts.url, async () =>
      (
        await ask("请输入禅道地址（如 https://zentao.local 或 http://192.168.1.10/zentao） ")
      ).trim(),
    );
    const account = (opts.account ?? (await ask("账号 "))).trim();
    process.stderr.write("密码（不回显） ");
    hidden = true;
    const password = await ask("");
    hidden = false;
    process.stderr.write("\n");
    await performLogin(meta, config, account, password, opts);
  } finally {
    rl.close();
  }
}
