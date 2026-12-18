import { randomUUID } from "node:crypto";
import type { Detail, EntityKind } from "@ztcli/domain";
import {
  type FormFieldOptions,
  type FormProbe,
  type ImageEntry,
  imageTable,
} from "@ztcli/protocol-read";
import { sanitize } from "@ztcli/security";

// 仅在包含真实 HTML 标签时走富文本转换，避免误伤含 < / > 的代码差异文本。
export const HTML_TAG_PATTERN =
  /<\/?(?:a|b|blockquote|br|code|dd|del|div|dl|dt|em|font|h[1-6]|hr|i|iframe|img|ins|li|ol|p|pre|s|script|span|strong|style|sub|sup|table|tbody|td|th|thead|tr|u|ul)(?:\s+[a-zA-Z_:][^<>]*)?\/?>/i;

export async function renderDiffText(
  rawDiff: string,
  bodyPlain: (source: string, text: string) => Promise<string>,
): Promise<string> {
  if (!HTML_TAG_PATTERN.test(rawDiff)) return sanitize(rawDiff);
  const token = randomUUID().replaceAll("-", "").toUpperCase();
  const delOpen = `ZTDELOPEN${token}`;
  const delClose = `ZTDELCLOSE${token}`;
  const insOpen = `ZTINSOPEN${token}`;
  const insClose = `ZTINSCLOSE${token}`;
  const marked = rawDiff
    .replace(/<\/del>(?=<ins\b)/gi, "</del> ")
    .replace(/<\/ins>(?=<del\b)/gi, "</ins> ")
    .replace(
      /<del\b[^>]*>([\s\S]*?)<\/del>/gi,
      (_m, inner: string) => `${delOpen}${inner}${delClose}`,
    )
    .replace(
      /<ins\b[^>]*>([\s\S]*?)<\/ins>/gi,
      (_m, inner: string) => `${insOpen}${inner}${insClose}`,
    );
  const rendered = await bodyPlain("history.diff", marked);
  return rendered
    .replace(new RegExp(`${delOpen}([\\s\\S]*?)${delClose}`, "g"), (_m, inner: string) => {
      const trimmed = inner.trim();
      return trimmed ? `[-${trimmed}]` : "";
    })
    .replace(new RegExp(`${insOpen}([\\s\\S]*?)${insClose}`, "g"), (_m, inner: string) => {
      const trimmed = inner.trim();
      return trimmed ? `[+${trimmed}]` : "";
    });
}

export function renderTable(rows: readonly object[], columns: string[]): string {
  const lines = rows.map((row) =>
    columns
      .map((field) => {
        const value = Reflect.get(row, field);
        return sanitize(typeof value === "object" ? JSON.stringify(value) : String(value))
          .replaceAll("|", "\\|")
          .replaceAll("\n", " ");
      })
      .join(" | "),
  );
  return [columns.join(" | "), columns.map(() => "---").join(" | "), ...lines].join("\n");
}

export function buildImageSections(images: ImageEntry[]): string[] {
  return images.length ? ["## 图片清单", imageTable(images)] : [];
}

export function renderProbeOptionsText(
  module: string,
  method: string,
  effectiveId: number | undefined,
  options: FormFieldOptions[],
): string {
  const lines = options.length
    ? options.map((field) => {
        const flags = [field.required ? "必填" : "可选", field.multiple ? "多选" : "单选"].join(
          "，",
        );
        const optsText = field.options.length
          ? field.options.map((o) => `${sanitize(o.value)}(${o.label})`).join(", ")
          : "无选项";
        return `- ${sanitize(field.name)} [${field.label}，${flags}]：${optsText}`;
      })
    : ["无可枚举下拉或选择字段"];
  return `表单 ${module}/${method}${effectiveId ? ` #${effectiveId}` : ""} 可选字段：\n${lines.join("\n")}`;
}

export function renderProbeFormText(
  module: string,
  method: string,
  effectiveId: number | undefined,
  form: FormProbe,
): string {
  const fieldSummary = form.fields.length
    ? form.fields.map((f) => `${f.name}${f.required ? "*" : ""}`).join(", ")
    : "无";
  const unknownSummary = form.unknown_required.length
    ? `；自定义必填字段：${form.unknown_required.join(", ")}`
    : "";
  return `表单 ${module}/${method}${effectiveId ? ` #${effectiveId}` : ""} 字段：${fieldSummary}${unknownSummary}`;
}

export function renderCaseDetailText(
  id: number,
  data: { title: string; status: string; precondition: string; steps: readonly object[] },
  images: ImageEntry[],
): string {
  return [
    `# 用例 #${id} ${sanitize(data.title)}（${sanitize(data.status)}）`,
    data.precondition,
    "## 测试步骤",
    renderTable(data.steps, ["id", "description", "expect"]),
    ...buildImageSections(images),
  ].join("\n\n");
}

export function renderBuildDetailText(
  id: number,
  data: {
    name: string;
    date: string | null;
    description: string;
    stories: readonly object[];
    bugs: readonly object[];
  },
  images: ImageEntry[],
): string {
  return [
    `# 版本 #${id} ${sanitize(data.name)} ${data.date ?? ""}`,
    data.description,
    "## 关联需求",
    renderTable(data.stories, ["id", "title", "status"]),
    "## 关联缺陷",
    renderTable(data.bugs, ["id", "title", "status"]),
    ...buildImageSections(images),
  ].join("\n\n");
}

export function renderEntityHeaderLines(
  row: Detail,
  entity: EntityKind,
  isPrimary: boolean,
  format: string,
): string[] {
  const assigneeLabel = sanitize(row.assigned_to?.realname || row.assigned_to?.account || "未指派");
  const headerMeta =
    `状态 ${sanitize(row.status)}　指派 ${assigneeLabel}` +
    (entity === "task" ? `　剩余工时 ${row.left}h` : "");
  if (isPrimary && format === "table") {
    return [
      `编号 | 状态 | 标题\n--- | --- | ---\n${row.id} | ${sanitize(row.status)} | ${row.title
        .replaceAll("|", "\\|")
        .replaceAll("\n", " ")}`,
      headerMeta,
    ];
  }
  return [`# ${entity} #${row.id} ${row.title}`, headerMeta];
}

export function renderRelatedSections(related: {
  tasks: readonly object[];
  stories: readonly object[];
  bugs: readonly object[];
  cases: readonly object[];
}): string[] {
  const sections: string[] = [];
  const labels = { tasks: "任务", stories: "需求", bugs: "缺陷", cases: "测试用例" };
  for (const key of Object.keys(labels) as (keyof typeof labels)[]) {
    if (related[key].length) {
      sections.push(
        `## 关联${labels[key]}\n\n${renderTable(related[key], ["id", "title", "status"])}`,
      );
    }
  }
  return sections;
}

export function buildDetailWarningPrefix(
  kind: EntityKind,
  item: Detail,
  story: Detail | null,
  drift: boolean | null,
  warnings: readonly string[],
): string {
  const warningBlocks: string[] = [];
  if (drift && story) {
    const entityLabel = kind === "bug" ? "缺陷" : "任务";
    warningBlocks.push(
      `> [!WARNING] 关联需求版本不一致（STORY_VERSION_DRIFT）\n> ${entityLabel} #${item.id} 绑定需求 #${story.id} 的 **v${item.story_version}**，服务端当前最新为 **v${story.version}**。\n> 建议先运行 \`ztcli story history ${story.id} --limit 10\` 核对变更差异后再编码。`,
    );
  }
  for (const warning of warnings) {
    if (!warning.startsWith("STORY_VERSION_DRIFT")) {
      warningBlocks.push(`> [!WARNING] ${warning}`);
    }
  }
  return warningBlocks.length ? `${warningBlocks.join("\n\n")}\n\n` : "";
}

export function normalizeRawKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeRawKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, v]) => [
        key
          .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
          .replace(/[^a-zA-Z0-9_]/g, "_")
          .toLowerCase(),
        normalizeRawKeys(v),
      ]),
    );
  }
  return typeof value === "string" ? sanitize(value) : value;
}
