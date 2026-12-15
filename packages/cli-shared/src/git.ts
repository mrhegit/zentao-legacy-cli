import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { CliError, type EntityKind } from "@ztcli/domain";
import { z } from "zod";

export function git(args: string[]): string {
  try {
    // 禁用仓库级 fsmonitor 与钩子路径，避免在受控只读查询中意外执行外部脚本。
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
const configSchema = z.strictObject({
  default_project: z.int().positive().optional(),
  default_product: z.int().positive().optional(),
  branch_patterns: z
    .array(
      z.strictObject({
        regex: z.string().min(1).max(500),
        entity: z.enum(["task", "bug", "story"]),
      }),
    )
    .max(32)
    .default([
      { regex: "(?:^|/)(?:feat|task|zt)[-_#]?(\\d+)", entity: "task" },
      { regex: "(?:^|/)(?:fix|bug|hotfix)[-_#]?(\\d+)", entity: "bug" },
      { regex: "(?:^|/)story[-_#]?(\\d+)", entity: "story" },
    ]),
});
export function repoConfig() {
  const path = join(git(["rev-parse", "--show-toplevel"]), ".ztcli.json");
  if (!existsSync(path)) return configSchema.parse({});
  try {
    const file = lstatSync(path);
    if (!file.isFile() || file.size > 65536) throw new Error();
    return configSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    throw new CliError("CONFIG_FORBIDDEN_KEY", "仓库配置仅允许默认项目、默认产品和分支规则");
  }
}
export function inferId(entity: EntityKind) {
  const patterns = repoConfig().branch_patterns;
  const branch = git(["branch", "--show-current"]);
  for (const { regex, entity: kind } of patterns) {
    if (entity !== kind) continue;
    try {
      // 仓库提供正则，独立限制匹配耗时，表达式和分支只作为数据传入。
      const value: unknown = runInNewContext(
        "new RegExp(pattern).exec(branch)?.[1]",
        { pattern: regex, branch },
        { timeout: 100 },
      );
      if (typeof value === "string" && /^[1-9]\d{0,9}$/.test(value))
        return { id: Number(value), branch };
    } catch {
      throw new CliError("CONFIG_FORBIDDEN_KEY", "分支规则无效或匹配超时");
    }
  }
  throw new CliError("INVALID_ARGUMENT", "无法从当前分支推断单号，请显式指定");
}
