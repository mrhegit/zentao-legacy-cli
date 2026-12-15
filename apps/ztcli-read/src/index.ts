#!/usr/bin/env node
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { failure, inferId, metadata, output, version } from "@ztcli/cli-shared";
import { CliError } from "@ztcli/domain";
import { cacheDirectory, checkId, login, Reader, spillText } from "@ztcli/protocol-read";
import {
  checkAutoReloginAllowed,
  clearAutoReloginCooldown,
  clearCredential,
  clearSession,
  getCredential,
  getSession,
  hasCredential,
  loadConfig,
  loadPolicy,
  type Policy,
  recordAutoRelogin,
  sanitize,
  saveCredential,
  saveSession,
  verifyAudit,
  withSessionLock,
} from "@ztcli/security";
import { Command, CommanderError } from "commander";
import { draft, exportSkill, scanInstalledSkills, skillManifest } from "./local.js";
import { checkPositiveInt, query } from "./read.js";

const AUTO_REFRESH_NOTICE = "会话已失效，已通过系统凭据库自动刷新登录。\n";
const AUTO_REFRESH_AUTH_FAILED_REMEDIATION =
  "自动刷新登录失败，已清除系统凭据库中保存的密码以防止账号锁定，请在独立终端运行 ztcli-read auth login";

const meta = metadata("ztcli-read");
const program = new Command()
  .name("ztcli-read")
  .version(version)
  .description("禅道企业版 4.1.3 只读查询与本地草稿")
  .helpCommand(false)
  .exitOverride()
  .configureOutput({ writeErr: () => {} })
  .option("-o, --output <format>", "json、md、table、text 或 raw-json");
let selected: Command | undefined;
function leaf(cmd: Command) {
  cmd.action(() => {
    selected = cmd;
  });
  return cmd;
}
const auth = program.command("auth").description("人工管理会话与凭据").helpCommand(false);
leaf(auth.command("login").description("交互式登录并保存会话")).option(
  "--no-save-password",
  "仅保存会话，不在系统凭据库保存密码",
);
leaf(auth.command("status").description("查看本地会话与自动刷新状态"));
leaf(auth.command("check").description("检测当前会话是否在线有效")).option(
  "--no-refresh",
  "仅检测当前会话，失效时不自动刷新登录",
);
leaf(auth.command("logout").description("退出登录并清理本地会话与凭据"));
leaf(program.command("doctor").description("检查只读策略、会话与版本")).option(
  "--verify-audit",
  "检查审计哈希链",
);
const my = program.command("my").description("我的任务、需求与缺陷").helpCommand(false);
leaf(my.command("tasks").description("查询指派给我的任务"))
  .option("--status <value>", "按状态筛选")
  .option("--project <id>", "按项目 ID 筛选")
  .option("--page <number>", "页码，默认 1")
  .option("--limit <number>", "每页条数，默认 20，最高 100")
  .option("--fields <list>", "仅返回指定字段（以逗号分隔的 snake_case）");
leaf(my.command("stories").description("查询指派给我的需求"))
  .option("--status <value>", "按状态筛选")
  .option("--product <id>", "按产品 ID 筛选")
  .option("--page <number>", "页码，默认 1")
  .option("--limit <number>", "每页条数，默认 20，最高 100")
  .option("--fields <list>", "仅返回指定字段（以逗号分隔的 snake_case）");
leaf(my.command("bugs").description("查询指派给我的缺陷"))
  .option("--status <value>", "按状态筛选")
  .option("--project <id>", "按项目 ID 筛选")
  .option("--product <id>", "按产品 ID 筛选")
  .option("--page <number>", "页码，默认 1")
  .option("--limit <number>", "每页条数，默认 20，最高 100")
  .option("--fields <list>", "仅返回指定字段（以逗号分隔的 snake_case）");
for (const name of ["task", "story", "bug"]) {
  const group = program.command(name).description("查看详情与历史").helpCommand(false);
  const view = leaf(group.command("view [id]").description("查看详情"))
    .option("--images", "下载同源图片")
    .option("--image-dir <dir>", "图片与溢出缓存目录")
    .option("--history-limit <n>", "默认 5，可设为 0")
    .option("--max-stdout-bytes <n>", "默认 16384，最高 65536");
  if (name !== "story") view.option("--full", "查看完整内容，任务与缺陷联查关联需求");
  leaf(group.command("history [id]").description("分页查看历史记录"))
    .option("--images", "下载同源图片")
    .option("--image-dir <dir>", "图片与溢出缓存目录")
    .option("--offset <n>", "起始偏移量，默认 0")
    .option("--limit <n>", "返回条数，默认 20，最高 100")
    .option("--max-stdout-bytes <n>", "默认 16384，最高 65536");
}
const files = program.command("file").description("附件清单与受控下载").helpCommand(false);
leaf(files.command("list <entity> <id>").description("列出实体附件清单"));
leaf(files.command("download <file_id>").description("受控下载附件至本地目录")).option(
  "--out <dir>",
  "输出目录（须受控且已被 Git 忽略）",
);
const drafts = program
  .command("draft")
  .description("生成 Markdown 草稿和网页链接")
  .helpCommand(false);
const draftDescriptions: Record<string, string> = {
  bug: "生成新建缺陷草稿与网页链接",
  task: "生成新建任务草稿与网页链接",
  story: "生成需求新建、变更或评审草稿与网页链接",
  effort: "结合本地 Git 变更生成工时草稿",
  resolve: "结合本地 Git 变更生成缺陷解决草稿",
};
for (const kind of ["bug", "task", "story", "effort", "resolve"]) {
  const cmd = leaf(drafts.command(kind).description(draftDescriptions[kind]))
    .option("--title <text>", "草稿标题（仅允许单行）")
    .option("--out <file>", "输出 Markdown 文件路径（须以 .md 结尾且已被 Git 忽略）")
    .option("--open", "打开网页供人工核对");
  if (kind === "bug" || kind === "story") cmd.option("--product <id>", "所属产品 ID");
  if (kind === "task")
    cmd.option("--project <id>", "所属项目 ID").option("--story <id>", "关联需求 ID");
  if (kind === "story") cmd.option("--id <id>", "变更已有需求").option("--review", "评审已有需求");
  if (kind === "effort" || kind === "resolve")
    cmd
      .option("--since <date>", "仅纳入指定日期或相对时间后的提交（如 2026-01-01 或 7 days ago）")
      .option("--base <revision>", "Git 基线引用（用于生成 <base>..HEAD 差异统计）")
      .option("--id <id>", "目标单号（未传时尝试从当前 Git 分支推断）");
}
leaf(program.command("probe <module> <action> [id]").description("只读探测表单字段")).option(
  "--entity <kind>",
  "effort 表单关联实体：task 或 bug（默认 task）",
);
leaf(
  program
    .command("skill")
    .description("显式导出配套 Skill")
    .helpCommand(false)
    .command("export")
    .description("导出配套 Skill 至指定客户端或目录"),
)
  .option("--target <client>", "codex、claude、cursor 或 agents")
  .option("--to <dir>", "自定义导出目标目录（与 --target 互斥）")
  .option("--force", "替换同名文件");

async function getSessionSafe(origin: string) {
  try {
    return await getSession(origin);
  } catch (error) {
    if (error instanceof CliError && error.code === "SESSION_EXPIRED") return null;
    throw error;
  }
}

// 并发安全自动刷新登录：先在会话锁内复查最新会话，已由并发进程刷新则直接复用。
async function tryAutoRefreshSession(
  policy: Policy,
  failedSid: string | null,
): Promise<{ sid: string; refreshed: boolean }> {
  return withSessionLock(async () => {
    const latest = await getSessionSafe(policy.allowed_host);
    if (latest && latest.sid !== failedSid) {
      return { sid: latest.sid, refreshed: false };
    }
    const config = await loadConfig();
    if (!policy.session_refresh.enabled) {
      throw new CliError("SESSION_EXPIRED", "登录会话已失效，且当前策略已关闭自动刷新登录");
    }
    if (config.session_store === "tmpfs") {
      throw new CliError("SESSION_EXPIRED", "当前为 Linux tmpfs 临时会话模式，未保存密码");
    }
    const gate = await checkAutoReloginAllowed(
      policy.session_refresh.min_interval_seconds,
      policy.rate_limit.max_consecutive_auth_failures,
    );
    if (!gate.allowed) {
      if (gate.reason === "circuit_open") {
        throw new CliError("CIRCUIT_OPEN", "连续认证失败已触发熔断，暂停自动刷新登录", {
          retry_after_ms: gate.retry_after_ms,
        });
      }
      const waitSeconds = Math.max(1, Math.ceil(gate.retry_after_ms / 1000));
      throw new CliError(
        "SESSION_EXPIRED",
        `自动刷新登录处于冷却期（约 ${waitSeconds} 秒后重试）`,
        {
          reason: "cooldown",
          retry_after_ms: gate.retry_after_ms,
          remediation: `自动刷新登录处于冷却期（约 ${waitSeconds} 秒后可自动重试），也可由用户在独立终端运行 ztcli-read auth login`,
        },
      );
    }
    const cred = await getCredential(policy.allowed_host);
    if (!cred) {
      throw new CliError("SESSION_EXPIRED", "登录会话已失效且系统凭据库中未保存密码");
    }
    try {
      const sid = await login(policy, cred.account, cred.password);
      await saveSession(policy.allowed_host, cred.account, sid, { refreshed: true });
      await recordAutoRelogin();
      process.stderr.write(AUTO_REFRESH_NOTICE);
      return { sid, refreshed: true };
    } catch (error) {
      if (error instanceof CliError && error.code === "AUTH_REQUIRED") {
        await clearCredential(policy.allowed_host, cred.account).catch(() => {});
        await clearSession(policy.allowed_host).catch(() => {});
        await recordAutoRelogin().catch(() => {});
        throw new CliError("AUTH_REQUIRED", "自动刷新登录失败，已清除已保存密码", {
          auto_refresh_failed: true,
          credential_cleared: true,
          remediation: AUTO_REFRESH_AUTH_FAILED_REMEDIATION,
        });
      }
      if (!(error instanceof CliError && error.code === "CIRCUIT_OPEN")) {
        await recordAutoRelogin().catch(() => {});
      }
      throw error;
    }
  });
}

async function createReader(
  policy: Policy,
  allowRefresh: boolean,
): Promise<{ reader: Reader; account: string | null; wasRefreshed: () => boolean }> {
  const origin = policy.allowed_host;
  const session = await getSessionSafe(origin);
  if (session) {
    const reader = new Reader(
      policy,
      session.sid,
      allowRefresh
        ? { onSessionExpired: (failedSid) => tryAutoRefreshSession(policy, failedSid) }
        : undefined,
    );
    return {
      reader,
      account: session.account,
      wasRefreshed: () => reader.sessionRefreshed,
    };
  }
  if (!allowRefresh) throw new CliError("AUTH_REQUIRED");
  const config = await loadConfig();
  if (
    policy.session_refresh.enabled &&
    config.session_store !== "tmpfs" &&
    (await hasCredential(origin))
  ) {
    const refreshed = await tryAutoRefreshSession(policy, null);
    const latest = await getSessionSafe(origin);
    return {
      reader: new Reader(policy, refreshed.sid, { alreadyRefreshed: true }),
      account: latest?.account ?? config.default_account ?? null,
      wasRefreshed: () => refreshed.refreshed,
    };
  }
  throw new CliError("AUTH_REQUIRED");
}

// 关闭 readline 密码回显和历史记录，不接受参数或管道传密。
async function terminalLogin(opts: { savePassword?: boolean; output?: string }) {
  if (!process.stdin.isTTY || !process.stderr.isTTY)
    throw new CliError("AUTH_REQUIRED", "仅支持独立终端交互登录");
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
    const policy = await loadPolicy(async () => (await ask("请输入禅道 HTTPS 根域名 ")).trim(), {
      forceAclCheck: true,
    });
    const account = (await ask("账号 ")).trim();
    if (!/^[^\s|=;]{1,128}$/u.test(account)) throw new CliError("INVALID_ARGUMENT", "账号格式无效");
    process.stderr.write("密码（不回显） ");
    hidden = true;
    const password = await ask("");
    hidden = false;
    process.stderr.write("\n");
    if (!password) throw new CliError("EMPTY_INPUT");
    const origin = policy.allowed_host;
    const wantSavePassword = opts.savePassword !== false;
    await withSessionLock(async () => {
      const sid = await login(policy, account, password);
      const session = await saveSession(origin, account, sid, {
        consent: async () =>
          (
            await ask(
              "系统钥匙串不可用，是否同意在 Linux 内存文件系统保存 8 小时会话？输入 yes 同意 ",
            )
          ).trim() === "yes",
        refreshed: false,
      });
      const config = await loadConfig();
      const session_store = config.session_store ?? "keyring";
      let credential_saved = false;
      let note: string;
      if (session_store === "keyring" && policy.session_refresh.enabled && wantSavePassword) {
        await saveCredential(origin, account, password);
        credential_saved = true;
        note = "已将密码保存至系统凭据库，会话失效时将自动刷新登录。";
      } else {
        if (session_store !== "tmpfs" || !wantSavePassword) {
          await clearCredential(origin, account).catch(() => {});
        }
        if (session_store === "tmpfs") {
          note = "当前为 Linux tmpfs 临时会话模式，未保存密码，会话过期后需手工重新登录。";
        } else if (!wantSavePassword) {
          note = "已按 --no-save-password 跳过密码保存，会话失效后需手工重新登录。";
        } else {
          note = "当前策略已关闭 session_refresh，未保存密码，会话失效后需手工重新登录。";
        }
      }
      await clearAutoReloginCooldown().catch(() => {});
      process.stderr.write(`${note}\n`);
      const auto_relogin_enabled =
        session_store === "keyring" && policy.session_refresh.enabled && credential_saved;
      const format = opts.output ?? config.default_output ?? "json";
      await output(
        meta,
        {
          origin,
          account,
          session_store,
          credential_saved,
          auto_relogin_enabled,
          issued_at: session.issued_at,
          last_refreshed_at: session.last_refreshed_at ?? null,
          expires_at: session.expires_at,
          note,
        },
        format === "text" ? note : undefined,
      );
    });
  } finally {
    rl.close();
  }
}

async function execute(cmd: Command) {
  const action = (cmd.parent === program ? "" : `${cmd.parent?.name()} `) + cmd.name();
  meta.command += ` ${action}`;
  const [group, sub] = action.split(" ");
  const opts = cmd.optsWithGlobals();
  const args: string[] = cmd.processedArgs.filter((a) => a !== undefined);
  if (opts.output && !["json", "md", "table", "raw-json", "text"].includes(opts.output))
    throw new CliError("INVALID_ARGUMENT", "未知输出格式");
  if (action === "auth login") return terminalLogin(opts);
  if (action === "skill export") {
    const exported = await exportSkill(opts);
    const format = opts.output ?? "json";
    return output(
      meta,
      exported,
      format === "text"
        ? `已导出 Skill ${exported.skill_version} 至 ${exported.directory}（共 ${exported.files.length} 个文件）`
        : undefined,
    );
  }
  if (opts.maxStdoutBytes !== undefined) {
    meta.budget_bytes = checkPositiveInt(opts.maxStdoutBytes, "--max-stdout-bytes", 65536);
  }
  if (group === "task" || group === "bug" || group === "story") {
    if (args[0] === undefined) {
      const inferred = inferId(group);
      args[0] = String(inferred.id);
      meta.inferred_from_branch = inferred.branch;
    }
    checkId(args[0]);
  }
  if (group === "draft" && (sub === "effort" || sub === "resolve") && opts.id === undefined) {
    const inferred = inferId(sub === "effort" ? "task" : "bug");
    opts.id = String(inferred.id);
    meta.inferred_from_branch = inferred.branch;
  }
  if (opts.status && !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(opts.status))
    throw new CliError("INVALID_ARGUMENT", "状态不合法");
  const forceAclCheck = group === "doctor" || action === "auth logout";
  const policy = await loadPolicy(undefined, { forceAclCheck });
  const origin = policy.allowed_host;
  // 无需新建缓存的命令仅做已有默认缓存的过期清理，doctor 与 auth 跳过缓存目录扫描。
  if (
    group !== "auth" &&
    group !== "doctor" &&
    (!["task", "story", "bug"].includes(group) || opts.imageDir)
  )
    await cacheDirectory(origin, undefined, true);
  const config = await loadConfig();
  const format = opts.output ?? config.default_output ?? "json";
  // 溢出文件复用 --image-dir（若指定），确保沙箱回退目录与图片落盘位置一致。
  const spill = async (content: string, ext: "md" | "json") =>
    spillText(await cacheDirectory(origin, opts.imageDir), content, ext);
  if (group === "draft") {
    const result = await draft(origin, sub, opts);
    return output(
      meta,
      result,
      format === "md" || format === "text" ? result.markdown : undefined,
      spill,
    );
  }
  // 仅本地无锁只读命令：doctor 与 auth status 不争抢 session.lock。
  if (group === "doctor") {
    const session = await getSessionSafe(origin);
    const session_store = config.session_store ?? "keyring";
    const account = session?.account ?? config.default_account ?? null;
    const credential_saved =
      session_store !== "tmpfs" && account ? await hasCredential(origin, account) : false;
    const auto_relogin_enabled =
      session_store === "keyring" && policy.session_refresh.enabled && credential_saved;
    const audit = opts.verifyAudit ? await verifyAudit() : null;
    const result = {
      node_version: process.versions.node,
      cli_version: version,
      policy_valid: true,
      origin,
      session_present: !!session,
      session_store,
      credential_saved,
      auto_relogin_enabled,
      skill: await skillManifest(),
      installed_skills: await scanInstalledSkills(),
      audit,
    };
    const auditSummary = !audit
      ? ""
      : audit.status === "not_initialized"
        ? "，审计未初始化"
        : `，审计已核验 ${audit.entries} 条（${audit.files_checked} 个文件）`;
    return output(
      meta,
      result,
      format === "text"
        ? "策略有效，CLI " +
            version +
            "，Skill " +
            result.skill.skill_version +
            "，本地会话" +
            (session ? "存在" : "缺失") +
            `（${session_store}），自动刷新登录` +
            (auto_relogin_enabled ? "已启用" : "未启用") +
            auditSummary
        : undefined,
    );
  }
  if (action === "auth status") {
    const session = await getSessionSafe(origin);
    const session_store = config.session_store ?? "keyring";
    const account = session?.account ?? config.default_account ?? null;
    const credential_saved =
      session_store !== "tmpfs" && account ? await hasCredential(origin, account) : false;
    const auto_relogin_enabled =
      session_store === "keyring" && policy.session_refresh.enabled && credential_saved;
    const logged_in = !!session;
    const note = logged_in
      ? auto_relogin_enabled
        ? "本地会话存在，已启用系统凭据库自动刷新登录。"
        : session_store === "tmpfs"
          ? "本地为 Linux tmpfs 临时会话（最长 8 小时），未保存密码。"
          : "本地会话存在，未启用自动刷新登录。"
      : auto_relogin_enabled
        ? "本地无会话，已保存密码且策略允许自动刷新登录。"
        : "当前未登录，请在独立终端运行 ztcli-read auth login。";
    return output(
      meta,
      {
        logged_in,
        session_store,
        origin,
        account,
        credential_saved,
        auto_relogin_enabled,
        issued_at: session?.issued_at ?? null,
        last_refreshed_at: session?.last_refreshed_at ?? null,
        expires_at: session?.expires_at ?? null,
        note,
      },
      format === "text"
        ? `${note}（站点：${origin}，账号：${account ?? "未知"}，存储：${session_store}）`
        : undefined,
    );
  }
  if (action === "auth logout") {
    return withSessionLock(async () => {
      const session = await getSessionSafe(origin);
      let server_revoked = false;
      let session_cleared = false;
      let credential_cleared = false;
      let cleanupError: unknown = null;
      const logoutReader = session ? new Reader(policy, session.sid) : null;
      try {
        if (logoutReader) server_revoked = await logoutReader.logout();
      } catch (error) {
        if (!(error instanceof CliError)) throw error;
        meta.warnings.push(`未确认服务端注销，请人工核验。${error.code}`);
      } finally {
        if (logoutReader) await logoutReader.close().catch(() => {});
        try {
          session_cleared = await clearSession(origin);
        } catch (err) {
          cleanupError ??= err;
        }
        try {
          credential_cleared = await clearCredential(origin, session?.account);
        } catch (err) {
          cleanupError ??= err;
        }
        try {
          await clearAutoReloginCooldown();
        } catch (err) {
          cleanupError ??= err;
        }
      }
      if (cleanupError) throw cleanupError;
      return output(
        meta,
        {
          server_revoked,
          session_cleared,
          credential_cleared,
        },
        format === "text"
          ? `已退出登录（服务端注销：${server_revoked ? "成功" : "未确认"}，本地会话清除：${session_cleared ? "是" : "否"}，凭据清除：${credential_cleared ? "是" : "否"}）`
          : undefined,
      );
    });
  }
  if (action === "auth check") {
    const allowRefresh = opts.refresh !== false;
    const { reader, account, wasRefreshed } = await createReader(policy, allowRefresh);
    let refreshed = false;
    try {
      await reader.check();
      refreshed = wasRefreshed();
    } finally {
      await reader.close();
    }
    meta.session_refreshed = refreshed;
    const latest = await getSessionSafe(origin);
    const resolvedAccount = latest?.account ?? account;
    return output(
      meta,
      {
        online: true,
        account: resolvedAccount,
        refreshed,
        last_refreshed_at: latest?.last_refreshed_at ?? null,
      },
      format === "text"
        ? `会话有效（账号：${resolvedAccount ?? "未知"}，已自动刷新：${refreshed ? "是" : "否"}）`
        : undefined,
    );
  }
  // 只读网络查询不再全程持有 session.lock，由底层短时临界区保护状态文件。
  const { reader, wasRefreshed } = await createReader(policy, true);
  let result: Awaited<ReturnType<typeof query>>;
  try {
    result = await query(reader, policy, meta, action, args, opts, format);
    meta.session_refreshed = wasRefreshed();
  } finally {
    await reader.close();
  }
  await output(
    meta,
    result.data,
    ["md", "table", "text"].includes(format) ? result.text : undefined,
    spill,
  );
}

function safeFlagToken(raw: string | undefined): string | null {
  if (!raw) return null;
  const cleaned = sanitize(raw.trim());
  return /^[-a-zA-Z0-9_<>[\] ]{1,64}$/.test(cleaned) ? cleaned : null;
}

// 在脱敏前提下保留具体出错的选项或参数名，绝不回显参数值。
function formatCommanderError(error: CommanderError): string {
  const msg = error.message ?? "";
  if (error.code === "commander.unknownOption") {
    const token = safeFlagToken(/unknown option '([^'=\s]+)/i.exec(msg)?.[1]);
    return token ? `未知选项 ${token}，请查看 --help` : "未知选项，请查看 --help";
  }
  if (error.code === "commander.optionMissingArgument") {
    const token = safeFlagToken(/option '([^']+)'/i.exec(msg)?.[1]);
    return token ? `选项 ${token} 缺少参数值，请查看 --help` : "选项缺少参数值，请查看 --help";
  }
  if (error.code === "commander.missingArgument") {
    const token = safeFlagToken(/argument '([^']+)'/i.exec(msg)?.[1]);
    return token ? `缺少必填参数 ${token}，请查看 --help` : "缺少必填参数，请查看 --help";
  }
  if (error.code === "commander.missingMandatoryOptionValue") {
    const token = safeFlagToken(/option '([^']+)'/i.exec(msg)?.[1]);
    return token ? `缺少必填选项 ${token}，请查看 --help` : "缺少必填选项，请查看 --help";
  }
  if (error.code === "commander.excessArguments") {
    return "参数数量过多，请查看 --help";
  }
  if (error.code === "commander.unknownCommand") {
    return "未知子命令，请查看 --help";
  }
  return "命令或参数错误，请查看 --help";
}

try {
  program.parse(process.argv);
  if (!selected) throw new CliError("INVALID_ARGUMENT", "请指定子命令");
  await execute(selected);
} catch (cause) {
  if (!(cause instanceof CommanderError && cause.exitCode === 0)) {
    const { exit, envelope } = failure(
      meta,
      cause instanceof CommanderError
        ? new CliError("INVALID_ARGUMENT", formatCommanderError(cause))
        : cause,
    );
    process.exitCode = exit;
    process.stdout.write(`${JSON.stringify(envelope)}\n`);
  }
}
