import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, parse, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { git, repoConfig, version } from "@ztcli/cli-shared";
import { CliError } from "@ztcli/domain";
import { checkId, ensureGitIgnoredIfInsideRepo, formPath } from "@ztcli/protocol-read";
import { configDir, sanitize, untrusted } from "@ztcli/security";

// 优先定位独立 npm 包内技能目录，未找到时回退至工作区根目录唯一真源。
export function resolveSkillDir(baseUrl: string | URL = import.meta.url): string {
  const packaged = resolve(fileURLToPath(new URL("../skills/zentao-legacy-cli/", baseUrl)));
  if (existsSync(join(packaged, "skill.manifest.json"))) return packaged;
  return resolve(fileURLToPath(new URL("../../../skills/zentao-legacy-cli/", baseUrl)));
}
const skillFiles = [
  "SKILL.md",
  "skill.manifest.json",
  ...["read-workflow", "write-guardrails", "effort-git", "troubleshooting"].map(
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
  // 按 SemVer 2.0.0 规范：正式版优先级高于同主次补丁号的预发布版；构建元数据不参与比较。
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

export async function skillManifest() {
  const skillDir = resolveSkillDir();
  const manifest = JSON.parse(
    await readFile(join(skillDir, "skill.manifest.json"), "utf8"),
  ) as Record<string, unknown>;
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
  )
    throw new CliError("STATE_CONFLICT", "Skill 版本与当前 CLI 不兼容");
  return manifest as {
    name: string;
    skill_version: string;
    min_cli_version: string;
    max_cli_major: number;
    target_zentao: string;
  };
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

// 只读扫描常见宿主目录已安装的 zentao-legacy-cli 清单，便于 doctor 发现 CLI 与 Skill 版本漂移。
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
    if (!stat?.isFile() || stat.isSymbolicLink()) continue;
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

function isInsideRoot(target: string, root: string): boolean {
  const normalizedTarget =
    process.platform === "win32" ? resolve(target).toLowerCase() : resolve(target);
  const normalizedRoot = process.platform === "win32" ? resolve(root).toLowerCase() : resolve(root);
  return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(normalizedRoot + sep);
}

// 仅能输出到普通路径，不跟随中间目录的链接，也不允许覆盖受保护配置。
async function localDir(path: string) {
  const target = resolve(path);
  if (isInsideRoot(target, configDir)) throw new CliError("POLICY_DENIED", "禁止写入认证目录");
  let dir = parse(target).root;
  for (const part of target.slice(dir.length).split(sep)) {
    dir = join(dir, part);
    try {
      const stat = await lstat(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new CliError("POLICY_DENIED", "目标路径必须是普通目录");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await mkdir(dir, { mode: 0o700 });
    }
  }
}
export async function exportSkill(opts: { target?: string; to?: string; force?: boolean }) {
  const { target, to, force } = opts;
  if (!!target === !!to || (target && !["codex", "claude", "cursor", "agents"].includes(target)))
    throw new CliError("INVALID_ARGUMENT", "请指定一种 Skill 导出目标");
  const skillDir = resolveSkillDir();
  const manifest = await skillManifest();
  const dest = to ? resolve(to) : join(homedir(), `.${target}`, "skills", manifest.name);
  if (isSamePath(dest, skillDir) || isSamePath(dest, parse(dest).root))
    throw new CliError("POLICY_DENIED");
  if (dest.split(sep).some((s) => s.toLowerCase() === ".zt-cache"))
    throw new CliError("POLICY_DENIED", "技能不应安装到临时缓存目录");
  await localDir(dest);
  if (!force && (await readdir(dest)).length)
    throw new CliError("SKILL_TARGET_EXISTS", "目标非空，必须明确指定 --force 才能替换同名文件");
  await localDir(join(dest, "references"));
  for (const name of skillFiles) {
    const path = join(dest, name);
    if (force) {
      const stat = await lstat(path).catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (!stat) continue;
      if (!stat.isFile() || stat.nlink !== 1)
        throw new CliError("POLICY_DENIED", "目标文件不是独占普通文件");
    }
  }
  const checksums: Record<string, string> = {};
  for (const name of skillFiles) {
    const data = await readFile(join(skillDir, name));
    await writeFile(join(dest, name), data, { flag: force ? "w" : "wx", mode: 0o600 });
    checksums[name] = createHash("sha256").update(data).digest("hex");
  }
  return { directory: dest, files: skillFiles, checksums, skill_version: manifest.skill_version };
}

export type DraftOptions = {
  id?: string;
  project?: string;
  product?: string;
  story?: string;
  review?: boolean;
  open?: boolean;
  out?: string;
  title?: string;
  base?: string;
  since?: string;
};
export function checkSince(raw: string): string {
  const value = raw.trim();
  if (!value || value.length > 64 || value.startsWith("-"))
    throw new CliError("INVALID_ARGUMENT", "参数 --since 格式无效");
  const isoMatch =
    /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(
      value,
    );
  if (isoMatch) {
    const [, y, m, d, hh, mm, ss] = isoMatch;
    const year = Number(y);
    const month = Number(m);
    const day = Number(d);
    const dt = new Date(Date.UTC(year, month - 1, day));
    if (
      dt.getUTCFullYear() !== year ||
      dt.getUTCMonth() !== month - 1 ||
      dt.getUTCDate() !== day ||
      (hh !== undefined && (Number(hh) > 23 || Number(mm) > 59 || Number(ss ?? 0) > 59))
    ) {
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

export async function draft(origin: string, kind: string, opts: DraftOptions) {
  let path: string;
  let content: string;
  const id = opts.id === undefined ? undefined : checkId(opts.id);
  const title =
    opts.title ??
    (kind === "effort" && id
      ? `任务 #${id} 工时草稿`
      : kind === "resolve" && id
        ? `Bug #${id} 解决说明草稿`
        : "待填写");
  if (/[\r\n]/.test(title)) throw new CliError("INVALID_ARGUMENT", "标题仅允许单行");
  if (kind === "effort" || kind === "resolve") {
    if (!id) throw new CliError("INVALID_ARGUMENT", "需要任务号或 Bug 号");
    const since = opts.since === undefined ? undefined : checkSince(opts.since);
    const base = opts.base ?? "HEAD";
    if (!/^[a-zA-Z0-9_./~^+-]{1,160}$/.test(base) || base.startsWith("-"))
      throw new CliError("INVALID_ARGUMENT", "Git 基线无效");
    const rev = git(["rev-parse", "--verify", "--end-of-options", `${base}^{commit}`]);
    let committedEvidence: string;
    if (opts.base) {
      const log = git([
        "log",
        "--no-show-signature",
        "--no-decorate",
        "--no-merges",
        "-n",
        "30",
        "--format=%h %s",
        ...(since ? [`--since=${since}`] : []),
        `${rev}..HEAD`,
        "--",
      ]);
      const diffStat = git([
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--stat",
        `${rev}..HEAD`,
        "--",
      ]);
      committedEvidence = [log, diffStat].filter(Boolean).join("\n\n");
    } else {
      // 未传 --base 时通过 git log --stat 提取已提交文件统计，避免已提交工作区 diff 为空。
      committedEvidence = git([
        "log",
        "--no-show-signature",
        "--no-decorate",
        "--no-merges",
        "--stat",
        "-n",
        "30",
        "--format=%h %s",
        ...(since ? [`--since=${since}`] : []),
        "HEAD",
        "--",
      ]);
    }
    const dirtyStat = git(["diff", "--no-ext-diff", "--no-textconv", "--stat", "HEAD", "--"]);
    const evidence = [
      "### 已提交记录与改动统计",
      committedEvidence || "无匹配提交记录",
      "### 工作区未提交变动",
      dirtyStat || "无未提交变动",
    ].join("\n\n");
    content =
      (kind === "effort"
        ? "## 完成内容与耗时\n\n本次工时：待核对\n剩余工时：待核对"
        : "## 根因与修复\n\n解决方案：待核对\n验证结果：待核对") +
      "\n\n## 本地变更依据\n\n" +
      untrusted(evidence, "git", id, "local-git");
    path =
      kind === "effort"
        ? formPath("effort", "createForObject", id)
        : formPath("bug", "resolve", id);
  } else if (kind === "task") {
    path = formPath(
      kind,
      "create",
      checkId(opts.project ?? repoConfig().default_project),
      opts.story === undefined ? undefined : checkId(opts.story),
    );
    content = "## 任务说明\n\n## 实施步骤\n\n## 完成标准\n\n## 预计工时";
  } else if (kind === "bug") {
    path = formPath(kind, "create", checkId(opts.product ?? repoConfig().default_product));
    content = "## 环境与版本\n\n## 重现步骤\n\n## 预期结果\n\n## 实际结果";
  } else {
    if (opts.review && !id) throw new CliError("INVALID_ARGUMENT", "评审需要需求号");
    path = id
      ? formPath("story", opts.review ? "review" : "change", id)
      : formPath("story", "create", checkId(opts.product ?? repoConfig().default_product));
    content = opts.review
      ? "## 评审结论\n\n## 意见与风险"
      : "## 需求背景\n\n## 功能描述\n\n## 验收标准";
  }
  const url = origin + path;
  const markdown = sanitize(`# ${title}\n\n${content}\n\n[在禅道网页中核对](${url})\n`);
  let output_path = null;
  if (opts.out) {
    output_path = resolve(opts.out);
    if (!output_path.toLowerCase().endsWith(".md"))
      throw new CliError("INVALID_ARGUMENT", "草稿必须保存为 .md 文件");
    const tempReal = await realpath(tmpdir()).catch(() => resolve(tmpdir()));
    if (
      !isInsideRoot(output_path, process.cwd()) &&
      !isInsideRoot(output_path, tmpdir()) &&
      !isInsideRoot(output_path, tempReal)
    )
      throw new CliError("POLICY_DENIED", "草稿输出路径仅允许位于当前工作区或系统临时目录内");
    await ensureGitIgnoredIfInsideRepo(output_path);
    await localDir(dirname(output_path));
    if (existsSync(output_path)) throw new CliError("INVALID_ARGUMENT", "草稿目标已存在");
    await writeFile(output_path, markdown, { flag: "wx", mode: 0o600 });
  }
  if (opts.open) {
    if (!process.stdin.isTTY || !process.stderr.isTTY)
      throw new CliError("POLICY_DENIED", "仅允许在交互终端中由人工打开网页");
    // 网页地址完全由可信域名和枚举组成。不经过 shell，也不触发表单提交。
    try {
      if (process.platform === "win32")
        execFileSync(
          join(process.env.SystemRoot ?? "C:\\Windows", "System32", "rundll32.exe"),
          ["url.dll,FileProtocolHandler", url],
          {
            windowsHide: true,
            stdio: "ignore",
            timeout: 8000,
          },
        );
      else
        execFileSync(process.platform === "darwin" ? "open" : "xdg-open", [url], {
          stdio: "ignore",
          timeout: 8000,
        });
    } catch {
      throw new CliError("INTERNAL_ERROR", "无法调用系统默认浏览器打开网页，请手动复制链接访问");
    }
  }
  return { markdown, web_url: url, output_path };
}
