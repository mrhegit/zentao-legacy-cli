import { copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const target = process.argv[2];
const packageDirs = {
  read: join(root, "apps", "ztcli-read"),
  write: join(root, "apps", "ztcli-write"),
};

if (!target || !Object.hasOwn(packageDirs, target)) {
  throw new Error("用法: node scripts/sync-pkg-meta.mjs <read|write>");
}

const destDir = packageDirs[target];
const metaFiles = ["README.md", "LICENSE"];

// 从仓库根目录唯一真源同步 README.md 与 LICENSE 至待发布包目录，避免多份副本漂移。
for (const file of metaFiles) {
  const src = join(root, file);
  const dest = join(destDir, file);
  if (!existsSync(src)) {
    throw new Error(`缺少仓库根目录发布元数据文件: ${src}`);
  }
  copyFileSync(src, dest);
  if (!existsSync(dest)) {
    throw new Error(`同步发布元数据文件失败: ${dest}`);
  }
}
