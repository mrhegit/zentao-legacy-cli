import { CliError, type EntityKind } from "@ztcli/domain";
import type { Command } from "commander";
import {
  bindWriteCommand,
  collectRepeatable,
  parseAccountListFlag,
  resolveEntityId,
  resolveFreeText,
} from "../parse.js";
import type { WriteRunner } from "../types.js";

function parseEntityKind(posEntity: string | undefined, flagEntity: unknown): EntityKind {
  const flagStr = flagEntity === undefined ? undefined : String(flagEntity).trim();
  if (posEntity !== undefined && flagStr !== undefined && posEntity !== flagStr) {
    throw new CliError("INVALID_ARGUMENT", "位置实体类型与 --entity 参数冲突");
  }
  const entity = posEntity ?? flagStr;
  if (entity !== "task" && entity !== "bug" && entity !== "story") {
    throw new CliError("INVALID_ARGUMENT", "comment 仅支持 task、bug 或 story 实体类型");
  }
  return entity;
}

export function registerCommentCommand(program: Command, runWrite: WriteRunner): void {
  const cmd = program
    .command("comment [entity] [id]")
    .description("为任务、缺陷或需求发表评论（评论不支持附件，任务或缺陷请使用 file upload）")
    .option("--entity <kind>", "目标实体类型：task、bug 或 story（位置参数别名）")
    .option("--id <id>", "目标单号（位置参数别名）")
    .option("--text <text>", "行内评论正文（与 --file / --stdin 互斥）")
    .option("--file <path>", "从 UTF-8 文件读取评论正文")
    .option("--stdin", "从标准输入管道读取 UTF-8 评论正文")
    .option("--mailto <accounts>", "抄送站内成员账号（逗号分隔或重复传参）", collectRepeatable);

  bindWriteCommand(
    cmd,
    "comment",
    async ({ meta, args, opts }) => {
      const entity = parseEntityKind(args[0], opts.entity);
      const entityId = resolveEntityId(entity, args[1], opts.id, meta);
      const text = await resolveFreeText(
        { file: opts.file, stdin: opts.stdin, inline: opts.text },
        "--text",
        true,
      );
      const mailto = parseAccountListFlag(opts.mailto);

      return {
        action: "comment",
        entity_type: entity,
        entity_id: entityId,
        comment: text ?? "",
        ...(mailto ? { mailto } : {}),
      };
    },
    runWrite,
  );
}
