import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { CliError } from "@ztcli/domain";
import { z } from "zod";
import {
  accountSchema,
  type Config,
  configDir,
  getBasePath,
  getBaseUrlOrigin,
  readOptionalFile,
  savePrivateJson,
} from "./config.js";

export const sessionFilePath = join(configDir, "session.json");

const identity = {
  v: z.literal(1),
  origin: z.string().min(1),
  base_path: z.string().default(""),
  account: accountSchema,
};

const sessionSchema = z.object({
  ...identity,
  cookie_name: z.literal("zentaosid"),
  // 仅允许单个 Cookie 值中的可见 ASCII 字符，阻止分号或换行注入其他头字段。
  sid: z.string().regex(/^[!#$%&'()*+\-./0-9:<=>?@A-Z[\]^_`a-z{|}~]+$/),
  issued_at: z.iso.datetime(),
  last_refreshed_at: z.iso.datetime().nullable(),
});
type Session = z.infer<typeof sessionSchema>;

const credentialSchema = z.object({
  ...identity,
  password: z.string().min(1).max(512),
  saved_at: z.iso.datetime(),
});
type SavedCredential = z.infer<typeof credentialSchema>;

type SecretStore = Pick<
  import("@napi-rs/keyring").Entry,
  "getPassword" | "setPassword" | "deletePassword"
>;

async function keyring(
  kind: "session" | "credential",
  baseUrl: string,
  account: string,
): Promise<SecretStore> {
  const { Entry } = await import("@napi-rs/keyring");
  return new Entry(`ztcli.${kind}.v1`, `${baseUrl}|${account}`, {
    linux: { store: "secret-service" },
  });
}

export async function saveSession(
  baseUrl: string,
  account: string,
  sid: string,
  refreshed = false,
): Promise<{ session: Session; store: "keyring" | "file"; warning?: string }> {
  const nowIso = new Date().toISOString();
  const parsed = sessionSchema.safeParse({
    v: 1,
    origin: getBaseUrlOrigin(baseUrl),
    base_path: getBasePath(baseUrl),
    account,
    cookie_name: "zentaosid",
    sid,
    issued_at: nowIso,
    last_refreshed_at: refreshed ? nowIso : null,
  });
  if (!parsed.success) {
    throw new CliError("AUTH_REQUIRED", "会话格式不合法");
  }
  try {
    await (await keyring("session", baseUrl, account)).setPassword(JSON.stringify(parsed.data));
  } catch {
    await savePrivateJson(sessionFilePath, parsed.data);
    return { session: parsed.data, store: "file" };
  }
  if ((await deleteSessionFile(baseUrl, account)) === null) {
    return {
      session: parsed.data,
      store: "keyring",
      warning: "无法确认旧会话文件已清除，请检查 ~/.config/ztcli/session.json。",
    };
  }
  return { session: parsed.data, store: "keyring" };
}

export async function getSession(
  config: Pick<Config, "base_url" | "default_account" | "session_store">,
  warnings?: string[],
): Promise<Session | null | undefined> {
  const { base_url: baseUrl, default_account: account } = config;
  if (!account) return null;
  try {
    const encoded =
      config.session_store === "file"
        ? await readOptionalFile(sessionFilePath)
        : await (await keyring("session", baseUrl, account)).getPassword();
    if (encoded === null) return null;
    const parsed = sessionSchema.parse(JSON.parse(encoded));
    if (parsed.origin + parsed.base_path !== baseUrl || parsed.account !== account) return null;
    return parsed;
  } catch {
    const message =
      config.session_store === "file"
        ? "无法读取或解析本地会话文件，请检查 ~/.config/ztcli/session.json。"
        : "无法读取或解析系统密钥环中的会话，请检查密钥环是否可用。";
    if (!warnings) throw new CliError("AUTH_REQUIRED", message);
    warnings.push(message);
    return undefined;
  }
}

async function deleteSessionFile(baseUrl: string, account: string): Promise<boolean | null> {
  try {
    const raw = await readOptionalFile(sessionFilePath);
    if (raw === null) return false;
    // 即使会话内容损坏，也只清除能确认属于当前站点和账号的文件。
    const owner = z.object(identity).parse(JSON.parse(raw));
    if (owner.origin + owner.base_path !== baseUrl || owner.account !== account) return false;
    await unlink(sessionFilePath);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? false : null;
  }
}

export async function clearSession(config: Config): Promise<boolean | null> {
  const { base_url: baseUrl, default_account: account } = config;
  if (!account) return false;
  const deletedKeyring = await clearCredential(config, "session");
  const deletedFile = await deleteSessionFile(baseUrl, account);
  if (deletedKeyring === null || deletedFile === null) return null;
  return deletedKeyring || deletedFile;
}

export async function getCredential(config: Config): Promise<SavedCredential | null> {
  const { base_url: baseUrl, default_account: account } = config;
  if (!account) return null;
  try {
    const encoded = await (await keyring("credential", baseUrl, account)).getPassword();
    if (encoded === null) return null;
    const parsed = credentialSchema.parse(JSON.parse(encoded));
    if (parsed.origin + parsed.base_path !== baseUrl || parsed.account !== account) return null;
    return parsed;
  } catch {
    return null;
  }
}

// 密码仅存系统凭据库，绝不以明文落盘；若系统 Keyring 不可用则返回 false。
export async function saveCredential(
  baseUrl: string,
  account: string,
  password: string,
): Promise<boolean> {
  const parsed = credentialSchema.safeParse({
    v: 1,
    origin: getBaseUrlOrigin(baseUrl),
    base_path: getBasePath(baseUrl),
    account,
    password,
    saved_at: new Date().toISOString(),
  });
  // 登录已成功。当前密码无法保存时，调用方仍须清除旧密码。
  if (!parsed.success) return false;
  try {
    await (await keyring("credential", baseUrl, account)).setPassword(JSON.stringify(parsed.data));
    return true;
  } catch {
    return false;
  }
}

export async function hasCredential(config: Config): Promise<boolean> {
  return (await getCredential(config)) !== null;
}

// true 已删除，false 确认无条目，null 仍存在或无法确认。
export async function clearCredential(
  config: Config,
  kind: "credential" | "session" = "credential",
): Promise<boolean | null> {
  const { base_url: baseUrl, default_account: account } = config;
  if (!account) return false;
  try {
    const entry = await keyring(kind, baseUrl, account);
    try {
      if (await entry.deletePassword()) return true;
    } catch {
      // 凭据库拒绝删除时仍可能允许读取，核实是否有旧密码。
    }
    return (await entry.getPassword()) === null ? false : null;
  } catch {
    return null;
  }
}
