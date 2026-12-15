import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { basename, dirname, join, parse, relative, resolve, sep } from "node:path";
import { CliError } from "@ztcli/domain";
import { configDir, sanitize } from "@ztcli/security";

function runGit(cwd: string, args: string[]) {
  return spawnSync("git", ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=", ...args], {
    cwd,
    windowsHide: true,
    timeout: 5000,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    },
  });
}

// 凡位于 Git 工作树内的任何目标路径，都必须在写入前证实已被仓库 .gitignore 忽略。
export async function ensureGitIgnoredIfInsideRepo(
  targetPath: string,
  isDirectory = false,
): Promise<void> {
  const target = resolve(targetPath);
  let probeDir = target;
  while (!existsSync(probeDir) && probeDir !== dirname(probeDir)) {
    probeDir = dirname(probeDir);
  }
  if (!existsSync(probeDir)) return;
  try {
    const stat = await lstat(probeDir);
    if (!stat.isDirectory()) probeDir = dirname(probeDir);
  } catch {
    return;
  }
  const targetDetail = { target_path: sanitize(target) };
  // 合并为单次 git rev-parse，降低 Windows 子进程开销；.git 目录内 --show-toplevel 会退出 128 但首行已输出 true。
  const rev = runGit(probeDir, [
    "rev-parse",
    "--is-inside-git-dir",
    "--is-inside-work-tree",
    "--show-toplevel",
  ]);
  const lines = rev.stdout.trim().split(/\r?\n/).filter(Boolean);
  if (lines[0] === "true") {
    throw new CliError("GITIGNORE_MISSING", "禁止向 .git 元数据目录写入业务缓存", targetDetail);
  }
  if (lines[1] !== "true") return;
  if (rev.status !== 0 || !lines[2]) {
    throw new CliError("GITIGNORE_MISSING", "无法确认仓库根目录，拒绝写入未忽略路径", targetDetail);
  }
  const repoRoot = resolve(lines[2]);
  const rel = relative(repoRoot, target).replaceAll("\\", "/");
  if (!rel || rel === "." || rel.startsWith("../")) {
    throw new CliError("GITIGNORE_MISSING", "仓库根目录本身未被 Git 忽略", targetDetail);
  }
  const direct = runGit(repoRoot, ["check-ignore", "-q", "--", rel]);
  if (direct.status === 0) return;
  if (isDirectory) {
    const dirRule = runGit(repoRoot, ["check-ignore", "-q", "--", `${rel}/`]);
    if (dirRule.status === 0) return;
  }
  throw new CliError(
    "GITIGNORE_MISSING",
    "目标路径位于 Git 仓库内但未被 .gitignore 忽略",
    targetDetail,
  );
}

export async function cacheDirectory(
  site: string,
  directory?: string,
  existingOnly = false,
): Promise<string> {
  const user = createHash("sha256").update(userInfo().username).digest("hex").slice(0, 8);
  const origin = createHash("sha256").update(new URL(site).origin).digest("hex").slice(0, 8);
  // macOS 的系统临时路径常以 /var 的系统链接开头，只解析系统提供的父目录。
  const base = resolve(
    directory ??
      join(
        process.platform === "darwin" ? await realpath(tmpdir()) : tmpdir(),
        `ztcli-cache-${user}`,
      ),
  );
  const dir = directory === undefined ? join(base, origin) : base;
  if (existingOnly && !existsSync(dir)) return dir;
  if ((dir + sep).toLowerCase().startsWith((configDir + sep).toLowerCase()))
    throw new CliError("POLICY_DENIED", "不得写入认证目录");

  // 仅做存量清理且目录不可读/只读时直接跳过，绝不回退到工作区新建 .zt-cache。
  if (existingOnly) {
    try {
      const stats = await lstat(dir);
      if (!stats.isDirectory() || stats.isSymbolicLink()) return dir;
      if (process.getuid && (stats.uid !== process.getuid() || (stats.mode & 0o077) !== 0))
        return dir;
      const cutoff = Date.now() - 24 * 60 * 60 * 1000;
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (!entry.isFile() || !/^ztcli-[a-f0-9-]{36}-/.test(entry.name)) continue;
        const path = join(dir, entry.name);
        const info = await lstat(path);
        if (info.isFile() && info.mtimeMs < cutoff) await unlink(path);
      }
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        ["EACCES", "EPERM", "EROFS", "ENOENT"].includes(String(error.code))
      )
        return dir;
      throw error;
    }
    return dir;
  }

  // 先校验 Git 忽略规则，再创建目录，避免在未忽略的仓库留下任何数据。
  await ensureGitIgnoredIfInsideRepo(dir, true);

  try {
    let path = parse(dir).root;
    for (const part of dir.slice(path.length).split(sep)) {
      if (!part) continue;
      path = join(path, part);
      if (!existsSync(path)) await mkdir(path, { recursive: true, mode: 0o700 });
      const stats = await lstat(path);
      if (!stats.isDirectory() || stats.isSymbolicLink())
        throw new CliError("POLICY_DENIED", "缓存路径不得包含符号链接");
      if (
        (directory === undefined || basename(dir).toLowerCase() === ".zt-cache") &&
        (path === dir || path === base) &&
        process.getuid &&
        (stats.uid !== process.getuid() || (stats.mode & 0o077) !== 0)
      )
        throw new CliError("POLICY_DENIED", "缓存目录属主或权限不安全");
    }
  } catch (error) {
    if (
      directory === undefined &&
      error instanceof Error &&
      "code" in error &&
      ["EACCES", "EPERM", "EROFS"].includes(String(error.code))
    )
      return cacheDirectory(site, ".zt-cache");
    throw error;
  }
  if (directory !== undefined && basename(dir).toLowerCase() !== ".zt-cache") return dir;
  // 仅清理工具自身生成的文件，保留用户目录中的其他文件、子目录和链接。
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !/^ztcli-[a-f0-9-]{36}-/.test(entry.name)) continue;
    const path = join(dir, entry.name);
    const info = await lstat(path);
    if (info.isFile() && info.mtimeMs < cutoff) await unlink(path);
  }
  return dir;
}

export async function saveCacheFile(
  dir: string,
  name: string,
  data: Buffer | string,
): Promise<string> {
  if (!name || /[\\/:]/.test(name)) throw new CliError("INVALID_ARGUMENT", "无效缓存文件名");
  const path = join(dir, `ztcli-${randomUUID()}-${name}`);
  const tmp = `${path}.tmp`;
  await writeFile(tmp, data, { flag: "wx", mode: 0o600 });
  try {
    await rename(tmp, path);
  } catch (error) {
    await unlink(tmp);
    throw error;
  }
  return path;
}

export async function spillText(
  dir: string,
  content: string,
  ext: "md" | "json" = "md",
): Promise<{ path: string; lines: number; bytes: number }> {
  const safeExt = ext === "json" ? "json" : "md";
  const path = await saveCacheFile(dir, `spill.${safeExt}`, content);
  return {
    path,
    lines: content.split("\n").length,
    bytes: Buffer.byteLength(content, "utf8"),
  };
}
