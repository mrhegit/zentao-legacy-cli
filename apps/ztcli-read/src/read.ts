import { randomUUID } from "node:crypto";
import type { Meta } from "@ztcli/cli-shared";
import {
  CliError,
  type Detail,
  type EntityKind,
  type Summary,
  storyVersionDrift,
} from "@ztcli/domain";
import {
  attachmentName,
  cacheDirectory,
  checkId,
  detailPath,
  formPath,
  type ImageEntry,
  imageTable,
  listPath,
  parseDetail,
  parseList,
  type Reader,
  richText,
  saveFileAttachment,
} from "@ztcli/protocol-read";
import { type Policy, sanitize, sanitizeValue, untrusted } from "@ztcli/security";

export type Options = {
  images?: boolean;
  imageDir?: string;
  full?: boolean;
  historyLimit?: string;
  limit?: string;
  offset?: string;
  page?: string;
  fields?: string;
  status?: string;
  project?: string;
  product?: string;
  out?: string;
  entity?: string;
};

// 仅在包含真实 HTML 标签时走富文本转换，避免误伤含 < / > 的代码差异文本。
const HTML_TAG_PATTERN =
  /<\/?(?:a|b|blockquote|br|code|dd|del|div|dl|dt|em|font|h[1-6]|hr|i|iframe|img|ins|li|ol|p|pre|s|script|span|strong|style|sub|sup|table|tbody|td|th|thead|tr|u|ul)(?:\s+[a-zA-Z_:][^<>]*)?\/?>/i;

async function renderDiffText(
  rawDiff: string,
  bodyPlain: (source: string, text: string) => Promise<string>,
): Promise<string> {
  if (!HTML_TAG_PATTERN.test(rawDiff)) return sanitize(rawDiff);
  const token = randomUUID().replaceAll("-", "").toUpperCase();
  const delOpen = `ZTDELOPEN${token}`;
  const delClose = `ZTDELCLOSE${token}`;
  const insOpen = `ZTINSOPEN${token}`;
  const insClose = `ZTINSCLOSE${token}`;
  // 用纯字母数字占位符保留 <del>/<ins> 语义，经富文本净化与 Turndown 转换后再还原为 -/+ 标记。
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

export function checkPositiveInt(value: unknown, flag: string, max = 1_000_000): number {
  const raw = String(value ?? "");
  if (!/^[1-9]\d{0,9}$/.test(raw))
    throw new CliError("INVALID_ARGUMENT", `参数 ${flag} 必须为正整数（1..${max}）`);
  const parsed = Number(raw);
  if (parsed > max) throw new CliError("INVALID_ARGUMENT", `参数 ${flag} 不能超过 ${max}`);
  return parsed;
}

export function checkNonNegativeInt(value: unknown, flag: string, max = 1_000_000): number {
  const raw = String(value ?? "");
  if (!/^(?:0|[1-9]\d{0,9})$/.test(raw))
    throw new CliError("INVALID_ARGUMENT", `参数 ${flag} 必须为非负整数（0..${max}）`);
  const parsed = Number(raw);
  if (parsed > max) throw new CliError("INVALID_ARGUMENT", `参数 ${flag} 不能超过 ${max}`);
  return parsed;
}

function allowed(item: Summary, scope: Policy["read_scope"], kind?: EntityKind) {
  // 无法确定归属时保守拒绝；研发需求本身无所属项目，仅校验产品归属。
  const productOk =
    !scope.blocked_products.length ||
    (!!item.product && !scope.blocked_products.includes(item.product.id));
  if (kind === "story") return productOk;
  const projectOk =
    !scope.blocked_projects.length ||
    (!!item.project && !scope.blocked_projects.includes(item.project.id));
  return productOk && projectOk;
}
export async function query(
  reader: Reader,
  policy: Policy,
  meta: Meta,
  action: string,
  args: string[],
  opts: Options,
  format: string,
) {
  const origin = policy.allowed_host;
  const scope = policy.read_scope;
  const restricted = !!(scope.blocked_products.length || scope.blocked_projects.length);
  const [group, sub] = action.split(" ");
  if (restricted && format === "raw-json")
    throw new CliError("POLICY_DENIED", "受限策略不允许返回完整协议字典");
  if (group === "my") {
    const kind = sub === "tasks" ? "task" : sub === "stories" ? "story" : "bug";
    if (kind === "story" && opts.project !== undefined)
      throw new CliError("INVALID_ARGUMENT", "my stories 不支持 --project，请改用 --product <id>");
    const page = checkPositiveInt(opts.page ?? 1, "--page", 100_000);
    const limit = checkPositiveInt(opts.limit ?? 20, "--limit", 100);
    const project = opts.project === undefined ? undefined : checkId(opts.project);
    const product = opts.product === undefined ? undefined : checkId(opts.product);
    const fields = opts.fields?.split(",");
    if (fields?.some((f) => !/^[a-z][a-z_]*$/.test(f)))
      throw new CliError("INVALID_ARGUMENT", "参数 --fields 必须为逗号分隔的 snake_case 字段名");
    meta.source_url = origin + listPath(kind, limit, page);
    const { items, total } = parseList(kind, await reader.list(kind, limit, page));
    const filtered = items.filter(
      (row) =>
        allowed(row, scope, kind) &&
        (!project || row.project?.id === project) &&
        (!product || row.product?.id === product) &&
        (!opts.status || row.status === opts.status),
    );
    const data = filtered.map((item) => {
      const row = { ...item, title: untrusted(item.title, kind, item.id, origin) };
      if (!fields) return row;
      if (fields.some((f) => !Object.hasOwn(row, f)))
        throw new CliError("INVALID_ARGUMENT", "字段必须是列表中的 snake_case 属性");
      return Object.fromEntries(Object.entries(row).filter(([k]) => fields.includes(k)));
    });
    const more = total === null ? items.length >= limit : page * limit < total;
    meta.pagination = { returned: data.length, total, has_more: more };
    if (more)
      meta.next_command =
        action.replace(/^my /, "ztcli-read my ") +
        " --page " +
        (page + 1) +
        " --limit " +
        limit +
        (opts.status ? ` --status ${opts.status}` : "") +
        (project ? ` --project ${project}` : "") +
        (product ? ` --product ${product}` : "") +
        (opts.fields ? ` --fields ${opts.fields}` : "") +
        " -o json";
    const columns = fields ?? ["id", "title", "status"];
    const lines = filtered.map((item) =>
      columns
        .map((k) => {
          const val = Reflect.get(item, k);
          return (typeof val === "object" ? JSON.stringify(val) : String(val))
            .replaceAll("|", "\\|")
            .replaceAll("\n", " ");
        })
        .join(" | "),
    );
    const rawTable = [columns.join(" | "), columns.map(() => "---").join(" | "), ...lines].join(
      "\n",
    );
    return { data, text: untrusted(rawTable, kind, "list", origin) };
  }

  if (group === "probe") {
    const [module, method, rawId] = args;
    const id = rawId === undefined ? undefined : checkId(rawId);
    if (restricted) throw new CliError("POLICY_DENIED", "表单无法独立证明项目和产品归属");
    const objectType = opts.entity ?? "task";
    if (objectType !== "task" && objectType !== "bug")
      throw new CliError("INVALID_ARGUMENT", "参数 --entity 仅支持 task 或 bug");
    meta.source_url = origin + formPath(module, method, id, undefined, objectType);
    const form = await reader.probe(module, method, id, objectType);
    if (form.unknown_required.length)
      meta.warnings.push("UNKNOWN_REQUIRED_CUSTOM_FIELD：请改用网页补全自定义字段");
    const fieldSummary = form.fields.length
      ? form.fields.map((f) => `${f.name}${f.required ? "*" : ""}`).join(", ")
      : "无";
    const unknownSummary = form.unknown_required.length
      ? `；未知必填字段：${form.unknown_required.join(", ")}`
      : "";
    return {
      data: form,
      text: `表单 ${module}/${method}${id ? ` #${id}` : ""} 字段：${fieldSummary}${unknownSummary}`,
    };
  }
  if (action === "file download") {
    if (restricted) throw new CliError("POLICY_DENIED", "附件编号不足以证明归属");
    const path = `/file-download-${checkId(args[0])}.html`;
    meta.source_url = origin + path;
    const dir = await cacheDirectory(origin, opts.out);
    const file = await reader.file(path, 10 * 1024 * 1024);
    const rawName = attachmentName(file.headers.get("content-disposition") ?? "");
    const saved = await saveFileAttachment(file.bytes, rawName, dir);
    return {
      data: { ...saved, name: untrusted(saved.name, "file", args[0], origin) },
      text: `已下载附件：${saved.path}（${saved.bytes}B，${saved.mime}）`,
    };
  }

  const kind = (group === "file" ? args[0] : group) as EntityKind;
  const id = checkId(group === "file" ? args[1] : args[0]);
  meta.source_url = origin + detailPath(kind, id);
  const payload = await reader.detail(kind, id);
  const item = parseDetail(kind, payload, id);
  if (!allowed(item, scope, kind)) throw new CliError("POLICY_DENIED", "超出可读取范围");
  if (group === "file") {
    const listData = item.files.map((f) => ({ ...f, title: untrusted(f.title, kind, id, origin) }));
    const listText = item.files.length
      ? untrusted(
          item.files.map((f) => `#${f.id} ${sanitize(f.title)} (${f.size}B)`).join("\n"),
          kind,
          id,
          origin,
        )
      : "无附件";
    return { data: listData, text: listText };
  }
  const limit =
    sub === "history"
      ? checkPositiveInt(opts.limit ?? 20, "--limit", 100)
      : checkNonNegativeInt(opts.historyLimit ?? 5, "--history-limit", 100);
  const offset = checkNonNegativeInt(opts.offset ?? 0, "--offset", 100_000);
  const total = item.history.length;
  item.history = limit === 0 ? [] : item.history.slice(offset, offset + limit);
  meta.pagination = { returned: item.history.length, total, has_more: offset + limit < total };
  if (meta.pagination.has_more)
    meta.next_command =
      "ztcli-read " +
      kind +
      " history " +
      id +
      " --offset " +
      (offset + limit) +
      " --limit " +
      (limit === 0 ? 20 : limit) +
      " -o json";
  let story: Detail | null = null;
  let drift = false;
  if (sub !== "history" && opts.full && (kind === "task" || kind === "bug") && item.story_id) {
    story = parseDetail("story", await reader.detail("story", item.story_id), item.story_id);
    if (!allowed(story, scope, "story"))
      throw new CliError("POLICY_DENIED", "关联需求超出可读取范围");
    story.history = limit === 0 ? [] : story.history.slice(0, limit);
    drift = storyVersionDrift(item, story);
    if (drift) {
      const entityLabel = kind === "bug" ? "缺陷" : "任务";
      meta.warnings.push(
        `STORY_VERSION_DRIFT: ${entityLabel}关联需求 v${item.story_version}，当前最新 v${story.version}`,
      );
    }
  }
  // 缓存目录惰性初始化：仅当正文含图片/内联图且需要落盘时才创建目录。
  const images: ImageEntry[] = [];
  let cachedDir: string | undefined;
  async function ensureCacheDir() {
    if (cachedDir === undefined) cachedDir = await cacheDirectory(origin, opts.imageDir);
    return cachedDir;
  }
  const raw = format === "raw-json";
  const sections: string[] = [];
  async function render(row: Detail, entity: EntityKind, isPrimary: boolean) {
    const download = opts.images
      ? async (path: string, maxBytes: number) => {
          if (restricted) {
            // 按路径提取数字文件 ID 核对当前实体的附件清单，兼容任意图片后缀。
            const match = /^\/file-read-([1-9]\d{0,9})\.(?:html|png|jpe?g|gif|webp)$/i.exec(path);
            const fileId = match ? Number(match[1]) : null;
            if (!fileId || !row.files.some((f) => f.id === fileId))
              throw new CliError("POLICY_DENIED", "无法确认图片归属");
          }
          return reader.file(path, maxBytes);
        }
      : undefined;
    const wrap = (text: string) => untrusted(text, entity, row.id, origin);
    const plainTitle = sanitize(row.title);
    row.title = wrap(row.title);
    const entityLines: string[] = [];
    const assigneeLabel = sanitize(
      row.assigned_to?.realname || row.assigned_to?.account || "未指派",
    );
    // 仅任务具备剩余工时概念；需求与缺陷头部不展示剩余工时。
    const headerMeta =
      entity === "task"
        ? `状态 ${sanitize(row.status)}　指派 ${assigneeLabel}　剩余工时 ${row.left}h`
        : `状态 ${sanitize(row.status)}　指派 ${assigneeLabel}`;
    if (isPrimary && format === "table") {
      entityLines.push(
        `编号 | 状态 | 标题\n--- | --- | ---\n${row.id} | ${sanitize(row.status)} | ${plainTitle
          .replaceAll("|", "\\|")
          .replaceAll("\n", " ")}`,
        headerMeta,
      );
    } else {
      entityLines.push(`# ${entity} #${row.id} ${plainTitle}`, headerMeta);
    }
    async function bodyPlain(source: string, text: string) {
      if (!text) return "";
      return richText(text, `${entity}.${source}`, {
        site: origin,
        dir: ensureCacheDir,
        images,
        warnings: meta.warnings,
        download,
      });
    }
    if (sub !== "history") {
      for (const field of ["description", "spec", "verify", "steps"] as const) {
        if (!row[field]) continue;
        const plain = await bodyPlain(field, row[field]);
        row[field] = wrap(plain);
        entityLines.push(
          "## " +
            { description: "描述", spec: "需求正文", verify: "验收标准", steps: "重现步骤" }[field],
          plain,
        );
      }
      const withChildren = row as Detail & {
        children?: Array<{
          id: number;
          name: string;
          status: string;
          assigned_to: { account: string; realname: string } | null;
          consumed: number;
          left: number;
        }>;
      };
      if (Array.isArray(withChildren.children) && withChildren.children.length > 0) {
        const childLines: string[] = [];
        for (const child of withChildren.children) {
          const cleanName = sanitize(child.name);
          child.name = untrusted(child.name, "task", child.id, origin);
          const assignee = sanitize(
            child.assigned_to?.realname || child.assigned_to?.account || "未指派",
          );
          childLines.push(
            `- #${child.id} [${sanitize(child.status)}] ${cleanName}（指派：${assignee}，已消耗 ${child.consumed}h / 剩余 ${child.left}h）`,
          );
        }
        entityLines.push("## 子任务", childLines.join("\n"));
      }
      const effortLines: string[] = [];
      for (const effort of row.efforts) {
        const plainWork = await bodyPlain("efforts.work", effort.work);
        effort.work = plainWork ? wrap(plainWork) : "";
        effortLines.push(`${sanitize(effort.date ?? "")} ${effort.consumed}h ${plainWork}`.trim());
      }
      const fileLines: string[] = [];
      for (const file of row.files) {
        const plainFileTitle = sanitize(file.title);
        file.title = wrap(file.title);
        fileLines.push(`#${file.id} ${plainFileTitle}`);
      }
      if (fileLines.length) entityLines.push("## 附件", fileLines.join("\n"));
      if (effortLines.length) entityLines.push("## 工时", effortLines.join("\n"));
    }
    if (row.history.length) {
      const historyLines: string[] = [];
      for (const h of row.history) {
        const plainComment = await bodyPlain("history.comment", h.comment);
        h.comment = plainComment ? wrap(plainComment) : "";
        const header = sanitize([h.date, h.actor?.realname, h.action].filter(Boolean).join(" "));
        if (header) historyLines.push(header);
        if (plainComment) historyLines.push(plainComment);
        for (const rawChange of h.changes) {
          const change = rawChange as typeof rawChange & { diff?: string };
          // 历史旧值/新值与差异文本仅在包含 HTML 标签时走富文本转换，避免误伤含 < 的代码片段。
          const plainOld = HTML_TAG_PATTERN.test(change.old)
            ? await bodyPlain("history.old", change.old)
            : sanitize(change.old);
          const plainNew = HTML_TAG_PATTERN.test(change.new)
            ? await bodyPlain("history.new", change.new)
            : sanitize(change.new);
          change.old = wrap(plainOld);
          change.new = wrap(plainNew);
          const changeLine = `${sanitize(change.field)} ${plainOld} → ${plainNew}`;
          if (typeof change.diff === "string" && change.diff.trim().length > 0) {
            const plainDiff = await renderDiffText(change.diff, bodyPlain);
            change.diff = wrap(plainDiff);
            historyLines.push(`${changeLine}\n差异：\n${plainDiff}`);
          } else if (typeof change.diff === "string") {
            change.diff = "";
            historyLines.push(changeLine);
          } else {
            historyLines.push(changeLine);
          }
        }
      }
      entityLines.push("## 最近历史", historyLines.join("\n\n"));
    }
    // Markdown/表格视图按实体整块包裹不可信边界，减少短字段重复 XML 包装开销并确保伪造闭合标签被转义。
    sections.push(wrap(`\n${entityLines.join("\n\n")}\n`));
  }
  await render(item, kind, true);
  if (story) await render(story, "story", false);
  // 原始视图也不能直通服务端字节。保留字段和值结构，清除内联图副本、凭据并隔离字符串。
  function rawValue(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(rawValue);
    if (value && typeof value === "object")
      return Object.fromEntries(
        Object.entries(value).map(([key, v]) => [
          key
            .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
            .replace(/[^a-zA-Z0-9_]/g, "_")
            .toLowerCase(),
          rawValue(v),
        ]),
      );
    return typeof value === "string" ? untrusted(value, kind, id, origin) : value;
  }
  const rawImageTable = images.length ? imageTable(images) : "";
  for (const image of images) {
    const source = story && image.source_field.startsWith("story.") ? story : null;
    if (image.alt)
      image.alt = untrusted(image.alt, source ? "story" : kind, source?.id ?? id, origin);
    if (image.nearby_heading)
      image.nearby_heading = untrusted(
        image.nearby_heading,
        source ? "story" : kind,
        source?.id ?? id,
        origin,
      );
  }
  const warningBlocks: string[] = [];
  if (drift && story) {
    const entityLabel = kind === "bug" ? "缺陷" : "任务";
    warningBlocks.push(
      `> [!WARNING] 需求版本漂移告警（STORY_VERSION_DRIFT）\n> ${entityLabel} #${item.id} 绑定需求 #${story.id} 的 **v${item.story_version}**，服务端当前最新为 **v${story.version}**。\n> 建议先运行 \`ztcli-read story history ${story.id} --limit 10\` 核对变更差异后再编码。`,
    );
  }
  for (const warning of meta.warnings) {
    if (!warning.startsWith("STORY_VERSION_DRIFT")) {
      warningBlocks.push(`> [!WARNING] ${warning}`);
    }
  }
  const warningPrefix = warningBlocks.length ? `${warningBlocks.join("\n\n")}\n\n` : "";
  const data = {
    ...(sub === "history" ? { id, history: item.history } : item),
    story,
    story_version_drift: drift,
    images,
    ...(raw ? { raw: rawValue(sanitizeValue(payload)) } : {}),
  };
  if (rawImageTable) {
    sections.push("## 图片清单", untrusted(`\n${rawImageTable}\n`, kind, id, origin));
  }
  return {
    data,
    text: warningPrefix + sections.join("\n\n"),
  };
}
