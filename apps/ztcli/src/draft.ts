import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { git, repoConfig } from "@ztcli/cli-shared";
import { CliError, checkId } from "@ztcli/domain";
import { formPath } from "@ztcli/protocol-read";
import { assertSafeOutputPath, buildSiteUrl, sanitize } from "@ztcli/security";
import { parseDateFlag } from "./write/parse.js";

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
