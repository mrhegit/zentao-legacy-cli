import { repoConfig } from "@ztcli/cli-shared";
import { CliError } from "@ztcli/domain";
import {
  accountSchema,
  type Config,
  configPath,
  initializeConfig,
  isValidBaseUrl,
  keepAliveTtl,
  loadConfig,
  loadConfigOptional,
  normalizeBaseUrl,
  type OutputFormat,
  OutputFormatEnum,
  saveConfig,
} from "@ztcli/security";

export const VALID_OUTPUT_FORMATS: ReadonlySet<string> = new Set([
  "json",
  "md",
  "table",
  "raw-json",
  "text",
]);
export const VALID_WRITE_OUTPUT_FORMATS: ReadonlySet<string> = new Set(["json", "text"]);

export type RepoConfigData = ReturnType<typeof repoConfig>;

export type SafeRepoConfigResult = {
  repo_config: RepoConfigData | null;
  warning?: string;
};

const REPO_OVERRIDE_KEYS = [
  "base_url",
  "default_project",
  "default_product",
  "default_module",
  "default_build",
  "default_task_type",
  "default_output",
] as const;

export function readRepoConfigSafe(): SafeRepoConfigResult {
  try {
    return { repo_config: repoConfig() };
  } catch (error) {
    const message = error instanceof CliError ? error.message : "仓库根目录 .ztcli.json 读取失败";
    return { repo_config: null, warning: `${message}，已忽略仓库配置` };
  }
}

// 输出格式优先级：CLI --output > .ztcli.json default_output > ~/.config/ztcli/config.json default_output > "json"。
// 传入 preloadedRepo（含 null）时复用已安全读取的仓库配置，避免重复调用 git 或在诊断命令中被损坏配置阻断。
export function resolveOutputFormat(
  cliOutput: string | undefined,
  configDefaultOutput?: OutputFormat,
  preloadedRepo?: RepoConfigData | null,
): OutputFormat {
  if (cliOutput !== undefined) {
    if (!VALID_OUTPUT_FORMATS.has(cliOutput)) {
      throw new CliError("INVALID_ARGUMENT", "未知输出格式");
    }
    return cliOutput as OutputFormat;
  }
  const repo = preloadedRepo !== undefined ? preloadedRepo : repoConfig();
  return repo?.default_output ?? configDefaultOutput ?? "json";
}

// 写命令仅支持 json 或 text：显式传入非写格式报 INVALID_ARGUMENT；未显式传参时若配置/仓库为非写格式则回退 json。
export function resolveWriteOutputFormat(
  cliOutput: string | undefined,
  configDefaultOutput?: OutputFormat,
): "json" | "text" {
  if (cliOutput !== undefined) {
    if (!VALID_WRITE_OUTPUT_FORMATS.has(cliOutput)) {
      throw new CliError(
        "INVALID_ARGUMENT",
        VALID_OUTPUT_FORMATS.has(cliOutput) ? "写命令仅支持 json 或 text 输出格式" : "未知输出格式",
      );
    }
    return cliOutput as "json" | "text";
  }
  const fallback = repoConfig().default_output ?? configDefaultOutput ?? "json";
  return VALID_WRITE_OUTPUT_FORMATS.has(fallback) ? (fallback as "json" | "text") : "json";
}

export const CONFIG_KEYS = [
  "base_url",
  "default_account",
  "default_output",
  "allow_write",
  "allow_auto_relogin",
  "keep_alive",
  "keep_alive_ttl",
  "allowed_products",
  "allowed_projects",
  "allow_insecure_tls",
] as const;

export type ConfigKey = (typeof CONFIG_KEYS)[number];

function parseBooleanValue(raw: string, key: string): boolean {
  const normalized = raw.trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(normalized)) return true;
  if (["false", "0", "no", "off"].includes(normalized)) return false;
  throw new CliError("INVALID_ARGUMENT", `配置项 ${key} 仅接受 true 或 false`);
}

function parseIdListValue(raw: string, key: string): number[] {
  const trimmed = raw.trim();
  if (trimmed === "[]" || trimmed.toLowerCase() === "all") return [];
  const items = trimmed.split(",").map((part) => part.trim());
  const ids: number[] = [];
  for (const item of items) {
    if (!/^[1-9]\d{0,9}$/.test(item)) {
      throw new CliError(
        "INVALID_ARGUMENT",
        `配置项 ${key} 需填写逗号分隔的正整数，用 all 或 [] 恢复不限，关闭写入请设置 allow_write false`,
      );
    }
    const num = Number(item);
    if (!ids.includes(num)) ids.push(num);
  }
  return ids;
}

export async function showConfig(): Promise<{
  config_path: string;
  initialized: boolean;
  config: Config | null;
  repo_config: RepoConfigData | null;
  warnings: string[];
  text: string;
}> {
  const config = await loadConfigOptional();
  const { repo_config, warning } = readRepoConfigSafe();
  const warnings = warning ? [warning] : [];
  const repoOverrides = repo_config
    ? REPO_OVERRIDE_KEYS.flatMap((key) =>
        repo_config[key] !== undefined ? [`${key}=${String(repo_config[key])}`] : [],
      )
    : [];
  const repoLine = repoOverrides.length
    ? `仓库配置（.ztcli.json，只读）：${repoOverrides.join(", ")}`
    : null;
  if (!config) {
    const lines = [
      `尚未初始化配置文件（${configPath}），请运行 ztcli auth login 或 ztcli config set base_url <url>`,
      ...(repoLine ? [repoLine] : []),
    ];
    return {
      config_path: configPath,
      initialized: false,
      config: null,
      repo_config,
      warnings,
      text: lines.join("\n"),
    };
  }
  const lines = [
    `配置文件：${configPath}`,
    `base_url: ${config.base_url}`,
    `default_account: ${config.default_account ?? "(未设置)"}`,
    `default_output: ${config.default_output ?? "json"}`,
    `allow_write: ${config.allow_write}`,
    `allow_auto_relogin: ${config.allow_auto_relogin}`,
    `keep_alive: ${config.keep_alive}`,
    `keep_alive_ttl: ${config.keep_alive_ttl}`,
    `allowed_products: ${config.allowed_products.length ? config.allowed_products.join(",") : "(不限)"}`,
    `allowed_projects: ${config.allowed_projects.length ? config.allowed_projects.join(",") : "(不限)"}`,
    `allow_insecure_tls: ${config.allow_insecure_tls}`,
    `session_store: ${config.session_store ?? "keyring"}`,
    ...(repoLine ? [repoLine] : []),
  ];
  return {
    config_path: configPath,
    initialized: true,
    config,
    repo_config,
    warnings,
    text: lines.join("\n"),
  };
}

export async function setConfigValue(
  rawKey: string,
  rawValue: string,
): Promise<{
  config_path: string;
  key: ConfigKey;
  config: Config;
  connectionChanged: boolean;
  text: string;
}> {
  const key = rawKey.trim() as ConfigKey;
  if (!CONFIG_KEYS.includes(key)) {
    throw new CliError(
      "INVALID_ARGUMENT",
      `不支持的配置项 ${rawKey}，可选：${CONFIG_KEYS.join(", ")}`,
    );
  }

  if (key === "base_url") {
    if (!isValidBaseUrl(rawValue)) {
      throw new CliError(
        "INVALID_ARGUMENT",
        "base_url 必须为合法的 http:// 或 https:// 地址，且不得包含凭据、查询参数或片段",
      );
    }
    const normalized = normalizeBaseUrl(rawValue);
    const existing = await loadConfigOptional();
    const connectionChanged = existing !== null && existing.base_url !== normalized;
    if (connectionChanged) {
      delete existing.default_account;
      delete existing.session_store;
      existing.allow_insecure_tls = false;
    }
    const updated = existing
      ? await saveConfig({ ...existing, base_url: normalized })
      : await initializeConfig(normalized);
    return {
      config_path: configPath,
      key,
      config: updated,
      connectionChanged,
      text: `已更新 base_url = ${updated.base_url}`,
    };
  }

  const current = await loadConfig();
  const next: Config = { ...current };
  const trimmed = rawValue.trim();

  if (key === "default_account") {
    if (!trimmed || trimmed === "null") {
      delete next.default_account;
    } else {
      const parsed = accountSchema.safeParse(trimmed);
      if (!parsed.success) throw new CliError("INVALID_ARGUMENT", "default_account 格式无效");
      next.default_account = parsed.data;
    }
    if (current.default_account !== next.default_account) delete next.session_store;
  } else if (key === "keep_alive_ttl") {
    const parsed = keepAliveTtl.safeParse(trimmed);
    if (!parsed.success)
      throw new CliError(
        "INVALID_ARGUMENT",
        "空闲时长需为 15 分钟至 8 小时的正整数时长，单位 m 或 h",
      );
    next.keep_alive_ttl = parsed.data;
  } else if (key === "default_output") {
    if (!trimmed || trimmed === "null") {
      delete next.default_output;
    } else {
      const parsed = OutputFormatEnum.safeParse(trimmed);
      if (!parsed.success) {
        throw new CliError(
          "INVALID_ARGUMENT",
          "default_output 仅支持 json、md、table、text 或 raw-json",
        );
      }
      next.default_output = parsed.data;
    }
  } else if (
    key === "allow_write" ||
    key === "allow_auto_relogin" ||
    key === "keep_alive" ||
    key === "allow_insecure_tls"
  ) {
    next[key] = parseBooleanValue(trimmed, key);
  } else {
    next[key] = parseIdListValue(trimmed, key);
  }

  const updated = await saveConfig(next);
  return {
    config_path: configPath,
    key,
    config: updated,
    connectionChanged:
      current.default_account !== updated.default_account ||
      current.allow_insecure_tls !== updated.allow_insecure_tls,
    text: `已更新 ${key} = ${JSON.stringify(updated[key] ?? null)}`,
  };
}
