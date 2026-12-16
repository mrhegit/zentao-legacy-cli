import type { WriteResult } from "@ztcli/protocol-write";

function formatDiffValue(value: unknown): string {
  if (value === null || value === undefined || value === "") return "(空)";
  if (Array.isArray(value)) return value.length > 0 ? value.join(", ") : "(空)";
  return String(value);
}

export function renderWriteText(result: WriteResult): string {
  const targetLabel =
    result.entity_id !== null
      ? `${result.entity_type} #${result.entity_id}`
      : `${result.entity_type} (新建)`;

  const header = result.dry_run
    ? `[预检模式] ${result.action} ${targetLabel}`
    : `[写入已提交] ${result.action} ${targetLabel}`;

  const lines: string[] = [header, `目标标题: ${result.title}`];

  if (result.created_ids && result.created_ids.length > 0) {
    lines.push(`新建条目编号列表: ${result.created_ids.map((id) => `#${id}`).join(", ")}`);
  } else if (result.created_id !== undefined) {
    lines.push(`新建条目编号: #${result.created_id}`);
  }

  if (result.uploaded_url) {
    lines.push(`附件访问路径: ${result.uploaded_url}`);
  }

  if (result.http_status !== null) {
    lines.push(`提交端点: ${result.endpoint} (HTTP ${result.http_status})`);
  } else {
    lines.push(`拟提交端点: ${result.endpoint}`);
  }

  if (result.inferred_fields && Object.keys(result.inferred_fields).length > 0) {
    lines.push("自动继承或推断字段:");
    for (const [field, reason] of Object.entries(result.inferred_fields)) {
      lines.push(`- ${field}: ${reason}`);
    }
  }

  if (result.field_diffs && result.field_diffs.length > 0) {
    lines.push("字段变更对比:");
    for (const diff of result.field_diffs) {
      const note = diff.risk_note ? `（${diff.risk_note}）` : "";
      lines.push(
        `- ${diff.field}: ${formatDiffValue(diff.before)} -> ${formatDiffValue(diff.after)}${note}`,
      );
    }
  }

  if (result.batch_summary && result.batch_summary.length > 0) {
    const totalEstimate = result.batch_summary.reduce((sum, item) => sum + item.estimate, 0);
    lines.push(
      `批量任务清单（共 ${result.batch_summary.length} 条，预计工时合计 ${totalEstimate}h）:`,
    );
    for (const item of result.batch_summary) {
      const assignee = item.assigned_to || "(未指派)";
      lines.push(
        `  ${item.index}. ${item.title} | 类型=${item.type} | 工时=${item.estimate}h | 指派=${assignee}`,
      );
    }
  }

  if (result.inline_images) {
    lines.push(result.dry_run ? "待上传正文图片" : "已上传正文图片");
    for (const image of result.inline_images) {
      lines.push(`- ${image.name} (${image.bytes} 字节, ${image.mime})`);
    }
  }

  if (result.attachments && result.attachments.length > 0) {
    const label = result.dry_run ? "待上传附件" : "已上传附件";
    lines.push(`${label}（共 ${result.attachments.length} 个）:`);
    for (const file of result.attachments) {
      lines.push(`- ${file.name} (${file.bytes} 字节, ${file.mime})`);
    }
  }

  if (result.warnings.length > 0) {
    lines.push("提示与告警:");
    for (const warning of result.warnings) {
      lines.push(`- ${warning}`);
    }
  }

  return lines.join("\n");
}
