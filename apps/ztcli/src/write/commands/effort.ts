import { CliError } from "@ztcli/domain";
import { checkId } from "@ztcli/protocol-read";
import type { Command } from "commander";
import {
  bindWriteCommand,
  inferTaskOrBugIdFromBranch,
  parseDateFlag,
  parseNumberFlag,
  resolveFreeText,
} from "../parse.js";
import type { WriteRunner } from "../types.js";

export function registerEffortCommands(program: Command, runWrite: WriteRunner): void {
  const effortGroup = program.command("effort").description("登记日志工时").helpCommand(false);
  const addCmd = effortGroup
    .command("add")
    .description("为任务或缺陷新增工时日志（省略 --task/--bug 时尝试从当前 Git 分支推断）")
    .option("--task <id>", "关联任务单号（与 --bug 互斥）")
    .option("--bug <id>", "关联缺陷单号（与 --task 互斥）")
    .option("--hours <hours>", "本次消耗工时（必填，大于 0）")
    .option("--left <hours>", "剩余工时（--task 必填，--bug 可选，非负数）")
    .option("--date <YYYY-MM-DD>", "日志日期，默认今天本地日期")
    .option("--work <text>", "工作内容说明（与 --file / --stdin 互斥）")
    .option("--file <path>", "从 UTF-8 文件读取工作内容")
    .option("--stdin", "从标准输入管道读取 UTF-8 工作内容");

  bindWriteCommand(
    addCmd,
    "effort add",
    async ({ meta, opts }) => {
      const hasTask = opts.task !== undefined;
      const hasBug = opts.bug !== undefined;
      if (hasTask && hasBug) {
        throw new CliError("INVALID_ARGUMENT", "effort add 不能同时指定 --task 与 --bug");
      }

      let entityType: "task" | "bug";
      let entityId: number;
      if (hasTask) {
        entityType = "task";
        entityId = checkId(opts.task);
      } else if (hasBug) {
        entityType = "bug";
        entityId = checkId(opts.bug);
      } else {
        const inferred = inferTaskOrBugIdFromBranch(meta);
        entityType = inferred.entityType;
        entityId = inferred.entityId;
      }

      const hours = parseNumberFlag(opts.hours, "--hours", { min: 0, exclusive: true });
      const left =
        entityType === "task"
          ? parseNumberFlag(opts.left, "--left", { min: 0 })
          : opts.left === undefined
            ? undefined
            : parseNumberFlag(opts.left, "--left", { min: 0 });
      const date = parseDateFlag(opts.date, "--date", true) as string;
      const text = await resolveFreeText(
        { file: opts.file, stdin: opts.stdin, inline: opts.work },
        "--work",
        true,
      );

      return {
        action: "effort.add",
        entity_type: entityType,
        entity_id: entityId,
        hours,
        left,
        date,
        work: text ?? "",
      };
    },
    runWrite,
  );
}
