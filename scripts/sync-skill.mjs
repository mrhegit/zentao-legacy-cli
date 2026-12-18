import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const sourceDir = join(root, "skills", "zentao-legacy-cli");
const targetDir = join(root, "apps", "ztcli", "skills", "zentao-legacy-cli");
const manifestPath = join(sourceDir, "skill.manifest.json");
const skillDocPath = join(sourceDir, "SKILL.md");
const pkgPath = join(root, "apps", "ztcli", "package.json");
const cliSharedPath = join(root, "packages", "cli-shared", "src", "index.ts");

function parseFrontmatterMetadata(markdown) {
  const normalized = markdown.replace(/\r\n/g, "\n");
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(normalized);
  if (!match) {
    throw new Error(`SKILL.md 缺少有效的 YAML Frontmatter: ${skillDocPath}`);
  }
  const fields = {};
  for (const key of ["skill_version", "min_cli_version", "target_zentao"]) {
    const fieldMatch = new RegExp(`^\\s*${key}:\\s*["']?([^"'\\n]+?)["']?\\s*$`, "m").exec(
      match[1],
    );
    fields[key] = fieldMatch ? fieldMatch[1].trim() : null;
  }
  return fields;
}

if (!existsSync(manifestPath)) {
  throw new Error(`缺少技能源文件清单: ${manifestPath}`);
}
if (!existsSync(skillDocPath)) {
  throw new Error(`缺少技能主文档: ${skillDocPath}`);
}
if (!existsSync(pkgPath)) {
  throw new Error(`缺少 CLI 包配置: ${pkgPath}`);
}

const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const cliPkg = JSON.parse(readFileSync(pkgPath, "utf8"));
const frontmatter = parseFrontmatterMetadata(readFileSync(skillDocPath, "utf8"));

if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
  throw new Error("skill.manifest.json 缺少有效的 files 文件清单");
}

const mismatches = [];
const entry = join(root, "apps", "ztcli", "bin", "ztcli.mjs");
const version = execFileSync(process.execPath, [entry, "--version"], {
  encoding: "utf8",
  windowsHide: true,
}).trim();
if (version !== cliPkg.version) {
  mismatches.push(
    `CLI --version (${version}) 与 apps/ztcli/package.json.version (${cliPkg.version}) 不一致`,
  );
}
const cliSharedMatch = /export\s+const\s+version\s*=\s*["']([^"']+)["']/.exec(
  readFileSync(cliSharedPath, "utf8"),
);
const cliSharedVersion = cliSharedMatch?.[1] ?? null;
if (cliSharedVersion !== cliPkg.version) {
  mismatches.push(
    `packages/cli-shared/src/index.ts version (${cliSharedVersion ?? "缺失"}) 与 apps/ztcli/package.json.version (${cliPkg.version}) 不一致`,
  );
}
if (manifest.skill_version !== cliPkg.version) {
  mismatches.push(
    `skill.manifest.json.skill_version (${manifest.skill_version}) 与 apps/ztcli/package.json.version (${cliPkg.version}) 不一致`,
  );
}
for (const key of ["skill_version", "min_cli_version", "target_zentao"]) {
  if (!frontmatter[key] || frontmatter[key] !== manifest[key]) {
    mismatches.push(
      `SKILL.md frontmatter.${key} (${frontmatter[key] ?? "缺失"}) 与 skill.manifest.json.${key} (${manifest[key] ?? "缺失"}) 不一致`,
    );
  }
}
if (mismatches.length > 0) {
  throw new Error(`技能元数据版本校验失败:\n- ${mismatches.join("\n- ")}`);
}

const manifestFiles = manifest.files.map((rel) => {
  if (typeof rel !== "string" || !rel.trim()) {
    throw new Error("skill.manifest.json.files 包含非法文件路径项");
  }
  const clean = normalize(rel);
  if (isAbsolute(clean) || clean.startsWith("..")) {
    throw new Error(`skill.manifest.json.files 包含越界路径: ${rel}`);
  }
  return rel;
});

for (const rel of manifestFiles) {
  const srcFile = join(sourceDir, rel);
  if (!existsSync(srcFile)) {
    throw new Error(`技能源文件缺失清单中声明的文件: ${rel}`);
  }
}

rmSync(targetDir, { recursive: true, force: true });
for (const rel of manifestFiles) {
  const srcFile = join(sourceDir, rel);
  const dstFile = join(targetDir, rel);
  mkdirSync(dirname(dstFile), { recursive: true });
  cpSync(srcFile, dstFile);
  if (!existsSync(dstFile)) {
    throw new Error(`技能同步不完整，缺少文件: ${rel}`);
  }
}
