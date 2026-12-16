import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { CliError } from "@ztcli/domain";
import { configDir } from "./config.js";
import { sanitize } from "./sanitize.js";

const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
const MAX_FILENAME_CHARS = 160;

// 仅拦截明显的高危本机密钥与环境凭据文件名，不误伤包含 token/secret 的普通业务文档。
const SENSITIVE_FILE_NAME_PATTERN =
  /^(?:\.env(?:\..+)?|id_rsa|id_ed25519|id_ecdsa|id_dsa)$|\.(?:pem|key)$/i;

export type ImageInfo = {
  mime: string;
  width: number;
  height: number;
};

export type LocalFilePathOptions = {
  cwd?: string | undefined;
  homeDir?: string | undefined;
};

export type VerifiedLocalFile = {
  resolvedPath: string;
  fileName: string;
  size: number;
};

// 净化文件名：防路径穿越、控制符与 Windows 保留设备名，最长 160 字符并保护扩展名不被截断。
export function cleanFileName(raw: string): string {
  let name = sanitize(raw.normalize("NFKC")).replaceAll("\\", "/").split("/").pop()?.trim() ?? "";
  name = Array.from(name)
    .filter((c) => c.charCodeAt(0) >= 32)
    .join("")
    .replace(/[<>:"|?*]/g, "_")
    .replace(/^\.+|[. ]+$/g, "");
  if (!name) return "attachment";
  const ext = extname(name);
  const suffix = Array.from(ext).length <= 24 ? ext : "";
  const limit = MAX_FILENAME_CHARS - Array.from(suffix).length;
  const stem = Array.from(name.slice(0, name.length - suffix.length));
  if (stem.length > limit)
    name =
      stem
        .slice(0, limit)
        .join("")
        .replace(/[. ]+$/, "") + suffix;
  if (/^(con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name)) {
    return (
      "_" +
      stem
        .slice(0, limit - 1)
        .join("")
        .replace(/[. ]+$/, "") +
      suffix
    );
  }
  return name || "attachment";
}

export function tryImageInfo(b: Buffer): ImageInfo | null {
  if (
    b.length >= 24 &&
    b.subarray(0, 8).equals(PNG_SIGNATURE) &&
    b.toString("latin1", 12, 16) === "IHDR"
  ) {
    return { mime: "image/png", width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  }
  if (b.length >= 10 && ["GIF87a", "GIF89a"].includes(b.toString("latin1", 0, 6))) {
    return { mime: "image/gif", width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  }
  if (
    b.length >= 30 &&
    b.toString("latin1", 0, 4) === "RIFF" &&
    b.toString("latin1", 8, 12) === "WEBP"
  ) {
    switch (b.toString("latin1", 12, 16)) {
      case "VP8X":
        return {
          mime: "image/webp",
          width: b.readUIntLE(24, 3) + 1,
          height: b.readUIntLE(27, 3) + 1,
        };
      case "VP8L":
        return {
          mime: "image/webp",
          width: (b.readUInt32LE(21) & 16383) + 1,
          height: ((b.readUInt32LE(21) >>> 14) & 16383) + 1,
        };
      case "VP8 ":
        return {
          mime: "image/webp",
          width: b.readUInt16LE(26) & 16383,
          height: b.readUInt16LE(28) & 16383,
        };
    }
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    const frame = scanJpegMarkers(b.subarray(2), b.length - 2);
    return typeof frame === "number" ? null : frame;
  }
  return null;
}

// 从 JPEG 标记边界开始扫描。长元数据跨过当前缓冲区时返回下次读取的相对偏移量。
export function scanJpegMarkers(b: Buffer, remaining: number): ImageInfo | number | null {
  for (let p = 0; p + 2 <= remaining; ) {
    if (p + 2 > b.length) return p;
    if (b[p] !== 0xff) break;
    const marker = b[p + 1];
    if (marker === 0xff) {
      p++;
      continue;
    }
    if (marker === 0xda || marker === 0xd9) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      p += 2;
      continue;
    }
    if (p + 4 > remaining) break;
    if (p + 4 > b.length) return p;
    const len = b.readUInt16BE(p + 2);
    if (len < 2 || p + 2 + len > remaining) break;
    if (len >= 7 && marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (p + 9 > b.length) return p;
      return { mime: "image/jpeg", height: b.readUInt16BE(p + 5), width: b.readUInt16BE(p + 7) };
    }
    p += 2 + len;
  }
  return null;
}

function normalizePathForCompare(target: string): string {
  const resolved = resolve(target);
  if (process.platform !== "win32") return resolved;
  return resolved
    .toLowerCase()
    .replace(/^\\\\\?\\unc\\/, "\\\\")
    .replace(/^\\\\\?\\/, "");
}

function isPathWithinOrEqual(targetPath: string, rootDir: string): boolean {
  const rel = relative(normalizePathForCompare(rootDir), normalizePathForCompare(targetPath));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function expandRealPath(target: string): Promise<string[]> {
  const abs = resolve(target);
  try {
    const real = await realpath(abs);
    return normalizePathForCompare(real) === normalizePathForCompare(abs) ? [abs] : [abs, real];
  } catch {
    return [abs];
  }
}

function sensitiveDirs(homeDirectory: string): string[] {
  return [
    join(homeDirectory, ".ssh"),
    join(homeDirectory, ".aws"),
    join(homeDirectory, ".gnupg"),
    join(homeDirectory, ".config", "ztcli"),
    configDir,
  ];
}

async function assertCandidatesNotSensitive(
  candidatePaths: readonly string[],
  homeDirectory: string,
): Promise<void> {
  const dirs = (await Promise.all(sensitiveDirs(homeDirectory).map(expandRealPath))).flat();
  for (const candidate of candidatePaths) {
    const name = basename(candidate);
    if (SENSITIVE_FILE_NAME_PATTERN.test(name)) {
      throw new CliError("POLICY_DENIED", `禁止读取或上传高危敏感文件（${name}）`);
    }
    for (const dir of dirs) {
      if (isPathWithinOrEqual(candidate, dir)) {
        throw new CliError("POLICY_DENIED", "禁止读取或上传敏感密钥或工具配置目录中的文件");
      }
    }
  }
}

// 解析真实路径（若文件存在）并拦截明显高危的本机密钥与配置目录。
export async function assertNotSensitivePath(
  filePath: string,
  options: LocalFilePathOptions = {},
): Promise<string> {
  const raw = filePath.trim();
  if (!raw || raw.includes("\0")) {
    throw new CliError("INVALID_ARGUMENT", "文件路径无效");
  }
  const absPath = resolve(options.cwd ?? process.cwd(), raw);
  const homeDirectory = options.homeDir ?? homedir();
  const candidates = await expandRealPath(absPath);
  await assertCandidatesNotSensitive(candidates, homeDirectory);
  return candidates.at(-1) ?? absPath;
}

// 读取/上传本地文件通用校验：允许任意目录与普通软链，但解析 realpath 后拦截高危密钥与配置目录。
export async function assertSafeLocalFilePath(
  filePath: string,
  options: LocalFilePathOptions = {},
): Promise<VerifiedLocalFile> {
  const raw = filePath.trim();
  if (!raw || raw.includes("\0")) {
    throw new CliError("INVALID_ARGUMENT", "文件路径无效");
  }
  const absPath = resolve(options.cwd ?? process.cwd(), raw);
  const homeDirectory = options.homeDir ?? homedir();

  await assertCandidatesNotSensitive([absPath], homeDirectory);

  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(absPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new CliError("INVALID_ARGUMENT", "目标文件不存在或路径无效");
    }
    throw new CliError("POLICY_DENIED", "无法读取目标文件元信息");
  }
  if (!info.isFile()) {
    throw new CliError("INVALID_ARGUMENT", "目标路径必须是常规文件");
  }

  let realPath: string;
  try {
    realPath = await realpath(absPath);
  } catch {
    throw new CliError("POLICY_DENIED", "无法解析目标文件的真实路径");
  }

  await assertCandidatesNotSensitive([absPath, realPath], homeDirectory);

  return {
    resolvedPath: realPath,
    fileName: basename(realPath),
    size: info.size,
  };
}

// 向上查找最近存在的祖先目录做 realpathSync 展开，并拼接剩余子路径（兼容悬空符号链接）。
function resolveRealOutputPath(absPath: string): string | null {
  const tail: string[] = [];
  let current = absPath;
  let symlinkHops = 0;
  for (;;) {
    try {
      const realAncestor = realpathSync(current);
      return tail.length > 0 ? join(realAncestor, ...tail.reverse()) : realAncestor;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw new CliError("POLICY_DENIED", "无法解析输出路径的真实目录");
      }
      if (code === "ENOENT") {
        try {
          if (lstatSync(current).isSymbolicLink()) {
            symlinkHops++;
            if (symlinkHops > 16) {
              throw new CliError("POLICY_DENIED", "输出路径符号链接层级过深");
            }
            current = resolve(dirname(current), readlinkSync(current));
            continue;
          }
        } catch (linkError) {
          if (linkError instanceof CliError) throw linkError;
        }
      }
      const parent = dirname(current);
      if (parent === current) return null;
      tail.push(basename(current));
      current = parent;
    }
  }
}

// 同时校验指定路径和已有祖先的真实路径，包含尚未创建的输出文件。
export function assertSafeOutputPath(targetPath: string): string {
  const raw = targetPath.trim();
  if (!raw || raw.includes("\0")) {
    throw new CliError("INVALID_ARGUMENT", "输出路径无效");
  }
  const resolved = resolve(raw);
  const candidates = [resolved];
  const realResolved = resolveRealOutputPath(resolved);
  if (realResolved && normalizePathForCompare(realResolved) !== normalizePathForCompare(resolved)) {
    candidates.push(realResolved);
  }

  const protectedDirs = [...new Set(sensitiveDirs(homedir()))];
  for (const dir of protectedDirs.slice()) {
    const real = resolveRealOutputPath(dir);
    if (real && real !== dir) protectedDirs.push(real);
  }

  for (const candidate of candidates) {
    const segments = candidate.split(/[\\/]+/).filter(Boolean);
    if (segments.some((segment) => segment.toLowerCase() === ".git")) {
      throw new CliError("POLICY_DENIED", "禁止写入 .git 元数据目录");
    }
    if (protectedDirs.some((dir) => isPathWithinOrEqual(candidate, dir))) {
      throw new CliError("POLICY_DENIED", "禁止写入密钥或本工具配置目录");
    }
  }
  return resolved;
}
