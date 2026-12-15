import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { chmod, lstat, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { CliError } from "@ztcli/domain";
import { z } from "zod";

export const configDir = join(homedir(), ".config", "ztcli");
function configDirectory(baseDir?: string): string {
  return baseDir ?? configDir;
}
export function runDirectory(baseDir?: string): string {
  return join(configDirectory(baseDir), "run");
}
const policyPath = join(configDir, "policy.json");
const aclCachePath = join(runDirectory(), "acl-cache.json");
const aclCacheTtlMs = 30 * 60 * 1000;

function parseIpv4Octets(addr: string): [number, number, number, number] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(addr);
  if (!match) return null;
  const nums = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])] as const;
  if (nums.some((n) => n > 255)) return null;
  return [nums[0], nums[1], nums[2], nums[3]];
}

function isAlwaysForbiddenIpv4(a: number, b: number, c: number, d: number): boolean {
  // 永久禁止 0.0.0.0/8（未指定）、127.0.0.0/8（本机回环）、169.254.0.0/16（链路本地/云元数据）与 100.100.100.200（阿里云元数据）。
  return (
    a === 0 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 100 && b === 100 && c === 100 && d === 200)
  );
}

function isPrivateIpv4(a: number, b: number): boolean {
  // 拒绝 RFC1918（10/8、172.16/12、192.168/16）与 CGNAT（100.64/10）。
  return (
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

function parseIpv6Hextets(raw: string): number[] | null {
  let addr = raw.toLowerCase();
  const v4Tail = /^(.*:)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(addr);
  if (v4Tail) {
    const octets = parseIpv4Octets(v4Tail[2]);
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    addr = `${v4Tail[1]}${hi}:${lo}`;
  }
  const parts = addr.split("::");
  if (parts.length > 2) return null;
  const left = parts[0] ? parts[0].split(":") : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(":") : [];
  const missing = parts.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (parts.length === 1 && left.length !== 8)) return null;
  const full = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (full.length !== 8) return null;
  const nums: number[] = [];
  for (const part of full) {
    if (!/^[0-9a-f]{1,4}$/i.test(part)) return null;
    nums.push(Number.parseInt(part, 16));
  }
  return nums;
}

function extractEmbeddedIpv4(hextets: number[]): [number, number, number, number] | null {
  const zero4 = hextets[0] === 0 && hextets[1] === 0 && hextets[2] === 0 && hextets[3] === 0;
  // ::ffff:0:0/96（IPv4 映射）、::ffff:0:0:0/96（IPv4 转换）、64:ff9b::/96（NAT64）与已废弃的 ::/96 兼容地址。
  const isIpv4Mapped = zero4 && hextets[4] === 0 && hextets[5] === 0xffff;
  const isIpv4Translated = zero4 && hextets[4] === 0xffff && hextets[5] === 0;
  const isNat64 =
    hextets[0] === 0x0064 &&
    hextets[1] === 0xff9b &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0;
  const isIpv4Compat =
    zero4 && hextets[4] === 0 && hextets[5] === 0 && (hextets[6] !== 0 || hextets[7] > 1);
  if (isIpv4Mapped || isIpv4Translated || isNat64 || isIpv4Compat) {
    return [hextets[6] >> 8, hextets[6] & 0xff, hextets[7] >> 8, hextets[7] & 0xff];
  }
  return null;
}

function isAlwaysForbiddenIpv6(hextets: number[]): boolean {
  const zero6 =
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0;
  // 拒绝 ::（未指定）与 ::1（本机回环）。
  if (zero6 && hextets[6] === 0 && (hextets[7] === 0 || hextets[7] === 1)) return true;
  // 拒绝 fe80::/10（链路本地，涵盖 fe80..febf）。
  if ((hextets[0] & 0xffc0) === 0xfe80) return true;
  // 拒绝 fd00:ec2::254（AWS IMDSv2 IPv6 云元数据）。
  if (
    hextets[0] === 0xfd00 &&
    hextets[1] === 0x0ec2 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0 &&
    hextets[6] === 0 &&
    hextets[7] === 0x0254
  ) {
    return true;
  }
  const embedded = extractEmbeddedIpv4(hextets);
  if (embedded) {
    return isAlwaysForbiddenIpv4(embedded[0], embedded[1], embedded[2], embedded[3]);
  }
  return false;
}

// DNS 解析后 IP 安全校验：在建连前拦截指向回环、云元数据与未授权私网的域名解析与 DNS 重绑定。
export function assertSafeResolvedIp(ip: string, allowPrivateHost: boolean): void {
  const trimmed = ip.trim();
  const unwrapped =
    trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  if (!unwrapped || unwrapped.includes("%")) {
    throw new CliError("POLICY_DENIED", "解析后的目标 IP 不安全或包含作用域标识，拒绝连接");
  }
  const v4 = parseIpv4Octets(unwrapped);
  if (v4) {
    if (isAlwaysForbiddenIpv4(v4[0], v4[1], v4[2], v4[3])) {
      throw new CliError("POLICY_DENIED", "禁止连接回环、未指定或链路本地/云元数据地址");
    }
    if (!allowPrivateHost && isPrivateIpv4(v4[0], v4[1])) {
      throw new CliError(
        "POLICY_DENIED",
        "禁止连接内网或保留网段地址，如需连接内网禅道请在 policy.json 配置 allow_private_host: true",
      );
    }
    return;
  }
  const v6 = parseIpv6Hextets(unwrapped);
  if (!v6) {
    throw new CliError("POLICY_DENIED", "无法识别解析后的 IP 地址，拒绝连接");
  }
  if (isAlwaysForbiddenIpv6(v6)) {
    throw new CliError("POLICY_DENIED", "禁止连接回环、未指定或链路本地/云元数据地址");
  }
  if (!allowPrivateHost) {
    // 拒绝 ULA（fc00::/7）、站点本地（fec0::/10）及映射/NAT64 私网 IPv4。
    if ((v6[0] & 0xfe00) === 0xfc00 || (v6[0] & 0xffc0) === 0xfec0) {
      throw new CliError(
        "POLICY_DENIED",
        "禁止连接内网或保留网段地址，如需连接内网禅道请在 policy.json 配置 allow_private_host: true",
      );
    }
    const embedded = extractEmbeddedIpv4(v6);
    if (embedded && isPrivateIpv4(embedded[0], embedded[1])) {
      throw new CliError(
        "POLICY_DENIED",
        "禁止连接内网或保留网段地址，如需连接内网禅道请在 policy.json 配置 allow_private_host: true",
      );
    }
  }
}

// 即使显式开启 allow_private_host，也永久封禁回环地址、链路本地/云元数据地址、未指定地址与通配符。
function isAlwaysForbiddenHost(host: string): boolean {
  const bare = host.replace(/\.$/, "");
  if (!bare || bare.includes("*")) return true;
  if (/(?:^|\.)localhost$/i.test(bare)) return true;
  const ipv4 = parseIpv4Octets(bare);
  if (ipv4) {
    return isAlwaysForbiddenIpv4(ipv4[0], ipv4[1], ipv4[2], ipv4[3]);
  }
  if (host.startsWith("[") && host.endsWith("]")) {
    const hextets = parseIpv6Hextets(host.slice(1, -1).toLowerCase());
    if (!hextets) return true;
    return isAlwaysForbiddenIpv6(hextets);
  }
  return false;
}

export const WriteActionEnum = z.enum([
  "comment",
  "task.start",
  "effort.add",
  "task.finish",
  "bug.resolve",
]);

export const PolicySchema = z
  .object({
    schema_version: z.literal(1),
    allowed_host: z
      .string()
      .url()
      .refine((u) => {
        const parsed = URL.parse(u);
        if (!parsed || !/^https:\/\/[^@/?#\\\s]+\/?$/i.test(u)) return false;
        if (parsed.username || parsed.password) return false;
        const host = parsed.hostname.toLowerCase();
        // 无论是否放行内网地址，始终禁止空主机名、通配符、回环地址与云元数据地址，并强制 HTTPS 根路径。
        if (isAlwaysForbiddenHost(host)) return false;
        return (
          parsed.protocol === "https:" && parsed.pathname === "/" && !parsed.search && !parsed.hash
        );
      }, "必须为精确 HTTPS 根地址，且不得包含路径、查询参数、片段、凭据、通配符、回环或云元数据地址")
      .transform((u) => new URL(u).origin),
    allow_private_host: z.boolean().default(false),
    read_scope: z
      .object({
        blocked_products: z.array(z.number().int().positive()).default([]),
        blocked_projects: z.array(z.number().int().positive()).default([]),
      })
      .strict(),
    write_scope: z
      .object({
        enabled: z.boolean().default(false),
        allowed_products: z.array(z.number().int().positive()).default([]),
        allowed_projects: z.array(z.number().int().positive()).default([]),
        only_assigned_to_me: z.boolean().default(true),
        allowed_write_actions: z.array(WriteActionEnum).default([]),
      })
      .strict(),
    rate_limit: z
      .object({
        min_interval_ms: z.number().int().min(1000).max(60000).default(2000),
        max_writes_per_10min: z.number().int().min(1).max(30).default(10),
        max_writes_per_day: z.number().int().min(1).max(100).default(50),
        max_consecutive_auth_failures: z.number().int().min(1).max(2).default(2),
      })
      .strict(),
    session_refresh: z
      .object({
        enabled: z.boolean().default(true),
        min_interval_seconds: z.number().int().min(10).max(3600).default(60),
      })
      .strict()
      .default({ enabled: true, min_interval_seconds: 60 }),
    dlp: z
      .object({
        enabled: z.literal(true), // 策略中禁止关闭出站 DLP
        max_text_bytes: z.number().int().min(256).max(8192).default(4096),
        max_code_block_bytes: z.number().int().min(0).max(2048).default(1536),
        entropy_threshold: z.number().min(3.5).max(5.5).default(4.5),
        custom_blocked_patterns: z.array(z.string().min(1)).default([]),
      })
      .strict(),
    plan_ttl_seconds: z.number().int().min(30).max(600).default(300),
  })
  .strict()
  .superRefine((data, ctx) => {
    // 仅当用户在只读 policy.json 中显式开启 allow_private_host 时放行内网域名或内网 IP。
    if (data.allow_private_host) return;
    const parsed = URL.parse(data.allowed_host);
    if (!parsed) return;
    const host = parsed.hostname.toLowerCase();
    const bare = host.replace(/\.$/, "");
    // 默认严格禁止裸 IPv4/IPv6 字面量、无点号单标签主机名及常见内网/保留后缀。
    if (
      !bare.includes(".") ||
      host.startsWith("[") ||
      host.includes(":") ||
      /^\d+(?:\.\d+){0,3}$/.test(bare) ||
      /(?:^|\.)(?:localhost|local|internal|lan|arpa|home\.arpa)$/i.test(bare)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["allowed_host"],
        message:
          "必须为精确 HTTPS 非内网根域名，例如 https://zentao.example.invalid；如需连接内网地址，请在 policy.json 中配置 allow_private_host: true",
      });
    }
  });
export type Policy = z.infer<typeof PolicySchema>;

export const accountSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[^\s|=;\p{Cc}]+$/u);
const userConfig = z.strictObject({
  default_account: accountSchema.optional(),
  default_output: z.enum(["json", "md", "table", "text", "raw-json"]).optional(),
  session_store: z.enum(["keyring", "tmpfs"]).optional(),
});

export async function privateDirectory(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const dir = await lstat(path);
  if (
    dir.isSymbolicLink() ||
    !dir.isDirectory() ||
    (process.platform !== "win32" &&
      (dir.uid !== process.getuid?.() || (dir.mode & 0o777) !== 0o700))
  ) {
    throw new CliError("POLICY_INVALID", "配置或会话目录必须由当前用户独占，且不能使用符号链接");
  }
}

export async function ensureRunDirectory(baseDir?: string): Promise<string> {
  const dir = runDirectory(baseDir);
  await privateDirectory(dir);
  const info = await lstat(dir);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new CliError("POLICY_INVALID", "运行态目录不能使用符号链接");
  }
  return dir;
}

export async function readOptional(path: string) {
  try {
    const info = await lstat(path);
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      (process.platform !== "win32" && info.uid !== process.getuid?.())
    ) {
      throw new CliError("POLICY_INVALID", "受保护目录中存在非常规文件或属主异常");
    }
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function savePrivate(path: string, data: unknown) {
  const temp = `${path}.${randomUUID()}`;
  await writeFile(temp, JSON.stringify(data), { flag: "wx", mode: 0o600 });
  await rename(temp, path);
}

export async function loadConfig() {
  try {
    const text = await readOptional(join(configDir, "config.json"));
    return userConfig.parse(text === null ? {} : JSON.parse(text));
  } catch {
    throw new CliError("POLICY_INVALID", "用户配置无效，请检查 config.json");
  }
}

export type WindowsAclRule = {
  sid: string;
  accessControlType: "Allow" | "Deny";
};

// 校验 Windows ACL 规则：仅允许当前用户、SYSTEM 与 Administrators 受控特权主体，严禁非特权主体与 Deny 规则。
export function isWindowsAclSafe(
  ownerSid: string,
  currentUserSid: string,
  isProtected: boolean,
  rules: WindowsAclRule[],
  requireProtected: boolean,
): boolean {
  const allowed = new Set([currentUserSid, "S-1-5-18", "S-1-5-32-544"]);
  if (!allowed.has(ownerSid)) return false;
  if (requireProtected && !isProtected) return false;
  if (rules.length === 0) return false;
  let hasCurrentUser = false;
  for (const rule of rules) {
    if (rule.accessControlType !== "Allow") return false;
    if (!allowed.has(rule.sid)) return false;
    if (rule.sid === currentUserSid) hasCurrentUser = true;
  }
  return hasCurrentUser;
}

// Windows 的 chmod(0400) 只标记只读，必须另验所有者和 DACL。路径通过环境单独传入，不拼入脚本。
function windowsAcl(initialize: boolean) {
  const script = `
$ErrorActionPreference='Stop'
$d=$env:ZTCLI_ACL_DIR
$p=$env:ZTCLI_ACL_FILE
$me=[System.Security.Principal.WindowsIdentity]::GetCurrent().User
$allowed=@($me.Value,'S-1-5-18','S-1-5-32-544')
function Test-SafeAcl($target,$isDir,$requireProtected){
  $acl=if($isDir){[System.IO.Directory]::GetAccessControl($target)}else{[System.IO.File]::GetAccessControl($target)}
  $owner=$acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value
  if($owner -notin $allowed){exit 1}
  if($requireProtected -and !$acl.AreAccessRulesProtected){exit 1}
  $rules=$acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier])
  if($rules.Count -eq 0){exit 1}
  $hasMe=$false
  foreach($r in $rules){
    if($r.AccessControlType -ne 'Allow'){exit 1}
    if($r.IdentityReference.Value -notin $allowed){exit 1}
    if($r.IdentityReference.Value -eq $me.Value){$hasMe=$true}
  }
  if(!$hasMe){exit 1}
}
if($env:ZTCLI_ACL_CREATE -eq '1'){
  $dacl=[System.IO.Directory]::GetAccessControl($d)
  $dacl.SetAccessRuleProtection($true,$false)
  $dacl.SetAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($me,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
  [System.IO.Directory]::SetAccessControl($d,$dacl)
  $facl=[System.IO.File]::GetAccessControl($p)
  $facl.SetAccessRuleProtection($true,$false)
  $facl.SetAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($me,'FullControl','Allow'))
  [System.IO.File]::SetAccessControl($p,$facl)
}
Test-SafeAcl $d $true $false
Test-SafeAcl $p $false $true
`;
  const systemRoot =
    process.env.SystemRoot && /^[A-Za-z]:\\/.test(process.env.SystemRoot)
      ? process.env.SystemRoot
      : "C:\\Windows";
  execFileSync(
    join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      windowsHide: true,
      stdio: "ignore",
      timeout: 8000,
      env: {
        ...process.env,
        ZTCLI_ACL_DIR: configDir,
        ZTCLI_ACL_FILE: policyPath,
        ZTCLI_ACL_CREATE: initialize ? "1" : "0",
      },
    },
  );
}

export async function initializePolicy(host: string): Promise<Policy> {
  const result = PolicySchema.safeParse({
    schema_version: 1,
    allowed_host: host,
    read_scope: {},
    write_scope: {},
    rate_limit: {},
    dlp: { enabled: true },
  });
  if (!result.success) {
    throw new CliError(
      "POLICY_INVALID",
      "请填写精确的 HTTPS 非内网根域名；如需连接内网禅道，请先在 policy.json 中配置 allow_private_host: true",
    );
  }
  try {
    await privateDirectory(configDir);
    await writeFile(policyPath, `${JSON.stringify(result.data, null, 2)}\n`, {
      flag: "wx",
      mode: 0o400,
    });
    if (process.platform === "win32") windowsAcl(true);
    await ensureRunDirectory();
    await chmod(policyPath, 0o400);
    return result.data;
  } catch {
    throw new CliError("POLICY_INVALID", "无法独占创建并锁定 policy.json，请检查文件与权限");
  }
}

const aclCacheSchema = z.strictObject({
  schema_version: z.literal(1),
  username: z.string().min(1),
  verified_at: z.number().nonnegative(),
  dir_ino: z.string().regex(/^-?\d+$/),
  dir_ctime_ns: z.string().regex(/^-?\d+$/),
  file_ino: z.string().regex(/^-?\d+$/),
  file_birthtime_ns: z.string().regex(/^-?\d+$/),
  file_ctime_ns: z.string().regex(/^-?\d+$/),
  file_mtime_ns: z.string().regex(/^-?\d+$/),
  file_size: z.string().regex(/^\d+$/),
  policy_sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

type AclFingerprint = Omit<z.infer<typeof aclCacheSchema>, "schema_version" | "verified_at">;

function currentUsername(): string {
  try {
    const name = userInfo().username;
    if (name) return name;
  } catch {
    // 部分受限环境可能无法读取用户记录，回退环境变量。
  }
  return process.env.USERNAME || process.env.USER || "unknown";
}

function buildAclFingerprint(
  dirInfo: BigIntStats,
  fileInfo: BigIntStats,
  policyBytes: Buffer,
): AclFingerprint {
  return {
    username: currentUsername(),
    dir_ino: String(dirInfo.ino),
    dir_ctime_ns: String(dirInfo.ctimeNs),
    file_ino: String(fileInfo.ino),
    file_birthtime_ns: String(fileInfo.birthtimeNs),
    file_ctime_ns: String(fileInfo.ctimeNs),
    file_mtime_ns: String(fileInfo.mtimeNs),
    file_size: String(fileInfo.size),
    policy_sha256: createHash("sha256").update(policyBytes).digest("hex"),
  };
}

// Fail-Closed 校验 Windows ACL 缓存：任一指纹、哈希或有效期不匹配即回退完整 PowerShell 校验。
async function isWindowsAclCacheValid(expected: AclFingerprint, now: number): Promise<boolean> {
  try {
    const runInfo = await lstat(runDirectory());
    if (runInfo.isSymbolicLink() || !runInfo.isDirectory()) return false;
    const raw = await readOptional(aclCachePath);
    if (raw === null) return false;
    const cached = aclCacheSchema.parse(JSON.parse(raw));
    if (cached.verified_at > now || now - cached.verified_at >= aclCacheTtlMs) return false;
    return (
      cached.username === expected.username &&
      cached.dir_ino === expected.dir_ino &&
      cached.dir_ctime_ns === expected.dir_ctime_ns &&
      cached.file_ino === expected.file_ino &&
      cached.file_birthtime_ns === expected.file_birthtime_ns &&
      cached.file_ctime_ns === expected.file_ctime_ns &&
      cached.file_mtime_ns === expected.file_mtime_ns &&
      cached.file_size === expected.file_size &&
      cached.policy_sha256 === expected.policy_sha256
    );
  } catch {
    return false;
  }
}

// 写入 ACL 缓存至 configDir/run/：纯原子写，不推进父目录 configDir.ctimeNs；若目录只读导致失败则静默忽略。
async function writeWindowsAclCache(
  fingerprint: AclFingerprint,
  verifiedAt: number,
): Promise<void> {
  try {
    await ensureRunDirectory();
    await savePrivate(aclCachePath, {
      schema_version: 1,
      ...fingerprint,
      verified_at: verifiedAt,
    });
  } catch {
    // 写缓存失败不影响策略加载，下次仍走完整校验。
  }
}

export type LoadPolicyOptions = {
  forceAclCheck?: boolean;
};

export async function loadPolicy(
  askHost?: () => Promise<string>,
  options?: LoadPolicyOptions,
): Promise<Policy> {
  try {
    const info = await lstat(policyPath, { bigint: true });
    await privateDirectory(configDir);
    if (process.platform === "win32") {
      // 先确保 run/ 存在再采集 configDir 指纹，避免首次建目录推进 configDir.ctimeNs 导致缓存首次失效。
      try {
        await ensureRunDirectory();
      } catch (runError) {
        const code = (runError as NodeJS.ErrnoException).code;
        if (!code || !["EACCES", "EPERM", "EROFS"].includes(code)) throw runError;
      }
    }
    const dirInfo = await lstat(configDir, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n || !dirInfo.isDirectory()) throw new Error();
    if (process.platform === "win32") {
      if ((info.mode & 0o222n) !== 0n) throw new Error();
      const rawBytes = await readFile(policyPath);
      const fingerprint = buildAclFingerprint(dirInfo, info, rawBytes);
      const now = Date.now();
      const cacheHit = !options?.forceAclCheck && (await isWindowsAclCacheValid(fingerprint, now));
      if (!cacheHit) {
        windowsAcl(false);
        await writeWindowsAclCache(fingerprint, now);
      }
      return PolicySchema.parse(JSON.parse(rawBytes.toString("utf8")));
    }
    const uid = process.getuid?.();
    if (uid === undefined || info.uid !== BigInt(uid) || (info.mode & 0o777n) !== 0o400n) {
      throw new Error();
    }
    return PolicySchema.parse(JSON.parse(await readFile(policyPath, "utf8")));
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code === "ENOENT" &&
      askHost &&
      process.stdin.isTTY &&
      process.stderr.isTTY
    ) {
      const policy = await initializePolicy(await askHost());
      const command =
        process.platform === "win32"
          ? 'attrib +R "$HOME\\.config\\ztcli\\policy.json"'
          : "chmod 400 ~/.config/ztcli/policy.json";
      process.stderr.write(`已创建并锁定只读策略。后续人工修改后请重新锁定，执行 ${command}\n`);
      return policy;
    }
    throw new CliError(
      "POLICY_INVALID",
      "请核对 policy.json 的内容、属主与只读权限，首次使用请在独立终端运行 ztcli-read auth login",
    );
  }
}
