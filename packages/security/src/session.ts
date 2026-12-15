import { lstat, statfs, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { CliError } from "@ztcli/domain";
import { z } from "zod";
import {
  accountSchema,
  configDir,
  loadConfig,
  privateDirectory,
  readOptional,
  savePrivate,
} from "./policy.js";

const ttl = 8 * 60 * 60 * 1000;
const clockSkewToleranceMs = 60_000;

// 识别 Linux Secret Service / D-Bus 不可用错误，兼容 WSL2 或 systemd-logind 已设置总线地址但无守护进程场景。
export function isSecretServiceUnavailable(error: unknown): boolean {
  if (!process.env.DBUS_SESSION_BUS_ADDRESS) return true;
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error ?? "");
  return /(?:secret[\s-]?service|d-?bus|org\.freedesktop\.secrets|no[\s_-]?storage|platform[\s_-]?failure|unavailable|serviceunknown|autolaunch|cannot connect|connection refused|no such (?:file|interface|service))/i.test(
    text,
  );
}
const sessionSchema = z.strictObject({
  v: z.literal(1),
  origin: z.string(),
  account: accountSchema,
  cookie_name: z.literal("zentaosid"),
  // 仅接收可作为单个 Cookie 值的可见字符，阻止分号或换行插入其他字段。
  sid: z.string().regex(/^[!#$%&'()*+\-./0-9:<=>?@A-Z[\]^_`a-z{|}~]+$/),
  issued_at: z.iso.datetime(),
  expires_at: z.iso.datetime(),
  // 首次手工登录写 null，自动刷新后记录当前 ISO 时间。
  last_refreshed_at: z.iso.datetime().nullable(),
});
export type Session = z.infer<typeof sessionSchema>;

const credentialSchema = z.strictObject({
  v: z.literal(1),
  origin: z.string(),
  account: accountSchema,
  password: z.string().min(1).max(512),
  saved_at: z.iso.datetime(),
});
export type SavedCredential = z.infer<typeof credentialSchema>;

export type SaveSessionOptions = {
  consent?: () => Promise<boolean>;
  refreshed?: boolean;
};

type SecretStore = Pick<
  import("@napi-rs/keyring").Entry,
  "getPassword" | "setPassword" | "deletePassword"
>;

export async function keyring(origin: string, account: string): Promise<SecretStore> {
  const { Entry } = await import("@napi-rs/keyring");
  return new Entry("ztcli.session.v1", `${origin}|${account}`, {
    linux: { store: "secret-service" },
  });
}

// 独立密码条目仅连接系统凭据库，Linux 强制走 secret-service，绝不降级至 tmpfs。
async function credentialKeyring(origin: string, account: string): Promise<SecretStore> {
  const { Entry } = await import("@napi-rs/keyring");
  return new Entry("ztcli.credential.v1", `${origin}|${account}`, {
    linux: { store: "secret-service" },
  });
}

// 该后端只在无 D-Bus 的 Linux 上由真人明确选择。检查实际文件系统，不能只信任 XDG 路径名。
class EphemeralShmSessionStore {
  async path() {
    const uid = process.getuid?.();
    if (process.platform !== "linux" || uid === undefined)
      throw new CliError("POLICY_DENIED", "临时会话仅允许使用 Linux 内存文件系统");
    const root = process.env.XDG_RUNTIME_DIR;
    if (root) {
      const parent = await lstat(root);
      if (
        !isAbsolute(root) ||
        !parent.isDirectory() ||
        parent.uid !== uid ||
        (parent.mode & 0o077) !== 0
      )
        throw new CliError("POLICY_DENIED", "XDG 运行目录不安全");
    }
    const dir = root ? join(root, "ztcli") : join("/dev/shm", `ztcli-${uid}`);
    if ((await statfs(root ?? "/dev/shm")).type !== 0x01021994)
      throw new CliError("POLICY_DENIED", "拒绝在非 tmpfs 上保存会话");
    await privateDirectory(dir);
    const file = join(dir, "session.json");
    const info = await lstat(file).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (
      info &&
      (!info.isFile() || info.nlink !== 1 || info.uid !== uid || (info.mode & 0o777) !== 0o600)
    ) {
      throw new CliError("POLICY_DENIED", "临时会话文件权限或属主异常");
    }
    return { file, exists: !!info };
  }
  async setPassword(data: string) {
    const { file, exists } = await this.path();
    if (exists) await unlink(file);
    await writeFile(file, data, { mode: 0o600, flag: "wx" });
  }
  async getPassword() {
    const { file } = await this.path();
    return readOptional(file);
  }
  async deletePassword() {
    const { file, exists } = await this.path();
    if (exists) await unlink(file);
    return exists;
  }
}

export async function saveSession(
  origin: string,
  account: string,
  sid: string,
  consentOrOptions?: (() => Promise<boolean>) | SaveSessionOptions,
): Promise<Session> {
  const consent =
    typeof consentOrOptions === "function" ? consentOrOptions : consentOrOptions?.consent;
  const refreshed =
    typeof consentOrOptions === "function" ? false : Boolean(consentOrOptions?.refreshed);
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const parsed = sessionSchema.safeParse({
    v: 1,
    account,
    origin,
    cookie_name: "zentaosid",
    sid,
    issued_at: nowIso,
    expires_at: new Date(now + ttl).toISOString(),
    last_refreshed_at: refreshed ? nowIso : null,
  });
  if (!parsed.success) throw new CliError("AUTH_REQUIRED", "会话格式不合法");
  const encoded = JSON.stringify(parsed.data);
  if (Buffer.byteLength(encoded, "utf8") > 1024)
    throw new CliError("POLICY_DENIED", "会话超过 1024 字节，拒绝保存");
  const config = await loadConfig();
  try {
    await (await keyring(origin, account)).setPassword(encoded);
    config.session_store = "keyring";
    // 切换至系统凭据库时，尽力清理此前可能残留的 Linux tmpfs 会话。
    if (process.platform === "linux") {
      await new EphemeralShmSessionStore().deletePassword().catch(() => {});
    }
  } catch (error) {
    if (
      process.platform !== "linux" ||
      !isSecretServiceUnavailable(error) ||
      !process.stdin.isTTY ||
      !process.stderr.isTTY ||
      !consent ||
      !(await consent())
    ) {
      throw new CliError("AUTH_REQUIRED", "无法写入系统凭据库，未保存会话");
    }
    await new EphemeralShmSessionStore().setPassword(encoded);
    config.session_store = "tmpfs";
  }
  config.default_account = account;
  await savePrivate(join(configDir, "config.json"), config);
  return parsed.data;
}

export async function getSession(origin: string): Promise<Session | null> {
  const { default_account: account, session_store } = await loadConfig();
  if (!account) return null;
  const isTmpfs = session_store === "tmpfs";
  try {
    const store = isTmpfs ? new EphemeralShmSessionStore() : await keyring(origin, account);
    const encoded = await store.getPassword();
    if (encoded === null) return null;
    if (Buffer.byteLength(encoded, "utf8") > 1024)
      throw new CliError("POLICY_DENIED", "拒绝超长会话");
    const session = sessionSchema.parse(JSON.parse(encoded));
    if (session.origin !== origin || session.account !== account)
      throw new CliError("POLICY_DENIED", "会话来源或账号不匹配");
    const issued = Date.parse(session.issued_at);
    const now = Date.now();
    // 容忍不超过 60 秒的 NTP 时钟回拨，超过则视为异常会话并删除。
    if (issued > now + clockSkewToleranceMs) {
      await store.deletePassword();
      throw new CliError("SESSION_EXPIRED", "会话已过期");
    }
    // Linux tmpfs 临时会话严格执行 8 小时过期清理；OS Keyring 会话不再本地提前淘汰，交由服务端裁决。
    if (isTmpfs && (now >= issued + ttl || now >= Date.parse(session.expires_at))) {
      await store.deletePassword();
      throw new CliError("SESSION_EXPIRED", "会话已过期");
    }
    return session;
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError("AUTH_REQUIRED", "无法从安全存储读取有效会话");
  }
}

export async function clearSession(origin: string): Promise<boolean> {
  const { default_account: account, session_store } = await loadConfig();
  if (!account) return false;
  try {
    const primary =
      session_store === "tmpfs" ? new EphemeralShmSessionStore() : await keyring(origin, account);
    const deletedPrimary = Boolean(await primary.deletePassword());
    let deletedSecondary = false;
    // Linux 下登出时尽力同步清理另一后端的残留会话。
    if (process.platform === "linux") {
      const secondary =
        session_store === "tmpfs" ? await keyring(origin, account) : new EphemeralShmSessionStore();
      deletedSecondary = Boolean(
        await Promise.resolve(secondary.deletePassword()).catch(() => false),
      );
    }
    return deletedPrimary || deletedSecondary;
  } catch {
    throw new CliError("POLICY_DENIED", "本地会话删除失败，请手动核验安全存储");
  }
}

async function readValidatedCredential(
  expectedOrigin: string,
  expectedAccount: string,
): Promise<SavedCredential | null> {
  if (!accountSchema.safeParse(expectedAccount).success) {
    throw new CliError("POLICY_DENIED", "凭据账号格式不合法");
  }
  let encoded: string | null;
  try {
    const store = await credentialKeyring(expectedOrigin, expectedAccount);
    encoded = await store.getPassword();
  } catch {
    throw new CliError("AUTH_REQUIRED", "无法从系统凭据库读取凭据");
  }
  if (encoded === null) return null;
  if (Buffer.byteLength(encoded, "utf8") > 1024) {
    throw new CliError("POLICY_DENIED", "拒绝超长凭据");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(encoded);
  } catch {
    throw new CliError("POLICY_DENIED", "凭据内容损坏");
  }
  const parsed = credentialSchema.safeParse(raw);
  if (!parsed.success) {
    throw new CliError("POLICY_DENIED", "凭据结构不合法");
  }
  if (parsed.data.origin !== expectedOrigin || parsed.data.account !== expectedAccount) {
    throw new CliError("POLICY_DENIED", "凭据来源或账号不匹配");
  }
  return parsed.data;
}

// 仅在系统凭据库中独立保存账号密码，绝不落盘或写入 Linux tmpfs。
export async function saveCredential(
  origin: string,
  account: string,
  password: string,
): Promise<void> {
  const config = await loadConfig();
  if (config.session_store === "tmpfs") {
    throw new CliError("POLICY_DENIED", "Linux tmpfs 临时会话模式禁止保存密码");
  }
  const parsed = credentialSchema.safeParse({
    v: 1,
    origin,
    account,
    password,
    saved_at: new Date().toISOString(),
  });
  if (!parsed.success) {
    throw new CliError("POLICY_DENIED", "凭据格式不合法");
  }
  if (parsed.data.origin !== origin || parsed.data.account !== account) {
    throw new CliError("POLICY_DENIED", "凭据来源或账号不匹配");
  }
  const encoded = JSON.stringify(parsed.data);
  if (Buffer.byteLength(encoded, "utf8") > 1024) {
    throw new CliError("POLICY_DENIED", "凭据超过 1024 字节，拒绝保存");
  }
  try {
    await (await credentialKeyring(origin, account)).setPassword(encoded);
  } catch {
    throw new CliError("AUTH_REQUIRED", "无法将密码写入系统凭据库，未保存凭据");
  }
}

export async function getCredential(
  origin: string,
  account?: string,
): Promise<SavedCredential | null> {
  const config = await loadConfig();
  if (config.session_store === "tmpfs") return null;
  const targetAccount = account ?? config.default_account;
  if (!targetAccount) return null;
  return readValidatedCredential(origin, targetAccount);
}

// 仅检查独立密码条目的存在性与完整性，绝不向调用方返回密码内容。
export async function hasCredential(origin: string, account?: string): Promise<boolean> {
  const config = await loadConfig();
  if (config.session_store === "tmpfs") return false;
  const targetAccount = account ?? config.default_account;
  if (!targetAccount) return false;
  try {
    return (await readValidatedCredential(origin, targetAccount)) !== null;
  } catch {
    return false;
  }
}

// 删除独立密码条目；实际删除返回 true，条目本不存在返回 false。
// Linux 下即便当前处于 tmpfs 模式，也尽力尝试清理历史遗留的系统凭据库密码（无 Secret Service 时忽略异常）。
export async function clearCredential(origin: string, account?: string): Promise<boolean> {
  const config = await loadConfig();
  const targetAccount = account ?? config.default_account;
  if (!targetAccount) return false;
  if (!accountSchema.safeParse(targetAccount).success) {
    throw new CliError("POLICY_DENIED", "凭据账号格式不合法");
  }
  if (config.session_store === "tmpfs") {
    if (process.platform !== "linux") return false;
    try {
      const store = await credentialKeyring(origin, targetAccount);
      return Boolean(await store.deletePassword());
    } catch {
      return false;
    }
  }
  try {
    const store = await credentialKeyring(origin, targetAccount);
    return Boolean(await store.deletePassword());
  } catch {
    throw new CliError("POLICY_DENIED", "本地保存的密码删除失败，请手动核验系统凭据库");
  }
}
