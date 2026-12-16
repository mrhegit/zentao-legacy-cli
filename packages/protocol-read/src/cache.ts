import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { basename, join, resolve } from "node:path";
import { CliError } from "@ztcli/domain";
import { assertSafeOutputPath, normalizeBaseUrl } from "@ztcli/security";

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

async function cleanupExpiredCacheFiles(dir: string): Promise<void> {
  try {
    const cutoff = Date.now() - CACHE_TTL_MS;
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !/^ztcli-[a-f0-9-]{36}-/.test(entry.name)) continue;
      const path = join(dir, entry.name);
      const info = await lstat(path).catch(() => null);
      if (info?.isFile() && info.mtimeMs < cutoff) {
        await unlink(path).catch(() => {});
      }
    }
  } catch {
    // 清理失败不影响主流程。
  }
}

export async function cacheDirectory(site: string, directory?: string): Promise<string> {
  let username = "user";
  try {
    username = userInfo().username || username;
  } catch {
    username = process.env.USERNAME || process.env.USER || username;
  }
  const userHash = createHash("sha256").update(username).digest("hex").slice(0, 8);
  const siteHash = createHash("sha256").update(normalizeBaseUrl(site)).digest("hex").slice(0, 8);

  const dir =
    directory === undefined
      ? join(tmpdir(), `ztcli-cache-${userHash}`, siteHash)
      : resolve(directory);

  assertSafeOutputPath(dir);

  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (directory === undefined && code && ["EACCES", "EPERM", "EROFS"].includes(code)) {
      return cacheDirectory(site, ".zt-cache");
    }
    throw error;
  }

  // 仅在真正写入默认缓存目录或 .zt-cache 时懒清理超过 24 小时的工具缓存文件。
  if (directory === undefined || basename(dir).toLowerCase() === ".zt-cache") {
    await cleanupExpiredCacheFiles(dir);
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
    await unlink(tmp).catch(() => {});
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
