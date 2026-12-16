import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { CliError, type EntityKind } from "@ztcli/domain";
import { isValidBaseUrl, normalizeBaseUrl, OutputFormatEnum } from "@ztcli/security";
import { z } from "zod";

export function git(args: string[]): string {
  try {
    // 禁用仓库级 fsmonitor 与钩子路径，避免在只读查询中意外执行外部脚本。
    return execFileSync(
      "git",
      ["--no-pager", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=", ...args],
      {
        encoding: "utf8",
        windowsHide: true,
        timeout: 5000,
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
  } catch {
    throw new CliError("INVALID_ARGUMENT", "无法读取 Git 仓库、当前分支或指定基线");
  }
}

const DEFAULT_BRANCH_PATTERNS = [
  { regex: "(?:^|/)(?:feat|task|zt)[-_#]?(\\d+)", entity: "task" as const },
  { regex: "(?:^|/)(?:fix|bug|hotfix)[-_#]?(\\d+)", entity: "bug" as const },
  { regex: "(?:^|/)story[-_#]?(\\d+)", entity: "story" as const },
];

const repoConfigSchema = z.object({
  base_url: z
    .string()
    .trim()
    .refine(isValidBaseUrl, "仓库配置中的 base_url 格式无效")
    .transform(normalizeBaseUrl)
    .optional(),
  default_project: z.int().positive().optional(),
  default_product: z.int().positive().optional(),
  default_module: z.int().nonnegative().optional(),
  default_build: z.string().trim().min(1).max(128).optional(),
  default_task_type: z.string().trim().min(1).max(64).optional(),
  default_output: OutputFormatEnum.optional(),
  branch_patterns: z
    .array(
      z.object({
        regex: z.string().min(1).max(500),
        entity: z.enum(["task", "bug", "story"]),
      }),
    )
    .max(32)
    .default(DEFAULT_BRANCH_PATTERNS),
});

type RepoConfig = z.output<typeof repoConfigSchema>;

export function repoConfig(): RepoConfig {
  let root: string;
  try {
    root = git(["rev-parse", "--show-toplevel"]);
  } catch {
    // 显式指定参数的命令也可以在没有 Git 仓库的目录中运行。
    return repoConfigSchema.parse({});
  }
  const path = join(root, ".ztcli.json");
  if (!existsSync(path)) return repoConfigSchema.parse({});
  try {
    const file = lstatSync(path);
    if (!file.isFile() || file.size > 65536) throw new Error();
    return repoConfigSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    throw new CliError("CONFIG_INVALID", "仓库根目录 .ztcli.json 格式无效");
  }
}

export function inferId(entity: EntityKind) {
  const patterns = repoConfig().branch_patterns;
  const branch = git(["branch", "--show-current"]);
  for (const { regex, entity: kind } of patterns) {
    if (entity !== kind) continue;
    try {
      // 仓库提供的表达式只作为数据传入，限制匹配耗时，避免阻塞单号推断。
      const value: unknown = runInNewContext(
        "new RegExp(pattern).exec(branch)?.[1]",
        { pattern: regex, branch },
        { timeout: 100 },
      );
      if (typeof value === "string" && /^[1-9]\d{0,9}$/.test(value)) {
        return { id: Number(value), branch };
      }
    } catch {
      throw new CliError("CONFIG_INVALID", "仓库 .ztcli.json 中的分支正则无效或匹配超时");
    }
  }
  throw new CliError("INVALID_ARGUMENT", "无法从当前分支推断单号，请显式指定");
}
