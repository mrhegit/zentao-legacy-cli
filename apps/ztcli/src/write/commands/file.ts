import { CliError } from "@ztcli/domain";
import type { Command } from "commander";
import {
  bindWriteCommand,
  collectRepeatable,
  parseAttachOption,
  resolveEntityId,
  resolveFreeText,
} from "../parse.js";
import type { WriteRunner } from "../types.js";

function parseFileEntityKind(posEntity: string | undefined, flagEntity: unknown): "task" | "bug" {
  const flagStr = flagEntity === undefined ? undefined : String(flagEntity).trim();
  if (posEntity !== undefined && flagStr !== undefined && posEntity !== flagStr) {
    throw new CliError("INVALID_ARGUMENT", "位置实体类型与 --entity 参数冲突");
  }
  const entity = posEntity ?? flagStr;
  if (entity === "story") {
    throw new CliError(
      "CAPABILITY_UNSUPPORTED",
      "研发需求暂不支持独立上传附件，请使用 story create 或 story change 的 --attach 参数随单上传",
    );
  }
  if (entity !== "task" && entity !== "bug") {
    throw new CliError("INVALID_ARGUMENT", "file upload 仅支持 task 或 bug 实体类型");
  }
  return entity;
}

export function registerFileWriteCommands(fileGroup: Command, runWrite: WriteRunner): void {
  const uploadCmd = fileGroup
    .command("upload [entity] [id]")
    .description("向已有任务或缺陷上传本地附件")
    .option("--entity <kind>", "目标实体类型：task 或 bug（位置参数别名）")
    .option("--id <id>", "目标单号（位置参数别名，未传时尝试从当前 Git 分支推断）")
    .option(
      "--attach <path[:label]>",
      "待上传的本地文件路径（可重复，必填至少 1 个）",
      collectRepeatable,
    )
    .option("--text <text>", "行内说明（与 --file / --stdin 互斥）")
    .option("--file <path>", "从 UTF-8 文件读取说明")
    .option("--stdin", "从标准输入管道读取 UTF-8 说明");

  bindWriteCommand(
    uploadCmd,
    "file upload",
    async ({ meta, args, opts }) => {
      const entity = parseFileEntityKind(args[0], opts.entity);
      const files = parseAttachOption(opts.attach);
      if (!files || files.length === 0) {
        throw new CliError("EMPTY_INPUT", "file upload 必须至少通过 --attach 指定 1 个本地文件");
      }

      const entityId = resolveEntityId(entity, args[1], opts.id, meta);
      const text = await resolveFreeText(
        { file: opts.file, stdin: opts.stdin, inline: opts.text },
        "--text",
        false,
      );

      return {
        action: "file.upload",
        entity_type: entity,
        entity_id: entityId,
        files,
        ...(text !== undefined ? { comment: text } : {}),
      };
    },
    runWrite,
  );
}
