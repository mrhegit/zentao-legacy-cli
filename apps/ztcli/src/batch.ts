import { type CliMode, failure, type Meta } from "@ztcli/cli-shared";
import { CliError, checkId } from "@ztcli/domain";

export function parseBatchIds(
  args: string[],
  parseItem: (raw: string) => number = checkId,
): number[] {
  if (args.length > 100) throw new CliError("INVALID_ARGUMENT", "每次最多指定 100 个单据编号");
  const ids = args.map(parseItem);
  if (new Set(ids).size !== ids.length) {
    throw new CliError("INVALID_ARGUMENT", "同一命令不能重复指定编号");
  }
  return ids;
}

export async function runBatch(
  meta: Meta<CliMode>,
  ids: number[],
  execute: (id: number) => Promise<{
    data: unknown;
    text: string | undefined;
    warnings: string[];
    pagination?: Meta["pagination"];
    next_command?: string | null;
  }>,
) {
  const items = [];
  const errors = [];
  const lines = [];
  let error = null;
  // 旧版禅道对同一会话加锁，按输入顺序逐单执行并保留部分成功结果。
  for (const id of ids) {
    try {
      const { text, ...result } = await execute(id);
      items.push({ id, ...result });
      if (text !== undefined)
        lines.push([`#${id}`, text, result.next_command].filter(Boolean).join("\n"));
    } catch (cause) {
      const { exit, envelope } = failure(meta, cause);
      errors.push({ id, ...envelope.error });
      lines.push(
        `#${id} ${envelope.error.code} ${envelope.error.message}\n${envelope.error.remediation}`,
      );
      const stop = exit === 3 || envelope.error.code === "INVALID_ARGUMENT";
      if (!error || exit === 8 || (stop && process.exitCode !== 8)) {
        error = { ...envelope.error, retryable: false };
        process.exitCode = exit;
      }
      if (stop) break;
    }
  }
  const summary = { requested: ids.length, succeeded: items.length, failed: errors.length };
  const skipped = ids.slice(items.length + errors.length);
  lines.push(
    `共 ${ids.length} 项，成功 ${items.length} 项，失败 ${errors.length} 项${skipped.length ? `，未执行编号 ${skipped.join("、")}` : ""}`,
  );
  return {
    data: { items, errors, summary, ...(skipped.length && { skipped_ids: skipped }) },
    text: lines.join("\n\n"),
    error,
  };
}
