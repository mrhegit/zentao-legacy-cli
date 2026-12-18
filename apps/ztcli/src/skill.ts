import { createHash } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, parse, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { version } from "@ztcli/cli-shared";
import { CliError } from "@ztcli/domain";
import { assertSafeOutputPath } from "@ztcli/security";

// 优先定位独立 npm 包内技能目录，未找到时回退至工作区根目录唯一源文件。
export function resolveSkillDir(baseUrl: string | URL = import.meta.url): string {
  const packaged = resolve(fileURLToPath(new URL("../skills/zentao-legacy-cli/", baseUrl)));
  if (existsSync(join(packaged, "skill.manifest.json"))) return packaged;
  return resolve(fileURLToPath(new URL("../../../skills/zentao-legacy-cli/", baseUrl)));
}

const skillFiles = [
  "SKILL.md",
  "skill.manifest.json",
  ...["read-workflow", "write-workflow", "effort-git", "collab-playbooks", "troubleshooting"].map(
    (n) => `references/${n}.md`,
  ),
];

export const MIN_COMPATIBLE_SKILL_VERSION = "1.0.0";

type ParsedSemver = {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
};

const SEMVER_2_0_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

function parseSemverFull(input: unknown): ParsedSemver | null {
  if (typeof input !== "string") return null;
  const match = SEMVER_2_0_PATTERN.exec(input.trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

export function parseSemver(input: unknown): [number, number, number] | null {
  const parsed = parseSemverFull(input);
  return parsed ? [parsed.major, parsed.minor, parsed.patch] : null;
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemverFull(a);
  const pb = parseSemverFull(b);
  if (!pa || !pb) throw new CliError("STATE_CONFLICT", "无效的语义化版本号");
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;
  const len = Math.min(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i++) {
    const ai = pa.prerelease[i];
    const bi = pb.prerelease[i];
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) return Number(ai) - Number(bi);
    if (aNum !== bNum) return aNum ? -1 : 1;
    return ai < bi ? -1 : 1;
  }
  return pa.prerelease.length - pb.prerelease.length;
}

function parseMaxCliMajor(raw: unknown): number | null {
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : null;
}

export function evaluateInstalledSkill(
  parsed: Record<string, unknown>,
  cliVersion: string = version,
): {
  skill_version: string | null;
  min_cli_version: string | null;
  max_cli_major: number | null;
  compatible: boolean;
  update_available: boolean;
} {
  const skillVersion = typeof parsed.skill_version === "string" ? parsed.skill_version : null;
  const minCliVersion = typeof parsed.min_cli_version === "string" ? parsed.min_cli_version : null;
  const cliSemver = parseSemver(cliVersion);
  const skillSemver = parseSemver(skillVersion);
  const minSemver = parseSemver(minCliVersion);
  const maxCliMajor = parseMaxCliMajor(parsed.max_cli_major);
  const compatible =
    parsed.name === "zentao-legacy-cli" &&
    parsed.target_zentao === "biz-4.1.3" &&
    cliSemver !== null &&
    skillSemver !== null &&
    minSemver !== null &&
    maxCliMajor !== null &&
    minSemver[0] <= maxCliMajor &&
    cliSemver[0] <= maxCliMajor &&
    compareSemver(cliVersion, minCliVersion as string) >= 0 &&
    compareSemver(skillVersion as string, MIN_COMPATIBLE_SKILL_VERSION) >= 0;
  const update_available =
    cliSemver !== null &&
    skillSemver !== null &&
    compareSemver(cliVersion, skillVersion as string) > 0;
  return {
    skill_version: skillVersion,
    min_cli_version: minCliVersion,
    max_cli_major: maxCliMajor,
    compatible,
    update_available,
  };
}

export type SkillManifest = {
  name: string;
  skill_version: string;
  min_cli_version: string;
  max_cli_major: number;
  target_zentao: string;
};

export type DoctorSkillStatus =
  | (SkillManifest & { status: "ok"; available: true })
  | {
      status: "manifest_missing";
      available: false;
      name: null;
      skill_version: null;
      min_cli_version: null;
      max_cli_major: null;
      target_zentao: null;
      warning: string;
      remediation: string;
    };

export async function skillManifest(
  baseUrl: string | URL = import.meta.url,
): Promise<SkillManifest> {
  const skillDir = resolveSkillDir(baseUrl);
  const manifestPath = join(skillDir, "skill.manifest.json");
  let raw: string;
  try {
    raw = await readFile(manifestPath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new CliError(
        "NOT_FOUND",
        "内置 Skill 清单文件缺失（未找到 skill.manifest.json），无法读取或导出内置 Skill",
        { reason: "manifest_missing" },
      );
    }
    throw error;
  }
  const manifest = JSON.parse(raw) as Record<string, unknown>;
  const files = manifest.files;
  if (
    !Array.isArray(files) ||
    files.length !== skillFiles.length ||
    !skillFiles.every((file) => files.includes(file))
  ) {
    throw new CliError("STATE_CONFLICT", "内置 Skill 文件清单与 CLI 不一致");
  }
  const cliSemver = parseSemver(version);
  const minSemver = parseSemver(manifest.min_cli_version);
  const maxCliMajor = parseMaxCliMajor(manifest.max_cli_major);
  if (
    manifest.name !== "zentao-legacy-cli" ||
    manifest.skill_version !== version ||
    manifest.target_zentao !== "biz-4.1.3" ||
    !cliSemver ||
    !minSemver ||
    maxCliMajor === null ||
    minSemver[0] > maxCliMajor ||
    cliSemver[0] > maxCliMajor ||
    compareSemver(version, manifest.min_cli_version as string) < 0
  ) {
    throw new CliError("STATE_CONFLICT", "Skill 版本与当前 CLI 不兼容");
  }
  return manifest as SkillManifest;
}

export async function inspectBundledSkill(
  baseUrl: string | URL = import.meta.url,
): Promise<DoctorSkillStatus> {
  try {
    const manifest = await skillManifest(baseUrl);
    return {
      ...manifest,
      status: "ok",
      available: true,
    };
  } catch (error) {
    if (
      error instanceof CliError &&
      error.code === "NOT_FOUND" &&
      error.details.reason === "manifest_missing"
    ) {
      return {
        status: "manifest_missing",
        available: false,
        name: null,
        skill_version: null,
        min_cli_version: null,
        max_cli_major: null,
        target_zentao: null,
        warning: "未找到内置 skill.manifest.json，当前环境不可用内置 Skill 清单",
        remediation:
          "仅影响 skill export，不影响正常读写；如需导出 Skill，请安装完整 @mrhenpm/ztcli 发布包或同步内置 skills 目录",
      };
    }
    throw error;
  }
}

export type InstalledSkillStatus = {
  target: string;
  path: string;
  skill_version: string | null;
  min_cli_version: string | null;
  max_cli_major: number | null;
  compatible: boolean;
  update_available: boolean;
};

export const SKILL_TARGETS: Readonly<Record<string, (skillName: string) => string>> = {
  codex: (name) => join(homedir(), ".codex", "skills", name),
  claude: (name) => join(homedir(), ".claude", "skills", name),
  cursor: (name) => join(homedir(), ".cursor", "skills", name),
  agents: (name) => join(homedir(), ".agents", "skills", name),
};

const SKILL_NAME = "zentao-legacy-cli";

export async function scanInstalledSkills(cwd = process.cwd()): Promise<InstalledSkillStatus[]> {
  const candidates: Array<{ target: string; dir: string }> = [
    ...Object.entries(SKILL_TARGETS).map(([target, resolveDir]) => ({
      target,
      dir: resolveDir(SKILL_NAME),
    })),
    { target: "workspace_agents", dir: join(cwd, ".agents", "skills", SKILL_NAME) },
    { target: "workspace_claude", dir: join(cwd, ".claude", "skills", SKILL_NAME) },
    { target: "workspace_cursor", dir: join(cwd, ".cursor", "skills", SKILL_NAME) },
    { target: "workspace_codex", dir: join(cwd, ".codex", "skills", SKILL_NAME) },
  ];
  const seen = new Set<string>();
  const results: InstalledSkillStatus[] = [];
  for (const { target, dir } of candidates) {
    const normalized = process.platform === "win32" ? resolve(dir).toLowerCase() : resolve(dir);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    const manifestPath = join(dir, "skill.manifest.json");
    const stat = await lstat(manifestPath).catch(() => null);
    if (!stat?.isFile()) continue;
    try {
      const parsed = JSON.parse(await readFile(manifestPath, "utf8")) as Record<string, unknown>;
      results.push({
        target,
        path: resolve(dir),
        ...evaluateInstalledSkill(parsed, version),
      });
    } catch {
      results.push({
        target,
        path: resolve(dir),
        skill_version: null,
        min_cli_version: null,
        max_cli_major: null,
        compatible: false,
        update_available: false,
      });
    }
  }
  return results;
}

function isSamePath(a: string, b: string): boolean {
  const normalizedA = process.platform === "win32" ? resolve(a).toLowerCase() : resolve(a);
  const normalizedB = process.platform === "win32" ? resolve(b).toLowerCase() : resolve(b);
  return normalizedA === normalizedB;
}

export async function exportSkill(opts: { target?: string; to?: string; force?: boolean }) {
  const { target, to, force } = opts;
  if (!!target === !!to || (target && !Object.hasOwn(SKILL_TARGETS, target))) {
    throw new CliError("INVALID_ARGUMENT", "请指定一种 Skill 导出目标");
  }
  const skillDir = resolveSkillDir();
  const manifest = await skillManifest();
  const dest = to ? resolve(to) : SKILL_TARGETS[target as string](manifest.name);
  if (isSamePath(dest, skillDir) || isSamePath(dest, parse(dest).root)) {
    throw new CliError("POLICY_DENIED", "目标导出目录无效");
  }
  if (dest.split(sep).some((s) => s.toLowerCase() === ".zt-cache")) {
    throw new CliError("POLICY_DENIED", "技能不应安装到临时缓存目录");
  }
  assertSafeOutputPath(dest);
  await mkdir(dest, { recursive: true, mode: 0o700 });
  const actual = await realpath(dest);
  if (isSamePath(actual, await realpath(skillDir)) || isSamePath(actual, parse(actual).root)) {
    throw new CliError("POLICY_DENIED", "目标导出目录无效");
  }
  if (!force && (await readdir(dest)).length) {
    throw new CliError("SKILL_TARGET_EXISTS", "目标非空，必须明确指定 --force 才能替换同名文件");
  }
  // 替换前检查所有已有目标，避免写入链接指向的文件或只更新了一部分文档。
  for (const name of ["", "references", ...skillFiles]) {
    const path = assertSafeOutputPath(join(dest, name));
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (
      entry &&
      (name === "" || name === "references"
        ? !entry.isDirectory()
        : !entry.isFile() || entry.nlink > 1)
    ) {
      throw new CliError("POLICY_DENIED", "Skill 导出目录和文件不允许使用链接或其他特殊文件");
    }
  }
  await mkdir(join(dest, "references"), { recursive: true, mode: 0o700 });
  const checksums: Record<string, string> = {};
  for (const name of skillFiles) {
    const data = await readFile(join(skillDir, name));
    await writeFile(join(dest, name), data, { flag: force ? "w" : "wx", mode: 0o600 });
    checksums[name] = createHash("sha256").update(data).digest("hex");
  }
  return { directory: dest, files: skillFiles, checksums, skill_version: manifest.skill_version };
}
