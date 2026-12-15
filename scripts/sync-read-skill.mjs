import { cpSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const sourceDir = join(root, "skills", "zentao-legacy-cli");
const targetDir = join(root, "apps", "ztcli-read", "skills", "zentao-legacy-cli");
const requiredFiles = [
  "SKILL.md",
  "skill.manifest.json",
  "references/read-workflow.md",
  "references/write-guardrails.md",
  "references/effort-git.md",
  "references/troubleshooting.md",
];

// 从仓库根目录唯一真源同步技能文件到发布包目录，避免多份副本漂移。
if (!existsSync(join(sourceDir, "skill.manifest.json"))) {
  throw new Error(`缺少技能真源目录: ${sourceDir}`);
}
rmSync(targetDir, { recursive: true, force: true });
cpSync(sourceDir, targetDir, { recursive: true });
for (const rel of requiredFiles) {
  if (!existsSync(join(targetDir, rel))) {
    throw new Error(`技能同步不完整，缺少文件: ${rel}`);
  }
}
