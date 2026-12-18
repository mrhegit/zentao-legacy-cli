import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { CliError } from "@ztcli/domain";
import { z } from "zod";

export const configDir = join(homedir(), ".config", "ztcli");
export const configPath = join(configDir, "config.json");

export function runDirectory(baseDir?: string): string {
  return join(baseDir ?? configDir, "run");
}

export const accountSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[^\s|=;\p{Cc}]+$/u);

export const OutputFormatEnum = z.enum(["json", "md", "table", "text", "raw-json"]);
export type OutputFormat = z.infer<typeof OutputFormatEnum>;

export function isValidBaseUrl(raw: string): boolean {
  const trimmed = raw.trim();
  const parsed = URL.parse(trimmed);
  if (!parsed) return false;
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (!parsed.hostname || parsed.hostname.includes("*")) return false;
  if (parsed.username || parsed.password) return false;
  if (parsed.search || parsed.hash) return false;
  return true;
}

export function normalizeBaseUrl(raw: string): string {
  const parsed = new URL(raw.trim());
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${cleanPath}`;
}

export function getBaseUrlOrigin(baseUrl: string): string {
  return new URL(normalizeBaseUrl(baseUrl)).origin;
}

export function getBasePath(baseUrl: string): string {
  const parsed = new URL(normalizeBaseUrl(baseUrl));
  return parsed.pathname === "/" ? "" : parsed.pathname;
}

export function buildSiteUrl(baseUrl: string, path: string): string {
  const normalized = normalizeBaseUrl(baseUrl);
  const parsed = new URL(normalized);
  const basePath = parsed.pathname === "/" ? "" : parsed.pathname;
  const relPath = path.startsWith("/") ? path : `/${path}`;
  if (basePath && (relPath === basePath || relPath.startsWith(`${basePath}/`))) {
    return parsed.origin + relPath;
  }
  return normalized + relPath;
}

export function stripBasePath(pathname: string, baseUrl: string): string {
  const basePath = getBasePath(baseUrl);
  if (basePath && (pathname === basePath || pathname.startsWith(`${basePath}/`))) {
    const rest = pathname.slice(basePath.length);
    return rest || "/";
  }
  return pathname;
}

export function durationMinutes(value: string): number {
  const match = /^([1-9]\d*)(m|h)$/.exec(value);
  return match ? Number(match[1]) * (match[2] === "h" ? 60 : 1) : Number.NaN;
}

export const keepAliveTtl = z.string().refine((value) => {
  const minutes = durationMinutes(value);
  return minutes >= 15 && minutes <= 480;
});

export const ConfigSchema = z.object({
  base_url: z
    .string()
    .trim()
    .refine(
      isValidBaseUrl,
      "必须为合法的 http:// 或 https:// 禅道地址，且不得包含凭据、查询参数或片段",
    )
    .transform(normalizeBaseUrl),
  default_account: accountSchema.optional(),
  default_output: OutputFormatEnum.optional(),
  allow_write: z.boolean().default(true),
  allow_auto_relogin: z.boolean().default(true),
  keep_alive: z.boolean().default(true),
  keep_alive_ttl: keepAliveTtl.default("2h"),
  allowed_products: z.array(z.number().int().positive()).default([]),
  allowed_projects: z.array(z.number().int().positive()).default([]),
  allow_insecure_tls: z.boolean().default(false),
  session_store: z.enum(["keyring", "file"]).optional(),
});

export type Config = z.infer<typeof ConfigSchema>;
export type ConfigInput = z.input<typeof ConfigSchema>;

export async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
}

export async function ensureRunDirectory(baseDir?: string): Promise<string> {
  const dir = runDirectory(baseDir);
  await ensurePrivateDir(dir);
  return dir;
}

export async function readOptionalFile(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function savePrivateJson(path: string, data: unknown): Promise<void> {
  await ensurePrivateDir(dirname(path));
  const temp = `${path}.${randomUUID()}.tmp`;
  await writeFile(temp, `${JSON.stringify(data, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(temp, path);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        // Windows 下并发读取目标文件时 rename 可能短暂返回 EPERM/EBUSY/EACCES，有限退避重试。
        if (
          process.platform === "win32" &&
          attempt < 5 &&
          (code === "EPERM" || code === "EBUSY" || code === "EACCES")
        ) {
          await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
          continue;
        }
        throw error;
      }
    }
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

export async function initializeConfig(
  baseUrl: string,
  overrides: Partial<Omit<ConfigInput, "base_url">> = {},
): Promise<Config> {
  const result = ConfigSchema.safeParse({
    ...overrides,
    base_url: baseUrl,
  });
  if (!result.success) {
    throw new CliError(
      "CONFIG_INVALID",
      "请输入合法的 http:// 或 https:// 禅道地址（不得包含内嵌用户名/密码、查询参数或片段）",
    );
  }
  await savePrivateJson(configPath, result.data);
  return result.data;
}

export async function saveConfig(config: Config): Promise<Config> {
  const parsed = ConfigSchema.safeParse(config);
  if (!parsed.success) {
    throw new CliError(
      "CONFIG_INVALID",
      "配置字段无效，请检查 base_url（合法 http:// 或 https:// 地址，不含凭据/查询参数/片段）及其他配置项",
    );
  }
  await savePrivateJson(configPath, parsed.data);
  return parsed.data;
}

export async function loadConfigOptional(): Promise<Config | null> {
  const raw = await readOptionalFile(configPath);
  if (raw === null) return null;
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new CliError("CONFIG_INVALID", `配置文件 JSON 格式无效，请检查 ${configPath}`);
  }
  const parsed = ConfigSchema.safeParse(json);
  if (!parsed.success) {
    throw new CliError("CONFIG_INVALID", `配置文件字段无效，请检查 ${configPath}`);
  }
  return parsed.data;
}

export async function loadConfig(askBaseUrl?: () => Promise<string>): Promise<Config> {
  const existing = await loadConfigOptional();
  if (existing) return existing;
  if (askBaseUrl) {
    return initializeConfig(await askBaseUrl());
  }
  throw new CliError(
    "CONFIG_INVALID",
    `未找到配置文件（${configPath}），请先运行 ztcli auth login 初始化`,
  );
}
