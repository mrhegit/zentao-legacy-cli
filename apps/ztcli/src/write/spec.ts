import { CliError } from "@ztcli/domain";
import type { TaskBatchCreateItem } from "@ztcli/protocol-write";
import { readStdinUtf8, readUtf8TextFile } from "./parse.js";

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

type LoadedSpec = {
  fields: Record<string, unknown>;
  body?: string | undefined;
  arrayData?: unknown[] | undefined;
};

function assertSafeKey(key: string): void {
  if (FORBIDDEN_KEYS.has(key)) {
    throw new CliError("VALIDATION_ERROR", `规格文件包含禁止使用的属性名：${key}`);
  }
}

function assertSafeJsonTree(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) assertSafeJsonTree(item);
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      assertSafeKey(key);
      assertSafeJsonTree(nested);
    }
  }
}

function splitInlineList(inner: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i] ?? "";
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (quote === '"' && ch === "\\") {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ",") {
      parts.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim().length > 0) {
    parts.push(current.trim());
  }
  return parts;
}

function parseYamlScalar(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "null" || trimmed === "~") return null;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replaceAll("''", "'");
  }
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return splitInlineList(inner).map((token) => parseYamlScalar(token));
  }
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }
  return trimmed;
}

function splitKeyValue(content: string): [string, string] | null {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < content.length; i++) {
    const ch = content[i] ?? "";
    if (quote) {
      if (ch === "\\" && quote === '"') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (
      ch === ":" &&
      (i + 1 === content.length || content[i + 1] === " " || content[i + 1] === "\t")
    ) {
      const key = content.slice(0, i).trim();
      const value = content.slice(i + 1).trim();
      if (!key) return null;
      return [key, value];
    }
  }
  return null;
}

function countIndent(line: string): number {
  let count = 0;
  while (count < line.length && (line[count] === " " || line[count] === "\t")) {
    count += line[count] === "\t" ? 2 : 1;
  }
  return count;
}

function readYamlBlockScalar(
  lines: string[],
  startIndex: number,
  parentIndent: number,
  fold: boolean,
): { value: string; nextIndex: number } {
  let i = startIndex;
  const blockLines: string[] = [];
  let blockIndent: number | null = null;
  while (i < lines.length) {
    const next = lines[i] ?? "";
    if (next.trim() === "") {
      blockLines.push("");
      i++;
      continue;
    }
    const nextIndent = countIndent(next);
    if (nextIndent <= parentIndent) break;
    if (blockIndent === null) blockIndent = nextIndent;
    blockLines.push(next.slice(Math.min(blockIndent, nextIndent)));
    i++;
  }
  const value = fold
    ? blockLines
        .join("\n")
        .replace(/([^\n])\n([^\n])/g, "$1 $2")
        .trimEnd()
    : blockLines.join("\n").trimEnd();
  return { value, nextIndex: i };
}

function readIndentedObjectProps(
  lines: string[],
  startIndex: number,
  minIndent: number,
  initial: Record<string, unknown> = Object.create(null),
): { obj: Record<string, unknown>; nextIndex: number } {
  let i = startIndex;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      i++;
      continue;
    }
    const indent = countIndent(line);
    if (indent < minIndent) break;
    const kv = splitKeyValue(trimmed);
    if (!kv) {
      throw new CliError("VALIDATION_ERROR", `规格文件第 ${i + 1} 行对象属性格式无效`);
    }
    assertSafeKey(kv[0]);
    if (kv[1] === "|" || kv[1] === ">") {
      const block = readYamlBlockScalar(lines, i + 1, indent, kv[1] === ">");
      initial[kv[0]] = block.value;
      i = block.nextIndex;
    } else {
      initial[kv[0]] = parseYamlScalar(kv[1]);
      i++;
    }
  }
  return { obj: { ...initial }, nextIndex: i };
}

// 轻量 YAML Frontmatter / 列表解析器（含原型污染键防护）。
function parseSafeYamlSubset(yamlText: string): Record<string, unknown> {
  const lines = yamlText.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const result: Record<string, unknown> = Object.create(null);
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      i++;
      continue;
    }
    const indent = countIndent(line);
    if (indent !== 0) {
      throw new CliError("VALIDATION_ERROR", `规格文件第 ${i + 1} 行缩进层级无效`);
    }
    const kv = splitKeyValue(trimmed);
    if (!kv) {
      throw new CliError("VALIDATION_ERROR", `规格文件第 ${i + 1} 行不是有效的 YAML 键值对`);
    }
    const [key, rawVal] = kv;
    assertSafeKey(key);

    if (rawVal === "|" || rawVal === ">") {
      const block = readYamlBlockScalar(lines, i + 1, indent, rawVal === ">");
      result[key] = block.value;
      i = block.nextIndex;
      continue;
    }

    if (rawVal.length > 0) {
      result[key] = parseYamlScalar(rawVal);
      i++;
      continue;
    }

    i++;
    while (i < lines.length) {
      const peek = (lines[i] ?? "").trim();
      if (!peek || peek.startsWith("#")) {
        i++;
        continue;
      }
      break;
    }
    if (i >= lines.length || countIndent(lines[i] ?? "") === 0) {
      result[key] = null;
      continue;
    }

    const childIndent = countIndent(lines[i] ?? "");
    const firstChildTrimmed = (lines[i] ?? "").trim();

    if (firstChildTrimmed.startsWith("-")) {
      const items: unknown[] = [];
      while (i < lines.length) {
        const current = lines[i] ?? "";
        const currentTrimmed = current.trim();
        if (!currentTrimmed || currentTrimmed.startsWith("#")) {
          i++;
          continue;
        }
        const currentIndent = countIndent(current);
        if (currentIndent < childIndent) break;
        if (currentIndent !== childIndent || !currentTrimmed.startsWith("-")) {
          throw new CliError("VALIDATION_ERROR", `规格文件第 ${i + 1} 行列表缩进无效`);
        }
        const afterDash = currentTrimmed.slice(1).trim();
        if (!afterDash) {
          const parsed = readIndentedObjectProps(lines, i + 1, childIndent + 1);
          items.push(parsed.obj);
          i = parsed.nextIndex;
          continue;
        }
        const inlineKv = splitKeyValue(afterDash);
        if (inlineKv) {
          const seed: Record<string, unknown> = Object.create(null);
          assertSafeKey(inlineKv[0]);
          if (inlineKv[1] === "|" || inlineKv[1] === ">") {
            const block = readYamlBlockScalar(lines, i + 1, childIndent, inlineKv[1] === ">");
            seed[inlineKv[0]] = block.value;
            i = block.nextIndex;
          } else {
            seed[inlineKv[0]] = parseYamlScalar(inlineKv[1]);
            i++;
          }
          const parsed = readIndentedObjectProps(lines, i, childIndent + 1, seed);
          items.push(parsed.obj);
          i = parsed.nextIndex;
        } else {
          items.push(parseYamlScalar(afterDash));
          i++;
        }
      }
      result[key] = items;
    } else {
      const parsed = readIndentedObjectProps(lines, i, childIndent);
      result[key] = parsed.obj;
      i = parsed.nextIndex;
    }
  }

  return { ...result };
}

function cleanDraftMarkdownBody(body: string, frontmatterTitle?: string): string {
  const lines = body.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  while (lines.length > 0 && (lines.at(-1) ?? "").trim() === "") lines.pop();
  if (
    lines.length > 0 &&
    /^\[在禅道网页中核对\]\(https?:\/\/[^)]+\)$/.test((lines.at(-1) ?? "").trim())
  ) {
    lines.pop();
  }
  while (lines.length > 0 && (lines.at(-1) ?? "").trim() === "") lines.pop();

  let start = 0;
  while (start < lines.length && (lines[start] ?? "").trim() === "") start++;
  if (frontmatterTitle && start < lines.length) {
    const h1 = /^#\s+(.+)$/.exec((lines[start] ?? "").trim());
    if (h1?.[1]?.trim() === frontmatterTitle.trim()) {
      start++;
      while (start < lines.length && (lines[start] ?? "").trim() === "") start++;
    }
  }
  return lines.slice(start).join("\n").trim();
}

export function extractStorySectionsFromMarkdown(body: string): {
  spec: string;
  verify?: string | undefined;
} {
  const lines = body.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const specLines: string[] = [];
  const verifyLines: string[] = [];
  let inVerify = false;

  for (const line of lines) {
    const heading = /^##\s+(.+)$/.exec(line.trim());
    if (heading?.[1]) {
      const title = heading[1].trim();
      if (title === "验收标准" || title.toLowerCase() === "verify") {
        inVerify = true;
        continue;
      }
      if (inVerify) {
        inVerify = false;
      }
    }
    if (inVerify) {
      verifyLines.push(line);
    } else {
      specLines.push(line);
    }
  }

  const spec = specLines.join("\n").trim();
  const verify = verifyLines.join("\n").trim();
  return {
    spec,
    verify: verify.length > 0 ? verify : undefined,
  };
}

function parseSpecContent(raw: string): LoadedSpec {
  const normalized = raw
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
  const trimmed = normalized.trim();
  if (!trimmed) {
    throw new CliError("EMPTY_INPUT", "规格输入内容为空");
  }

  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new CliError("VALIDATION_ERROR", "规格 JSON 格式无效，请检查语法");
    }
    assertSafeJsonTree(parsed);
    if (Array.isArray(parsed)) {
      return { fields: {}, arrayData: parsed };
    }
    if (parsed && typeof parsed === "object") {
      return { fields: parsed as Record<string, unknown> };
    }
    throw new CliError("VALIDATION_ERROR", "规格 JSON 顶层必须为对象或数组");
  }

  if (normalized.startsWith("---\n") || normalized === "---") {
    const lines = normalized.split("\n");
    let endIndex = -1;
    for (let i = 1; i < lines.length; i++) {
      if ((lines[i] ?? "").trim() === "---") {
        endIndex = i;
        break;
      }
    }
    if (endIndex === -1) {
      throw new CliError("VALIDATION_ERROR", "YAML Frontmatter 缺少闭合分隔线 ---");
    }
    const yamlBlock = lines.slice(1, endIndex).join("\n");
    const fields = parseSafeYamlSubset(yamlBlock);
    const titleStr = typeof fields.title === "string" ? fields.title : undefined;
    const rawBody = lines.slice(endIndex + 1).join("\n");
    const body = cleanDraftMarkdownBody(rawBody, titleStr);
    return {
      fields,
      body: body.length > 0 ? body : undefined,
    };
  }

  return {
    fields: {},
    body: cleanDraftMarkdownBody(normalized),
  };
}

export async function loadOptionalSpec(
  opts: Record<string, unknown>,
  kind: "bug" | "task" | "subtasks" | "story" | "story_change" | "story_review",
): Promise<LoadedSpec | null> {
  const hasSpec = opts.spec !== undefined;
  const hasSpecStdin = Boolean(opts.specStdin);
  const hasFromDraft = opts.fromDraft !== undefined;
  const count = Number(hasSpec) + Number(hasSpecStdin) + Number(hasFromDraft);

  if (count === 0) return null;
  if (count > 1) {
    throw new CliError(
      "INVALID_ARGUMENT",
      "规格输入参数互斥：--spec、--spec-stdin 与 --from-draft 仅允许指定其一",
    );
  }
  if (hasSpecStdin && opts.stdin) {
    throw new CliError("INVALID_ARGUMENT", "--spec-stdin 与 --stdin 不能同时读取标准输入");
  }

  const raw = hasSpecStdin
    ? await readStdinUtf8()
    : await readUtf8TextFile(
        String(opts.fromDraft ?? opts.spec),
        hasFromDraft ? "--from-draft" : "--spec",
      );
  const spec = parseSpecContent(raw);
  const { fields } = spec;
  if (fields.kind !== undefined && fields.kind !== kind) {
    throw new CliError("INVALID_ARGUMENT", `规格类型与命令不符，kind 应为 ${kind}`);
  }
  if (kind === "story" || kind === "story_change") {
    for (const key of ["need_not_review", "needNotReview"]) {
      if (fields[key] !== undefined && typeof fields[key] !== "boolean") {
        throw new CliError("INVALID_ARGUMENT", `规格字段 ${key} 必须为布尔值 true 或 false`);
      }
    }
    if (
      fields.needNotReview !== undefined &&
      fields.need_not_review !== undefined &&
      fields.needNotReview !== fields.need_not_review
    ) {
      throw new CliError("INVALID_ARGUMENT", "规格字段 need_not_review 与 needNotReview 冲突");
    }
  }
  return spec;
}

export function pickSpecField(
  fields: Record<string, unknown> | undefined,
  ...keys: string[]
): unknown {
  if (!fields) return undefined;
  for (const key of keys) {
    if (Object.hasOwn(fields, key) && fields[key] !== undefined && fields[key] !== null) {
      return fields[key];
    }
  }
  return undefined;
}

export function pickSpecString(
  fields: Record<string, unknown> | undefined,
  ...keys: string[]
): string | undefined {
  const value = pickSpecField(fields, ...keys);
  if (value === undefined || value === null) return undefined;
  const str = String(value).trim();
  return str.length > 0 ? str : undefined;
}

function splitMarkdownTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
  return trimmed.split("|").map((cell) => cell.trim());
}

function isMarkdownTableSeparator(line: string): boolean {
  const cells = splitMarkdownTableRow(line);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function mapTableHeader(header: string): string | null {
  const key = header.trim().toLowerCase();
  if (["title", "name", "标题", "任务名", "任务名称", "子任务", "子任务名称"].includes(key)) {
    return "name";
  }
  if (["type", "类型", "任务类型"].includes(key)) return "type";
  if (["pri", "priority", "优先级"].includes(key)) return "pri";
  if (["estimate", "hours", "工时", "预计工时"].includes(key)) return "estimate";
  if (["assigned_to", "assignedto", "assignee", "指派人", "指派", "负责人"].includes(key)) {
    return "assigned_to";
  }
  if (["est_started", "eststarted", "预计开始", "开始日期"].includes(key)) return "est_started";
  if (["deadline", "截止日期", "截止"].includes(key)) return "deadline";
  if (["desc", "description", "说明", "描述", "备注"].includes(key)) return "desc";
  if (["module", "module_id", "模块"].includes(key)) return "module_id";
  if (["story", "story_id", "需求"].includes(key)) return "story_id";
  return null;
}

function normalizeBatchItem(
  raw: Record<string, unknown>,
  index: number,
  defaultType?: string,
): TaskBatchCreateItem {
  const rawName = pickSpecString(raw, "name", "title");
  if (!rawName) {
    throw new CliError("VALIDATION_ERROR", `第 ${index + 1} 条子任务缺少名称（name 或 title）`);
  }
  const typeVal = pickSpecString(raw, "type") ?? defaultType;
  const assignedTo = pickSpecString(raw, "assigned_to", "assignedTo");
  const estStarted = pickSpecString(raw, "est_started", "estStarted");
  const deadline = pickSpecString(raw, "deadline");
  const desc = pickSpecString(raw, "desc", "description");

  const rawEstimate = pickSpecField(raw, "estimate", "hours");
  let estimate: number | undefined;
  if (rawEstimate !== undefined && String(rawEstimate).trim() !== "") {
    const num = Number(String(rawEstimate).trim());
    if (!Number.isFinite(num) || num < 0) {
      throw new CliError("VALIDATION_ERROR", `第 ${index + 1} 条子任务 estimate 必须为非负数字`);
    }
    estimate = num;
  }

  const rawPri = pickSpecField(raw, "pri", "priority");
  let pri: number | undefined;
  if (rawPri !== undefined && String(rawPri).trim() !== "") {
    const num = Number(String(rawPri).trim());
    if (!Number.isInteger(num) || num < 1 || num > 4) {
      throw new CliError("VALIDATION_ERROR", `第 ${index + 1} 条子任务 pri 必须为 1 至 4 的整数`);
    }
    pri = num;
  }

  const rawModule = pickSpecField(raw, "module_id", "module");
  let moduleId: number | undefined;
  if (rawModule !== undefined && String(rawModule).trim() !== "") {
    const num = Number(String(rawModule).trim());
    if (!Number.isInteger(num) || num < 0) {
      throw new CliError("VALIDATION_ERROR", `第 ${index + 1} 条子任务 module 必须为非负整数`);
    }
    moduleId = num;
  }

  const rawStory = pickSpecField(raw, "story_id", "story");
  let storyId: number | undefined;
  if (rawStory !== undefined && String(rawStory).trim() !== "") {
    const num = Number(String(rawStory).trim());
    if (!Number.isInteger(num) || num < 0) {
      throw new CliError("VALIDATION_ERROR", `第 ${index + 1} 条子任务 story 必须为非负整数`);
    }
    storyId = num;
  }

  return {
    name: rawName,
    ...(typeVal !== undefined ? { type: typeVal } : {}),
    ...(assignedTo !== undefined ? { assigned_to: assignedTo } : {}),
    ...(estimate !== undefined ? { estimate } : {}),
    ...(pri !== undefined ? { pri } : {}),
    ...(estStarted !== undefined ? { est_started: estStarted } : {}),
    ...(deadline !== undefined ? { deadline } : {}),
    ...(desc !== undefined ? { desc } : {}),
    ...(moduleId !== undefined ? { module_id: moduleId } : {}),
    ...(storyId !== undefined ? { story_id: storyId } : {}),
  };
}

function parseSubtasksFromMarkdownBody(body: string, defaultType?: string): TaskBatchCreateItem[] {
  const lines = body.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");

  for (let i = 0; i < lines.length - 1; i++) {
    const headerLine = (lines[i] ?? "").trim();
    const sepLine = (lines[i + 1] ?? "").trim();
    if (!headerLine.includes("|") || !isMarkdownTableSeparator(sepLine)) continue;
    const mappedHeaders = splitMarkdownTableRow(headerLine).map(mapTableHeader);
    if (!mappedHeaders.includes("name")) continue;

    const items: TaskBatchCreateItem[] = [];
    for (let r = i + 2; r < lines.length; r++) {
      const rowLine = (lines[r] ?? "").trim();
      if (!rowLine?.includes("|")) break;
      const cells = splitMarkdownTableRow(rowLine);
      const record: Record<string, unknown> = {};
      for (let c = 0; c < mappedHeaders.length; c++) {
        const field = mappedHeaders[c];
        const cell = cells[c]?.trim();
        if (field && cell !== undefined && cell.length > 0) {
          record[field] = cell;
        }
      }
      if (Object.keys(record).length > 0) {
        items.push(normalizeBatchItem(record, items.length, defaultType));
      }
    }
    if (items.length > 0) return items;
  }

  const listItems: TaskBatchCreateItem[] = [];
  for (const line of lines) {
    const match = /^\s*(?:[-*+]|\d+\.)\s+(.+)$/.exec(line);
    if (!match?.[1]) continue;
    const content = match[1].trim();
    if (!content) continue;
    const parts = content.split("|").map((s) => s.trim());
    const record: Record<string, unknown> = { name: parts[0] };
    if (parts[1]) record.type = parts[1];
    if (parts[2]) record.estimate = parts[2];
    if (parts[3]) record.assigned_to = parts[3];
    if (parts[4]) record.desc = parts[4];
    listItems.push(normalizeBatchItem(record, listItems.length, defaultType));
  }
  return listItems;
}

export function extractBatchTaskItems(
  spec: LoadedSpec,
  defaultType?: string,
): TaskBatchCreateItem[] {
  const rawList =
    spec.arrayData ??
    (Array.isArray(spec.fields.items)
      ? spec.fields.items
      : Array.isArray(spec.fields.tasks)
        ? spec.fields.tasks
        : Array.isArray(spec.fields.subtasks)
          ? spec.fields.subtasks
          : undefined);

  if (rawList) {
    return rawList.map((entry, idx) => {
      if (typeof entry === "string") {
        return normalizeBatchItem({ name: entry }, idx, defaultType);
      }
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw new CliError("VALIDATION_ERROR", `第 ${idx + 1} 条子任务定义必须为对象或字符串`);
      }
      return normalizeBatchItem(entry as Record<string, unknown>, idx, defaultType);
    });
  }

  if (spec.body) {
    const parsed = parseSubtasksFromMarkdownBody(spec.body, defaultType);
    if (parsed.length > 0) return parsed;
  }

  throw new CliError(
    "EMPTY_INPUT",
    "未能从规格文件解析出任何子任务条目，请提供 JSON 数组、YAML items 列表或 Markdown 表格/列表",
  );
}
