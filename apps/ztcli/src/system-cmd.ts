import { inferId, type Meta, output, repoConfig, version } from "@ztcli/cli-shared";
import { CliError, checkId, storyVersionDrift } from "@ztcli/domain";
import {
  clearAutoReloginCooldown,
  clearSession,
  getBaseUrlOrigin,
  getSession,
  hasCredential,
  loadConfig,
  withSessionLock,
} from "@ztcli/security";
import {
  readRepoConfigSafe,
  resolveOutputFormat,
  setConfigValue,
  showConfig,
} from "./config-cmd.js";

function formatEffortCapability(effortModule: boolean | null): string {
  if (effortModule === true) return "支持日志工时";
  if (effortModule === false) return "个人工时接口不可用";
  return "日志工时能力未确认";
}

export async function executeSystemCommand(
  action: string,
  meta: Meta<"read">,
  args: string[],
  opts: Record<string, unknown>,
): Promise<boolean> {
  const [group, sub] = action.split(" ");
  const outputOpt = typeof opts.output === "string" ? opts.output : undefined;

  if (action === "auth login") {
    const { handleAuthLogin } = await import("./auth.js");
    await handleAuthLogin(meta, opts);
    return true;
  }

  if (action === "config show") {
    const shown = await showConfig();
    for (const warning of shown.warnings) meta.warnings.push(warning);
    const format = resolveOutputFormat(outputOpt, shown.config?.default_output, shown.repo_config);
    await output(
      meta,
      {
        config_path: shown.config_path,
        initialized: shown.initialized,
        config: shown.config,
        repo_config: shown.repo_config,
      },
      format === "text" ? shown.text : undefined,
    );
    return true;
  }

  if (action === "config set") {
    const format = outputOpt ?? repoConfig().default_output;
    const updated = await withSessionLock(async () => {
      const result = await setConfigValue(args[0], args[1]);
      if (result.connectionChanged || (result.key === "keep_alive" && !result.config.keep_alive)) {
        const { stopKeepAlive } = await import("./keep-alive.js");
        await stopKeepAlive(meta);
      }
      return result;
    });
    await output(
      meta,
      { config_path: updated.config_path, key: updated.key, config: updated.config },
      (format ?? updated.config.default_output) === "text" ? updated.text : undefined,
    );
    return true;
  }

  if (action === "skill export") {
    const format = resolveOutputFormat(outputOpt, undefined);
    const { exportSkill } = await import("./skill.js");
    const exported = await exportSkill(opts);
    await output(
      meta,
      exported,
      format === "text"
        ? `已导出 Skill ${exported.skill_version} 至 ${exported.directory}（共 ${exported.files.length} 个文件）`
        : undefined,
    );
    return true;
  }

  if (
    action !== "auth keep-alive start" &&
    action !== "auth keep-alive stop" &&
    action !== "auth status" &&
    action !== "auth logout" &&
    action !== "auth check" &&
    group !== "draft" &&
    group !== "doctor"
  ) {
    return false;
  }

  if (group === "draft" && (sub === "effort" || sub === "resolve") && opts.id === undefined) {
    const inferred = inferId(sub === "effort" ? "task" : "bug");
    opts.id = String(inferred.id);
    meta.inferred_from_branch = inferred.branch;
  }

  const config = await loadConfig();
  if (action === "auth keep-alive start") {
    const { handleKeepAlive } = await import("./keep-alive.js");
    await handleKeepAlive(meta, config, opts);
    return true;
  }

  const allowRefresh = opts.refresh !== false;
  const baseUrl = config.base_url;
  const origin = getBaseUrlOrigin(baseUrl);
  const repoResult = group === "doctor" ? readRepoConfigSafe() : null;
  if (repoResult?.warning) meta.warnings.push(repoResult.warning);
  const format = resolveOutputFormat(
    outputOpt,
    config.default_output,
    repoResult ? repoResult.repo_config : undefined,
  );

  if (action === "auth keep-alive stop") {
    const { keepAliveStatus, stopKeepAlive } = await import("./keep-alive.js");
    const status = await withSessionLock(async () => {
      const updated = await setConfigValue("keep_alive", "false");
      await stopKeepAlive(meta);
      return keepAliveStatus(updated.config);
    });
    await output(
      meta,
      status,
      format === "text" ? `已关闭自动保活，当前状态：${status.status}` : undefined,
    );
    return true;
  }

  if (group === "draft") {
    let sid: string | undefined;
    if (opts.checkStory) {
      const kind = sub === "effort" ? "task" : "bug";
      const id = checkId(opts.id);
      const [{ createReader, shouldQuietAutoReloginSuccess }, { parseDetail }] = await Promise.all([
        import("./auth.js"),
        import("@ztcli/protocol-read"),
      ]);
      const { reader, wasRefreshed } = await createReader(config, allowRefresh, {
        quietSuccess: shouldQuietAutoReloginSuccess(format),
      });
      try {
        const item = parseDetail(kind, await reader.detail(kind, id), id);
        const story = item.story_id
          ? parseDetail("story", await reader.detail("story", item.story_id), item.story_id)
          : null;
        opts.storyCheck = {
          story_id: item.story_id,
          story_version: item.story_version,
          latest_version: story?.version ?? null,
          story_version_drift: storyVersionDrift(item, story),
        };
        sid = reader.currentSid;
      } finally {
        meta.session_refreshed = wasRefreshed();
        await reader.close();
      }
    }
    const { draft } = await import("./draft.js");
    const result = await draft(baseUrl, sub, opts);
    if (sid && opts.keepAlive !== false) {
      const { recordActivity } = await import("./keep-alive.js");
      await recordActivity(config, sid, meta);
    }
    const imageDir = typeof opts.imageDir === "string" ? opts.imageDir : undefined;
    const spill = async (content: string, ext: "md" | "json") => {
      const { cacheDirectory, spillText } = await import("@ztcli/protocol-read");
      return spillText(await cacheDirectory(baseUrl, imageDir), content, ext);
    };
    await output(
      meta,
      result,
      format === "md" || format === "text" ? result.markdown : undefined,
      spill,
    );
    return true;
  }

  if (group === "doctor") {
    const [{ canAutoRelogin, createReader, shouldQuietAutoReloginSuccess }, { keepAliveStatus }] =
      await Promise.all([import("./auth.js"), import("./keep-alive.js")]);
    const { inspectBundledSkill, scanInstalledSkills } = await import("./skill.js");
    let onlineInfo:
      | {
          online: boolean;
          capabilities: { effort_module: boolean | null } | null;
          online_error?: { code: string; message: string };
        }
      | undefined;
    if (opts.online) {
      try {
        const { reader, wasRefreshed } = await createReader(config, allowRefresh, {
          quietSuccess: shouldQuietAutoReloginSuccess(format),
        });
        try {
          await reader.check();
          const capabilities = await reader.probeCapabilities();
          onlineInfo = { online: true, capabilities };
        } finally {
          meta.session_refreshed = wasRefreshed();
          await reader.close();
        }
      } catch (error) {
        const cliError =
          error instanceof CliError ? error : new CliError("INTERNAL_ERROR", "在线核验失败");
        onlineInfo = {
          online: false,
          capabilities: null,
          online_error: { code: cliError.code, message: cliError.message },
        };
        meta.warnings.push(`在线核验未通过（${cliError.code}）：${cliError.message}`);
      }
    }
    const effectiveConfig = opts.online ? await loadConfig() : config;
    const [session, skill, installed_skills] = await Promise.all([
      getSession(effectiveConfig, meta.warnings),
      inspectBundledSkill(),
      scanInstalledSkills(),
    ]);
    const session_store = effectiveConfig.session_store ?? "keyring";
    const credential_saved = await hasCredential(effectiveConfig);
    const auto_relogin_enabled = canAutoRelogin(effectiveConfig) && credential_saved;
    if (skill.status !== "ok") {
      meta.warnings.push(`${skill.warning}（${skill.remediation}）`);
    }
    const result = {
      node_version: process.versions.node,
      cli_version: version,
      config_valid: true,
      keep_alive: await keepAliveStatus(
        effectiveConfig,
        session === null ? null : session?.issued_at,
      ),
      base_url: effectiveConfig.base_url,
      origin: getBaseUrlOrigin(effectiveConfig.base_url),
      allow_write: effectiveConfig.allow_write,
      allow_auto_relogin: effectiveConfig.allow_auto_relogin,
      allow_insecure_tls: effectiveConfig.allow_insecure_tls,
      allowed_products: effectiveConfig.allowed_products,
      allowed_projects: effectiveConfig.allowed_projects,
      repo_config: repoResult?.repo_config ?? null,
      session_present: session === undefined ? null : !!session,
      session_store,
      credential_saved,
      auto_relogin_enabled,
      skill,
      installed_skills,
      ...onlineInfo,
    };
    const skillSummary =
      skill.status === "ok"
        ? `Skill ${skill.skill_version}`
        : "Skill 清单缺失（仅影响 skill export）";
    const onlineSummary = !onlineInfo
      ? ""
      : onlineInfo.online
        ? `，在线核验：通过（${formatEffortCapability(onlineInfo.capabilities?.effort_module ?? null)}）`
        : `，在线核验：未通过（${onlineInfo.online_error?.code ?? "UNKNOWN"}）`;
    await output(
      meta,
      result,
      format === "text"
        ? `配置有效（${effectiveConfig.base_url}），CLI ${version}，${skillSummary}，写入开关${effectiveConfig.allow_write ? "开启" : "关闭"}，本地会话${session === undefined ? "未确认" : session ? "存在" : "缺失"}（${session_store}），自动重新登录${auto_relogin_enabled ? "已启用" : "未启用"}，保活状态：${result.keep_alive.status}${onlineSummary}`
        : undefined,
    );
    return true;
  }

  if (action === "auth status") {
    const [{ canAutoRelogin }, { keepAliveStatus }] = await Promise.all([
      import("./auth.js"),
      import("./keep-alive.js"),
    ]);
    const session = await getSession(config, meta.warnings);
    const session_store = config.session_store ?? "keyring";
    const account = session?.account ?? config.default_account ?? null;
    const credential_saved = await hasCredential(config);
    const auto_relogin_enabled = canAutoRelogin(config) && credential_saved;
    const logged_in = session === undefined ? null : !!session;
    const activity = await keepAliveStatus(config, session === null ? null : session?.issued_at);
    const note =
      logged_in === null
        ? "本地会话未确认，保活状态仅按站点和账号匹配。"
        : logged_in
          ? auto_relogin_enabled
            ? "本地会话存在，已启用自动重新登录。"
            : session_store === "file"
              ? "本地会话已保存在 ~/.config/ztcli/session.json，未启用自动重新登录。"
              : "本地会话存在，未启用自动重新登录。"
          : auto_relogin_enabled
            ? "本地无会话，已启用自动重新登录。"
            : "当前未登录，请运行 ztcli auth login。";
    let text: string | undefined;
    if (format === "text") {
      const state = {
        inactive: "未启动（当前会话无记录）",
        starting: "启动中",
        running: "运行中",
        stopping: "停止中",
        stopped: "已停止",
      }[activity.status];
      const lines = [
        `${note}（站点：${baseUrl}，账号：${account ?? "未知"}，存储：${session_store}）`,
        `自动保活：${activity.enabled ? "开启" : "关闭"}，空闲时限：${config.keep_alive_ttl}`,
        `${activity.foreground ? "前台诊断" : "后台进程"}：${state}${activity.pid ? `（PID ${activity.pid}）` : ""}`,
      ];
      const remaining = activity.remaining_seconds;
      if (remaining !== null) {
        lines.push(`预计剩余时间：${Math.floor(remaining / 60)} 分 ${remaining % 60} 秒`);
      }
      if (activity.last_activity_at) {
        lines.push(`最近活动：${new Date(activity.last_activity_at).toLocaleString("zh-CN")}`);
      }
      if (activity.last_check_at) {
        lines.push(
          `最近检查：${new Date(activity.last_check_at).toLocaleString("zh-CN")}（${activity.last_error ?? "成功"}）`,
          `检查次数：成功 ${activity.ticks_ok} 次，失败 ${activity.ticks_failed} 次`,
        );
        if (activity.last_error && activity.last_ok_at) {
          lines.push(`上次成功：${new Date(activity.last_ok_at).toLocaleString("zh-CN")}`);
        }
      } else if (activity.status !== "inactive") {
        lines.push("最近检查：尚未检查");
      }
      if (activity.stop_reason) {
        const reasons: Record<string, string> = {
          stopped: "收到停止请求",
          idle_timeout: "空闲超时",
          duration_elapsed: "诊断时间已到",
          interrupted: "诊断中断",
          process_exited: "进程意外退出",
          start_terminated:
            "启动阶段被环境终止，已暂停自动派生；请在独立终端运行 ztcli auth keep-alive start",
        };
        lines.push(`停止原因：${reasons[activity.stop_reason] ?? activity.stop_reason}`);
      }
      text = lines.join("\n");
    }
    await output(
      meta,
      {
        logged_in,
        keep_alive: activity,
        session_store,
        base_url: baseUrl,
        origin,
        account,
        credential_saved,
        allow_auto_relogin: config.allow_auto_relogin,
        auto_relogin_enabled,
        issued_at: session?.issued_at ?? null,
        last_refreshed_at: session?.last_refreshed_at ?? null,
        note,
      },
      text,
    );
    return true;
  }

  if (action === "auth logout") {
    const [{ clearLoginCredential }, { stopKeepAlive }, { Reader }] = await Promise.all([
      import("./auth.js"),
      import("./keep-alive.js"),
      import("@ztcli/protocol-read"),
    ]);
    await withSessionLock(async () => {
      const current = await loadConfig();
      if (
        current.base_url !== config.base_url ||
        current.default_account !== config.default_account ||
        current.allow_insecure_tls !== config.allow_insecure_tls
      ) {
        throw new CliError("STATE_CONFLICT", "站点、账号或 TLS 配置已变更，请核对后再注销");
      }
      await stopKeepAlive(meta).catch(() => {
        meta.warnings.push("未确认保活已停止，继续注销并清理本地会话。");
      });
      const session = await getSession(current, meta.warnings);
      let server_revoked = false;
      let session_cleared: boolean | null;
      let credential_cleared = false;
      const logoutReader = session ? new Reader(current, session.sid) : null;
      try {
        if (logoutReader) server_revoked = await logoutReader.logout();
      } catch (error) {
        if (!(error instanceof CliError)) throw error;
        meta.warnings.push(`未确认服务端注销，请核验。${error.code}`);
      } finally {
        if (logoutReader) await logoutReader.close().catch(() => {});
        session_cleared = await clearSession(current).catch(() => null);
        if (session_cleared === null) {
          meta.warnings.push("无法确认本地会话已清除，请检查会话存储后重新注销。");
        }
        const cleanup = await clearLoginCredential(current);
        credential_cleared = cleanup.cleared;
        if (cleanup.warning) meta.warnings.push(cleanup.warning);
        await clearAutoReloginCooldown().catch(() => {});
      }
      await output(
        meta,
        {
          server_revoked,
          session_cleared,
          credential_cleared,
        },
        format === "text"
          ? `注销结果（服务端注销：${server_revoked ? "成功" : "未确认"}，本地会话清除：${session_cleared === null ? "未确认" : session_cleared ? "是" : "否"}，凭据清除：${credential_cleared ? "是" : "否"}）`
          : undefined,
      );
    });
    return true;
  }

  if (action === "auth check") {
    const { createReader, shouldQuietAutoReloginSuccess } = await import("./auth.js");
    const { reader, account, wasRefreshed } = await createReader(config, allowRefresh, {
      quietSuccess: shouldQuietAutoReloginSuccess(format),
    });
    let capabilities: Awaited<ReturnType<typeof reader.probeCapabilities>>;
    try {
      await reader.check();
      capabilities = await reader.probeCapabilities();
    } finally {
      meta.session_refreshed = wasRefreshed();
      await reader.close();
    }
    const refreshed = meta.session_refreshed;
    const latest = await getSession(refreshed ? await loadConfig() : config, meta.warnings);
    const resolvedAccount = latest?.account ?? account;
    await output(
      meta,
      {
        online: true,
        account: resolvedAccount,
        refreshed,
        last_refreshed_at: latest?.last_refreshed_at ?? null,
        capabilities,
      },
      format === "text"
        ? `会话有效（账号：${resolvedAccount ?? "未知"}，自动重新登录：${refreshed ? "是" : "否"}，站点能力：${formatEffortCapability(capabilities.effort_module)}）`
        : undefined,
    );
    return true;
  }

  return false;
}
