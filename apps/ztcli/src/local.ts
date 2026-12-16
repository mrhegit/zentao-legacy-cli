import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, parse, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { git, repoConfig, version } from "@ztcli/cli-shared";
import { CliError } from "@ztcli/domain";
import { checkId, formPath } from "@ztcli/protocol-read";
import { assertSafeOutputPath, buildSiteUrl, sanitize } from "@ztcli/security";
import { parseDateFlag } from "./write/parse.js";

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
          "仅影响 skill export，不影响正常读写；如需导出 Skill，请安装完整 @mrhegit/ztcli 发布包或同步内置 skills 目录",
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

export async function scanInstalledSkills(): Promise<InstalledSkillStatus[]> {
  const candidates: Array<{ target: string; dir: string }> = [
    { target: "codex", dir: join(homedir(), ".codex", "skills", "zentao-legacy-cli") },
    { target: "claude", dir: join(homedir(), ".claude", "skills", "zentao-legacy-cli") },
    { target: "cursor", dir: join(homedir(), ".cursor", "skills", "zentao-legacy-cli") },
    { target: "agents", dir: join(homedir(), ".agents", "skills", "zentao-legacy-cli") },
    {
      target: "workspace_agents",
      dir: join(process.cwd(), ".agents", "skills", "zentao-legacy-cli"),
    },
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
  if (!!target === !!to || (target && !["codex", "claude", "cursor", "agents"].includes(target))) {
    throw new CliError("INVALID_ARGUMENT", "请指定一种 Skill 导出目标");
  }
  const skillDir = resolveSkillDir();
  const manifest = await skillManifest();
  const dest = to ? resolve(to) : join(homedir(), `.${target}`, "skills", manifest.name);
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

export type DraftOptions = {
  storyCheck?: {
    story_id: number | null;
    story_version: number | null;
    latest_version: number | null;
    story_version_drift: boolean | null;
  };
  id?: string;
  project?: string;
  product?: string;
  story?: string;
  task?: string;
  module?: string;
  parent?: string;
  build?: string;
  severity?: string;
  pri?: string;
  type?: string;
  estimate?: string;
  deadline?: string;
  assignedTo?: string;
  review?: boolean;
  open?: boolean;
  out?: string;
  title?: string;
  base?: string;
  since?: string;
};

function yamlString(value: string): string {
  return JSON.stringify(value.replace(/[\r\n]+/g, " "));
}

function yamlScalar(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "number") return String(value);
  return yamlString(value);
}

function checkLevel(raw: string | undefined, flag: string, fallback: number): number {
  if (raw === undefined) return fallback;
  if (!/^[1-4]$/.test(raw.trim())) {
    throw new CliError("INVALID_ARGUMENT", `参数 ${flag} 必须为 1 至 4 的整数`);
  }
  return Number(raw.trim());
}

function checkNonNegativeNumber(raw: string | undefined, flag: string, fallback: number): number {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(trimmed)) {
    throw new CliError("INVALID_ARGUMENT", `参数 ${flag} 必须为非负数字`);
  }
  return Number(trimmed);
}

function checkOptionalToken(raw: string | undefined, flag: string, fallback: string): string {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!/^[^\s\p{Cc}]{1,64}$/u.test(trimmed)) {
    throw new CliError("INVALID_ARGUMENT", `参数 ${flag} 格式无效`);
  }
  return trimmed;
}

function formatFrontmatter(lines: string[]): string {
  return `---\n${lines.join("\n")}\n---\n\n`;
}

function checkOptionalModuleId(raw: string | undefined, fallback: number | undefined): number {
  if (raw === undefined) return fallback ?? 0;
  const trimmed = raw.trim();
  if (!/^(?:0|[1-9]\d{0,9})$/.test(trimmed)) {
    throw new CliError("INVALID_ARGUMENT", "参数 --module 必须为非负整数");
  }
  return Number(trimmed);
}

export function checkSince(raw: string): string {
  const value = raw.trim();
  if (!value || value.length > 64 || value.startsWith("-")) {
    throw new CliError("INVALID_ARGUMENT", "参数 --since 格式无效");
  }
  const isoMatch =
    /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(value);
  if (isoMatch) {
    const [, date, hh, mm, ss] = isoMatch;
    parseDateFlag(date, "--since");
    if (hh !== undefined && (Number(hh) > 23 || Number(mm) > 59 || Number(ss ?? 0) > 59)) {
      throw new CliError("INVALID_ARGUMENT", "参数 --since 日期时间超出合法范围");
    }
    return value;
  }
  if (
    /^(?:today|yesterday|[1-9]\d{0,3}[ .](?:second|minute|hour|day|week|month|year)s?[ .]ago)$/i.test(
      value,
    )
  ) {
    return value;
  }
  throw new CliError(
    "INVALID_ARGUMENT",
    "参数 --since 仅支持 YYYY-MM-DD（可选时间）或相对日期（如 7 days ago、yesterday）",
  );
}

type FileStat = { path: string; additions: number | null; deletions: number | null };

export async function draft(baseUrl: string, kind: string, opts: DraftOptions) {
  let path: string;
  let content = "";
  let evidence:
    | {
        base: string | null;
        since: string | null;
        commits: { hash: string; subject: string }[];
        committed: FileStat[];
        working_tree: FileStat[];
      }
    | undefined;
  let frontmatter = "";
  const id = opts.id === undefined ? undefined : checkId(opts.id);
  const title =
    opts.title ??
    (kind === "effort" && id
      ? `任务 #${id} 工时草稿`
      : kind === "resolve" && id
        ? `Bug #${id} 解决说明草稿`
        : kind === "subtasks"
          ? opts.parent
            ? `任务 #${checkId(opts.parent)} 子任务拆分草稿`
            : "批量子任务拆分草稿"
          : "");
  if (/[\r\n]/.test(title)) throw new CliError("INVALID_ARGUMENT", "标题仅允许单行");
  if (kind === "effort" || kind === "resolve") {
    if (!id) throw new CliError("INVALID_ARGUMENT", "需要任务号或 Bug 号");
    if (opts.base !== undefined && opts.since !== undefined)
      throw new CliError("INVALID_ARGUMENT", "--base 与 --since 不能同时指定");
    const since = opts.since === undefined ? undefined : checkSince(opts.since);
    const base = opts.base ?? "HEAD";
    if (!/^[a-zA-Z0-9_./~^+-]{1,160}$/.test(base) || base.startsWith("-")) {
      throw new CliError("INVALID_ARGUMENT", "Git 基线无效");
    }
    const rev = opts.base
      ? git(["rev-parse", "--verify", "--end-of-options", `${base}^{commit}`])
      : null;
    const range = rev ? `${rev}..HEAD` : "HEAD";
    const log = [
      "log",
      "--no-show-signature",
      "--no-decorate",
      "--no-merges",
      "-n",
      "30",
      ...(since ? [`--since=${since}`] : []),
    ];
    const commits = git([...log, "--format=%H%x09%s", range, "--"])
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [hash, ...subject] = line.split("\t");
        return { hash, subject: sanitize(subject.join("\t")) };
      });
    // -z 保留原始路径，禁用重命名折叠以便按单一路径累加行数。
    const stat = ["--no-ext-diff", "--no-textconv", "--no-renames", "--numstat", "-z"];
    const [committed, working_tree] = [
      git([...(rev ? ["diff"] : [...log, "--format="]), ...stat, range, "--"]),
      git(["diff", ...stat, "HEAD", "--"]),
    ].map((raw) => {
      const files = new Map<string, FileStat>();
      for (const entry of raw.split("\0")) {
        if (!entry) continue;
        const [added, removed, ...name] = entry.split("\t");
        const file = name.join("\t");
        const previous = files.get(file);
        const binary = added.trim() === "-" || previous?.additions === null;
        files.set(file, {
          path: sanitize(file),
          additions: binary ? null : Number(added) + (previous?.additions ?? 0),
          deletions: binary ? null : Number(removed) + (previous?.deletions ?? 0),
        });
      }
      return [...files.values()];
    });
    evidence = { base: rev, since: since ?? null, commits, committed, working_tree };
    const [committedStat, dirtyStat] = [committed, working_tree].map((files) =>
      files
        .map(
          ({ path, additions, deletions }) =>
            `${path} | ${additions === null ? "二进制文件" : `+${additions} -${deletions}`}`,
        )
        .join("\n"),
    );
    const summary = [
      "### 已提交记录与改动统计",
      commits.map(({ hash, subject }) => `${hash.slice(0, 8)} ${subject}`).join("\n") ||
        "无匹配提交记录",
      committedStat,
      "### 工作区未提交变动",
      dirtyStat || "无未提交变动",
    ]
      .filter(Boolean)
      .join("\n\n");
    content =
      (kind === "effort"
        ? "## 完成内容与耗时\n\n本次工时：待核对\n剩余工时：待核对"
        : "## 根因与修复\n\n解决方案：待核对\n验证结果：待核对") +
      "\n\n## 本地变更依据\n\n" +
      summary;
    path =
      kind === "effort"
        ? formPath("effort", "createForObject", id)
        : formPath("bug", "resolve", id);
  } else if (kind === "task") {
    const cfg = repoConfig();
    const projectId = checkId(opts.project ?? cfg.default_project);
    const storyId = opts.story === undefined ? undefined : checkId(opts.story);
    const moduleId = checkOptionalModuleId(opts.module, cfg.default_module);
    const taskType = checkOptionalToken(opts.type, "--type", cfg.default_task_type ?? "devel");
    const pri = checkLevel(opts.pri, "--pri", 3);
    const estimate = checkNonNegativeNumber(opts.estimate, "--estimate", 0);
    const deadline = parseDateFlag(opts.deadline, "--deadline") ?? "";
    const assignedTo = checkOptionalToken(opts.assignedTo, "--assigned-to", "");
    path = formPath("task", "create", projectId, storyId, "task", {
      projectId,
      storyId,
      moduleId: moduleId > 0 ? moduleId : undefined,
    });
    frontmatter = formatFrontmatter([
      "kind: task",
      `project: ${projectId}`,
      `module: ${moduleId}`,
      `story: ${yamlScalar(storyId ?? null)}`,
      `title: ${yamlScalar(title)}`,
      `type: ${yamlScalar(taskType)}`,
      `pri: ${pri}`,
      `estimate: ${estimate}`,
      `assigned_to: ${yamlScalar(assignedTo)}`,
      'est_started: ""',
      `deadline: ${yamlScalar(deadline)}`,
      "mailto: []",
      "# 正文填写任务说明、实施步骤和完成标准。",
    ]);
  } else if (kind === "subtasks") {
    const cfg = repoConfig();
    const projectId = checkId(opts.project ?? cfg.default_project);
    const parentId = opts.parent === undefined ? undefined : checkId(opts.parent);
    const storyId = opts.story === undefined ? undefined : checkId(opts.story);
    const moduleId =
      parentId !== undefined && opts.module === undefined
        ? undefined
        : checkOptionalModuleId(opts.module, cfg.default_module);
    const taskType = checkOptionalToken(opts.type, "--type", cfg.default_task_type ?? "devel");
    path = formPath("task", "batchCreate", projectId, storyId, "task", {
      projectId,
      storyId,
      moduleId: moduleId || undefined,
      parentId,
    });
    frontmatter = formatFrontmatter([
      "kind: subtasks",
      `project: ${projectId}`,
      `parent: ${yamlScalar(parentId ?? null)}`,
      `story: ${yamlScalar(storyId ?? null)}`,
      `module: ${yamlScalar(moduleId)}`,
      "items:",
      '  - title: ""',
      `    type: ${yamlScalar(taskType)}`,
      "    pri: 3",
      "    estimate: 0",
      '    assigned_to: ""',
      '    est_started: ""',
      '    deadline: ""',
      '    desc: ""',
    ]);
    content = "在上方 `items` 中填写子任务，标题必填。拆分多条时复制整个列表项。";
  } else if (kind === "bug") {
    const cfg = repoConfig();
    const productId = checkId(opts.product ?? cfg.default_product);
    const projectId =
      opts.project !== undefined ? checkId(opts.project) : (cfg.default_project ?? null);
    const moduleId = checkOptionalModuleId(opts.module, cfg.default_module);
    const storyId = opts.story === undefined ? null : checkId(opts.story);
    const taskId = opts.task === undefined ? null : checkId(opts.task);
    const openedBuild = checkOptionalToken(opts.build, "--build", cfg.default_build ?? "trunk");
    const severity = checkLevel(opts.severity, "--severity", 3);
    const pri = checkLevel(opts.pri, "--pri", 3);
    const bugType = checkOptionalToken(opts.type, "--type", "codeerror");
    const assignedTo = checkOptionalToken(opts.assignedTo, "--assigned-to", "");
    path = formPath("bug", "create", productId, undefined, "task", {
      productId,
      projectId: projectId ?? undefined,
      storyId: storyId ?? undefined,
      moduleId: moduleId > 0 ? moduleId : undefined,
    });
    frontmatter = formatFrontmatter([
      "kind: bug",
      `product: ${productId}`,
      `project: ${yamlScalar(projectId)}`,
      `module: ${moduleId}`,
      "opened_build:",
      `  - ${yamlScalar(openedBuild)}`,
      `title: ${yamlScalar(title)}`,
      `severity: ${severity}`,
      `pri: ${pri}`,
      `type: ${yamlScalar(bugType)}`,
      `assigned_to: ${yamlScalar(assignedTo)}`,
      `story: ${yamlScalar(storyId)}`,
      `task: ${yamlScalar(taskId)}`,
      'deadline: ""',
      "mailto: []",
      "# 正文填写环境与版本、重现步骤、预期结果和实际结果。",
    ]);
  } else {
    if (opts.review && !id) throw new CliError("INVALID_ARGUMENT", "评审需要需求号");
    if (id) {
      path = formPath("story", opts.review ? "review" : "change", id);
      frontmatter = formatFrontmatter([
        opts.review ? "kind: story_review" : "kind: story_change",
        `id: ${id}`,
        ...(title ? [`title: ${yamlScalar(title)}`] : []),
        ...(opts.review
          ? [
              'result: ""',
              'assigned_to: ""',
              "# 填写评审结果 pass、revert、clarify 或 reject，正文填写评审意见。",
            ]
          : ["# 变更描述写在正文中，验收标准写在二级标题“验收标准”下。"]),
      ]);
    } else {
      const cfg = repoConfig();
      const productId = checkId(opts.product ?? cfg.default_product);
      const moduleId = checkOptionalModuleId(opts.module, cfg.default_module);
      const pri = checkLevel(opts.pri, "--pri", 3);
      const estimate = checkNonNegativeNumber(opts.estimate, "--estimate", 0);
      path = formPath("story", "create", productId, undefined, "task", {
        productId,
        moduleId: moduleId > 0 ? moduleId : undefined,
      });
      frontmatter = formatFrontmatter([
        "kind: story",
        `product: ${productId}`,
        `module: ${moduleId}`,
        'plan: ""',
        'source: "po"',
        `title: ${yamlScalar(title)}`,
        `pri: ${pri}`,
        `estimate: ${estimate}`,
        "mailto: []",
        "# 正文填写需求背景和功能描述，验收标准写在二级标题“验收标准”下。",
      ]);
    }
  }
  if (opts.storyCheck) {
    const check = opts.storyCheck;
    const note = !check.story_id
      ? "未关联需求"
      : check.story_version_drift === null
        ? `需求 #${check.story_id} 缺少版本信息，无法核对`
        : check.story_version_drift
          ? `需求 #${check.story_id} 已从关联版本 v${check.story_version} 变更为 v${check.latest_version}，请核对需求内容`
          : `需求 #${check.story_id} 版本一致（v${check.latest_version}）`;
    content += `\n\n## 关联需求\n\n${note}`;
  }
  const url = buildSiteUrl(baseUrl, path);
  const heading = title ? `# ${title}\n\n` : "";
  const markdown = sanitize(`${frontmatter}${heading}${content}\n\n[在禅道网页中核对](${url})\n`);
  let output_path: string | null = null;
  if (opts.out) {
    output_path = assertSafeOutputPath(opts.out);
    await mkdir(dirname(output_path), { recursive: true, mode: 0o700 });
    if (existsSync(output_path)) throw new CliError("INVALID_ARGUMENT", "草稿目标已存在");
    await writeFile(output_path, markdown, { flag: "wx", mode: 0o600 });
  }
  if (opts.open) {
    if (!process.stdin.isTTY || !process.stderr.isTTY) {
      throw new CliError("POLICY_DENIED", "仅允许在交互终端中由人工打开网页");
    }
    try {
      if (process.platform === "win32") {
        execFileSync(
          join(process.env.SystemRoot ?? "C:\\Windows", "System32", "rundll32.exe"),
          ["url.dll,FileProtocolHandler", url],
          {
            windowsHide: true,
            stdio: "ignore",
            timeout: 8000,
          },
        );
      } else {
        execFileSync(process.platform === "darwin" ? "open" : "xdg-open", [url], {
          stdio: "ignore",
          timeout: 8000,
        });
      }
    } catch {
      throw new CliError("INTERNAL_ERROR", "无法调用系统默认浏览器打开网页，请手动复制链接访问");
    }
  }
  return {
    markdown,
    web_url: url,
    output_path,
    ...(evidence && { evidence }),
    ...(opts.storyCheck && { story_check: opts.storyCheck }),
  };
}
