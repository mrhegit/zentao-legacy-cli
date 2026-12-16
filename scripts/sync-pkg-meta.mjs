import { copyFileSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const pkgDir = join(root, "apps", "ztcli");
const DEFAULT_REPO_WEB_URL = "https://github.com/mrhegit/zentao-legacy-cli";

function resolveRepoWebUrl(dir) {
  const pkgJsonPath = join(dir, "package.json");
  if (!existsSync(pkgJsonPath)) {
    return DEFAULT_REPO_WEB_URL;
  }
  const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
  const rawUrl = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    return DEFAULT_REPO_WEB_URL;
  }
  return rawUrl
    .trim()
    .replace(/^git\+/, "")
    .replace(/\.git$/, "")
    .replace(/\/$/, "");
}

function rewriteInlineSegment(segment, repoWebUrl) {
  return segment.replace(/\]\(([^)\s]+)\)/g, (full, rawTarget) => {
    if (rawTarget.startsWith("#") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawTarget)) {
      return full;
    }
    const hashIdx = rawTarget.indexOf("#");
    const rawPath = hashIdx === -1 ? rawTarget : rawTarget.slice(0, hashIdx);
    const fragment = hashIdx === -1 ? "" : rawTarget.slice(hashIdx);
    const normalizedPath = rawPath.replace(/^\.\//, "");
    if (!normalizedPath || normalizedPath.startsWith("/")) {
      return full;
    }
    const absTarget = join(root, normalizedPath);
    if (!existsSync(absTarget)) {
      return full;
    }
    const kind = statSync(absTarget).isDirectory() ? "tree" : "blob";
    const urlPath = normalizedPath.replace(/\\/g, "/");
    return `](${repoWebUrl}/${kind}/main/${urlPath}${fragment})`;
  });
}

function rewriteRelativeLinksForNpm(markdown, repoWebUrl) {
  const lines = markdown.split("\n");
  let fenceChar = null;
  let fenceLen = 0;

  return lines
    .map((line) => {
      const trimmed = line.trimStart();
      const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
      if (fenceMatch?.[1]) {
        const ch = fenceMatch[1][0];
        const len = fenceMatch[1].length;
        if (fenceChar === null) {
          fenceChar = ch;
          fenceLen = len;
        } else if (fenceChar === ch && len >= fenceLen && trimmed.slice(len).trim() === "") {
          fenceChar = null;
          fenceLen = 0;
        }
        return line;
      }
      if (fenceChar !== null) {
        return line;
      }
      return line
        .split(/(`[^`]+`)/g)
        .map((part, idx) => (idx % 2 === 1 ? part : rewriteInlineSegment(part, repoWebUrl)))
        .join("");
    })
    .join("\n");
}

function syncPackageMeta(dir) {
  const readmeSrc = join(root, "README.md");
  const readmeDest = join(dir, "README.md");
  if (!existsSync(readmeSrc)) {
    throw new Error(`缺少仓库根目录发布元数据文件: ${readmeSrc}`);
  }
  const repoWebUrl = resolveRepoWebUrl(dir);
  const rawReadme = readFileSync(readmeSrc, "utf8");
  const transformedReadme = rewriteRelativeLinksForNpm(rawReadme, repoWebUrl);
  writeFileSync(readmeDest, transformedReadme, "utf8");

  const licenseSrc = join(root, "LICENSE");
  const licenseDest = join(dir, "LICENSE");
  if (!existsSync(licenseSrc)) {
    throw new Error(`缺少仓库根目录发布元数据文件: ${licenseSrc}`);
  }
  copyFileSync(licenseSrc, licenseDest);
}

syncPackageMeta(pkgDir);
