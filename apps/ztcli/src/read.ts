import { randomUUID } from "node:crypto";
import { type Meta, repoConfig } from "@ztcli/cli-shared";
import {
  CliError,
  type Detail,
  type EntityKind,
  type Summary,
  storyVersionDrift,
} from "@ztcli/domain";
import {
  attachmentName,
  browsePath,
  cacheDirectory,
  checkId,
  checkKind,
  checkListRole,
  checkSummaryFields,
  type DirectoryItem,
  type DirectoryKind,
  detailPath,
  directoryPath,
  extractFormOptions,
  formPath,
  type ImageEntry,
  imageTable,
  listPath,
  myEffortsPath,
  type PageInfo,
  type ProbeOptions,
  parseBuild,
  parseCase,
  parseDetail,
  parseDirectory,
  parseEfforts,
  parseList,
  parseMyEfforts,
  parseRelated,
  type Reader,
  richText,
  saveStreamAttachment,
} from "@ztcli/protocol-read";
import { buildSiteUrl, type Config, sanitize, sanitizeValue } from "@ztcli/security";
import { parseAccountFlag, parseDateFlag } from "./write/parse.js";

export type Options = {
  keepAlive?: boolean;
  refresh?: boolean;
  images?: boolean;
  imageDir?: string;
  full?: boolean;
  brief?: boolean;
  related?: boolean;
  historyLimit?: string;
  limit?: string;
  offset?: string;
  page?: string;
  all?: boolean;
  maxItems?: string;
  keyword?: string;
  assignedTo?: string;
  dateField?: string;
  since?: string;
  until?: string;
  fields?: string;
  status?: string;
  role?: string;
  project?: string;
  product?: string;
  task?: string;
  bug?: string;
  story?: string;
  module?: string;
  parent?: string;
  branch?: string;
  optionsOnly?: boolean;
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
  if (!/^[1-9]\d{0,9}$/.test(raw)) {
    throw new CliError("INVALID_ARGUMENT", `参数 ${flag} 必须为正整数（1..${max}）`);
  }
  const parsed = Number(raw);
  if (parsed > max) throw new CliError("INVALID_ARGUMENT", `参数 ${flag} 不能超过 ${max}`);
  return parsed;
}

export function checkNonNegativeInt(value: unknown, flag: string, max = 1_000_000): number {
  const raw = String(value ?? "");
  if (!/^(?:0|[1-9]\d{0,9})$/.test(raw)) {
    throw new CliError("INVALID_ARGUMENT", `参数 ${flag} 必须为非负整数（0..${max}）`);
  }
  const parsed = Number(raw);
  if (parsed > max) throw new CliError("INVALID_ARGUMENT", `参数 ${flag} 不能超过 ${max}`);
  return parsed;
}

function renderTable(rows: readonly object[], columns: string[]): string {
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

export function parseReadOptions(action: string, opts: Options, format: string) {
  const [group, sub] = action.split(" ");
  const fields = opts.fields?.split(",").map((field) => field.trim());
  if (fields?.some((field) => !/^[a-z][a-z_]*$/.test(field))) {
    throw new CliError("INVALID_ARGUMENT", "参数 --fields 必须为逗号分隔的 snake_case 字段名");
  }
  if (opts.brief && (fields || opts.full)) {
    throw new CliError("INVALID_ARGUMENT", "--brief 不能与 --fields 或 --full 同时使用");
  }
  if (opts.related && fields && !fields.includes("related")) {
    throw new CliError("INVALID_ARGUMENT", "--related 与 --fields 合用时请包含 related 字段");
  }
  if (opts.images && (opts.brief || (fields && !fields.includes("images")))) {
    throw new CliError(
      "INVALID_ARGUMENT",
      "--images 不能与 --brief 合用，指定 --fields 时需包含 images",
    );
  }
  const since = parseDateFlag(opts.since, "--since");
  const until = parseDateFlag(opts.until, "--until");
  if (since && until && since > until) {
    throw new CliError("INVALID_ARGUMENT", "--since 不能晚于 --until");
  }
  if (fields && sub === "view") {
    const kind = checkKind(group);
    // 沿用列表的字段校验方式，以解析器的输出为准，不依赖首张单据的实际数据。
    const shape = parseDetail(kind, { [kind]: { id: 1 } });
    if (
      fields.some(
        (field) =>
          !Object.hasOwn(shape, field) &&
          field !== "images" &&
          field !== "related" &&
          !(kind === "task" && field === "children") &&
          !(kind !== "story" && (field === "story" || field === "story_version_drift")) &&
          !(format === "raw-json" && field === "raw"),
      )
    )
      throw new CliError("INVALID_ARGUMENT", "字段必须是详情中的 snake_case 属性");
  } else if (fields && group !== "effort") checkSummaryFields(fields);
  const historyLimit =
    sub === "history"
      ? checkPositiveInt(opts.limit ?? 20, "--limit", 100)
      : checkNonNegativeInt(opts.historyLimit ?? 5, "--history-limit", 100);
  const offset = checkNonNegativeInt(opts.offset ?? 0, "--offset", 100_000);
  return { fields, since, until, historyLimit, offset };
}

export async function query(
  reader: Reader,
  config: Config,
  meta: Meta,
  action: string,
  args: string[],
  opts: Options,
  format: string,
  { fields, since, until, historyLimit: limit, offset } = parseReadOptions(action, opts, format),
) {
  const baseUrl = config.base_url;
  const [group, sub] = action.split(" ");
  const asText = format !== "json" && format !== "raw-json";
  const nextFlags = `${opts.refresh === false ? " --no-refresh" : ""}${opts.keepAlive === false ? " --no-keep-alive" : ""} -o json`;

  const images: ImageEntry[] = [];
  let cachedDir: string | undefined;
  async function ensureCacheDir() {
    if (cachedDir === undefined) cachedDir = await cacheDirectory(baseUrl, opts.imageDir);
    return cachedDir;
  }
  const rich = { site: baseUrl, dir: ensureCacheDir, images, warnings: meta.warnings };
  const imageSections = () => (images.length ? ["## 图片清单", imageTable(images)] : []);
  // 工时和用例也可能是纯文本，直接解析 HTML 会吞掉 List<User> 这样的类型名。
  const renderContent = (
    value: string,
    source: string,
    options: Parameters<typeof richText>[2] = rich,
  ) => {
    if (HTML_TAG_PATTERN.test(value)) return richText(value, source, options);
    if (!/\{[1-9]\d{0,9}\.(?:png|jpe?g|gif|webp)\}/i.test(value)) return sanitize(value);
    return richText(value, source, { ...options, plain: true });
  };

  if (group === "my" || (sub === "list" && group !== "file")) {
    if (
      opts.dateField !== undefined &&
      opts.dateField !== "opened" &&
      opts.dateField !== "edited"
    ) {
      throw new CliError("INVALID_ARGUMENT", "--date-field 仅支持 opened 或 edited");
    }
    if (opts.all && opts.page !== undefined) {
      throw new CliError("INVALID_ARGUMENT", "--all 不能与 --page 同时使用");
    }
    if (!opts.all && opts.maxItems !== undefined) {
      throw new CliError("INVALID_ARGUMENT", "--max-items 只能与 --all 一起使用");
    }
    const page = checkPositiveInt(opts.page ?? 1, "--page", 100_000);
    const maxItems = opts.all ? checkPositiveInt(opts.maxItems ?? 500, "--max-items") : Infinity;
    const limit = Math.min(
      maxItems,
      checkPositiveInt(opts.limit ?? (opts.all ? 100 : 20), "--limit", 100),
    );
    const keyword = opts.keyword?.trim().toLowerCase();
    let containerId: number | undefined;
    if (sub === "list" && group !== "product" && group !== "project" && group !== "effort") {
      if (group === "build" && opts.project !== undefined && opts.product !== undefined) {
        throw new CliError("INVALID_ARGUMENT", "build list 不能同时指定 --project 与 --product");
      }
      const repo =
        opts.project === undefined && opts.product === undefined ? repoConfig() : undefined;
      const byProject =
        group === "task" ||
        group === "user" ||
        (group === "build" && (opts.project ?? repo?.default_project) !== undefined);
      const key = byProject ? "project" : "product";
      const explicit = opts[key];
      const value = explicit ?? repo?.[`default_${key}`];
      if (value === undefined) {
        throw new CliError(
          "INVALID_ARGUMENT",
          group === "build"
            ? "请指定 --project、--product 或配置仓库默认项目或产品"
            : `请指定 --${key} 或配置 .ztcli.json 的 default_${key}`,
        );
      }
      containerId = checkId(value);
      meta.container = {
        [`${key}_id`]: containerId,
        source: explicit === undefined ? "repo" : "cli",
      };
    }

    const columns = {
      product: ["id", "name", "status"],
      project: ["id", "name", "status"],
      user: ["account", "realname"],
      module: ["id", "name"],
      build: ["id", "name", "product_id"],
      productBuild: ["id", "name", "product_id"],
    };
    const directoryKey = group === "build" && meta.container?.product_id ? "productBuild" : group;
    const directory = Object.hasOwn(columns, directoryKey)
      ? (directoryKey as DirectoryKind)
      : undefined;
    const effortTarget = opts.task ?? opts.bug;
    const effortColumns = [
      "id",
      "date",
      ...(effortTarget === undefined ? ["object_type", "object_id", "object_title"] : []),
      "account",
      "consumed",
      "left",
      "work",
    ];
    if (
      group === "effort" &&
      fields?.some((field) => field !== "images" && !effortColumns.includes(field))
    ) {
      throw new CliError("INVALID_ARGUMENT", "指定的字段不在当前工时列表中");
    }
    const paged =
      effortTarget === undefined &&
      (!directory || directory === "product" || directory === "project");
    const myKind = sub === "tasks" ? "task" : sub === "stories" ? "story" : "bug";
    const kind = group === "my" ? myKind : (group as EntityKind | "case");
    const role = opts.role === undefined ? undefined : checkListRole(myKind, opts.role);
    const project =
      group === "my" && opts.project !== undefined ? checkId(opts.project) : undefined;
    const product =
      group === "my" && opts.product !== undefined ? checkId(opts.product) : undefined;
    const assignedTo = parseAccountFlag(opts.assignedTo, "--assigned-to");
    const seen = new Set<number | string>();
    const data = [];
    let fetched = 0;
    let total: number | null = null;
    let more = false;
    let clamped = false;
    for (let current = page; ; current++) {
      const expectedPage = opts.all ? undefined : current;
      let parsed: PageInfo & {
        items: (Summary | DirectoryItem | Detail["efforts"][number])[];
      };
      if (group === "effort" && effortTarget !== undefined) {
        if (opts.task !== undefined && opts.bug !== undefined) {
          throw new CliError("INVALID_ARGUMENT", "effort list 不能同时指定 --task 与 --bug");
        }
        if (opts.all || opts.page !== undefined || opts.limit !== undefined) {
          throw new CliError("INVALID_ARGUMENT", "单据工时一次返回全部记录，无需分页参数");
        }
        const target = opts.task !== undefined ? "task" : "bug";
        const id = checkId(effortTarget);
        meta.source_url = buildSiteUrl(baseUrl, detailPath(target, id));
        parsed = parseEfforts(target, await reader.efforts(target, id), id);
      } else if (group === "effort") {
        meta.source_url ??= buildSiteUrl(baseUrl, myEffortsPath(limit, current));
        parsed = parseMyEfforts(await reader.myEfforts(limit, current), expectedPage);
      } else if (directory) {
        meta.source_url ??= buildSiteUrl(
          baseUrl,
          directoryPath(directory, containerId, limit, current),
        );
        parsed = parseDirectory(
          directory,
          await reader.directory(directory, containerId, limit, current),
          expectedPage,
        );
      } else if (containerId === undefined) {
        meta.source_url ??= buildSiteUrl(baseUrl, listPath(myKind, limit, current, role));
        parsed = parseList(myKind, await reader.list(myKind, limit, current, role), expectedPage);
      } else {
        meta.source_url ??= buildSiteUrl(baseUrl, browsePath(kind, containerId, limit, current));
        parsed = parseList(
          kind,
          await reader.browse(kind, containerId, limit, current),
          expectedPage,
        );
      }
      total = parsed.total ?? total;
      if (opts.all && parsed.page !== undefined && parsed.page !== current) {
        if (parsed.page > current) {
          throw new CliError("PROTOCOL_INTEGRITY_ERROR", "返回的分页编号超出请求页码");
        }
        // 翻页时记录可能被删除。保留已读内容，不把回退的末页再计入扫描数。
        clamped = true;
        more = false;
        meta.warnings.push(`第 ${current} 页已回退到第 ${parsed.page} 页，结果可能不完整。`);
        break;
      }
      // 旧版用页码和页长计算偏移，最后一页也要保持同样的页长，再截取上限以内的记录。
      const items = parsed.items.slice(0, maxItems - fetched);
      fetched += items.length;
      for (const row of items) {
        const key = "id" in row ? row.id : row.account;
        if (seen.has(key)) continue;
        seen.add(key);
        if (!("id" in row)) {
          if (
            !keyword ||
            row.account.toLowerCase().includes(keyword) ||
            row.realname.toLowerCase().includes(keyword)
          )
            data.push(row);
          continue;
        }
        if ("work" in row) {
          const date = row.date?.slice(0, 10);
          if ((since && (!date || date < since)) || (until && (!date || date > until))) continue;
          const start = images.length;
          if (!fields || fields.includes("work") || fields.includes("images"))
            row.work = await renderContent(row.work, "effort.work");
          const effort =
            images.length > start || fields?.includes("images")
              ? { ...row, images: images.slice(start) }
              : row;
          data.push(
            fields
              ? Object.fromEntries(fields.map((field) => [field, Reflect.get(effort, field)]))
              : effort,
          );
          continue;
        }
        if (opts.status && row.status !== opts.status) continue;
        if ("name" in row) {
          if (!keyword || row.name.toLowerCase().includes(keyword)) data.push(row);
          continue;
        }
        if (project && row.project?.id !== project) continue;
        if (product && row.product?.id !== product) continue;
        if (keyword && !row.title.toLowerCase().includes(keyword)) continue;
        if (assignedTo && row.assigned_to?.account !== assignedTo) continue;
        const date = (opts.dateField === "edited" ? row.last_edited_date : row.opened_date)?.slice(
          0,
          10,
        );
        if ((since && (!date || date < since)) || (until && (!date || date > until))) continue;
        row.title = sanitize(row.title);
        data.push(
          fields
            ? Object.fromEntries(fields.map((field) => [field, Reflect.get(row, field)]))
            : row,
        );
      }
      const pageSize = parsed.pageSize ?? limit;
      const hasNextPage =
        parsed.pageCount !== undefined
          ? current < parsed.pageCount
          : total === null
            ? items.length >= pageSize
            : (opts.all ? fetched : current * pageSize) < total;
      more = paged && (items.length < parsed.items.length || hasNextPage);
      if (!opts.all || !more || fetched >= maxItems || items.length === 0) break;
    }

    const mismatch =
      page === 1 &&
      !clamped &&
      (total === null ? seen.size !== fetched : !more && seen.size !== total);
    if (mismatch) {
      meta.warnings.push(
        total === null
          ? `扫描 ${fetched} 条，按编号去重后 ${seen.size} 条，服务端未提供总数，结果可能不完整。`
          : `按编号去重后 ${seen.size} 条，与服务端总数 ${total} 不符，结果可能不完整。`,
      );
    }
    meta.pagination = {
      returned: data.length,
      total,
      fetched,
      has_more: more,
      complete: page === 1 && !more && !mismatch && !clamped,
    };
    if (more && opts.all) {
      meta.warnings.push(
        fetched >= maxItems
          ? `已扫描 ${fetched} 条原始记录，结果不完整，可提高 --max-items 继续查询。`
          : "服务端返回空页，仍有记录未读取。",
      );
    } else if (more) {
      if (fetched && !data.length) {
        meta.warnings.push(
          `当前页没有匹配项，筛选仅作用于本页，total 为筛选前总数。可用 --page ${page + 1} 查询下一页。`,
        );
      }
      const flags = [
        ["role", role === "assignedTo" ? undefined : role],
        ["status", opts.status],
        ["project", project ?? meta.container?.project_id],
        ["product", product ?? meta.container?.product_id],
        ["keyword", opts.keyword],
        ["assigned-to", assignedTo],
        ["date-field", opts.dateField],
        ["since", since],
        ["until", until],
        ["fields", fields?.join(",")],
      ];
      let next = `ztcli ${action} --page ${page + 1} --limit ${limit}`;
      for (const [key, value] of flags) {
        if (value === undefined) continue;
        const arg = String(value);
        const quoted = /^[\p{L}\p{N}_.@,-]+$/u.test(arg)
          ? arg
          : `'${arg.replaceAll("'", process.platform === "win32" ? "''" : "'\\''")}'`;
        next += ` --${key} ${quoted}`;
      }
      meta.next_command = next + nextFlags;
    }
    if (!asText) return { data, text: undefined };
    let display = directory ? columns[directory] : (fields ?? ["id", "title", "status"]);
    if (group === "effort") display = fields ?? effortColumns;
    const table = renderTable(data, display);
    return { data, text: fields ? table : [table, ...imageSections()].join("\n\n") };
  }

  if (group === "probe") {
    const [module, method, rawId] = args;
    const id = rawId === undefined ? undefined : checkId(rawId);
    const objectType = opts.entity ?? "task";
    if (objectType !== "task" && objectType !== "bug") {
      throw new CliError("INVALID_ARGUMENT", "参数 --entity 仅支持 task 或 bug");
    }
    const projectId = opts.project === undefined ? undefined : checkId(opts.project);
    const productId = opts.product === undefined ? undefined : checkId(opts.product);
    const storyId =
      opts.story === undefined
        ? undefined
        : checkNonNegativeInt(opts.story, "--story", 9_999_999_999);
    const moduleId =
      opts.module === undefined
        ? undefined
        : checkNonNegativeInt(opts.module, "--module", 9_999_999_999);
    const parentId = opts.parent === undefined ? undefined : checkId(opts.parent);
    const branch =
      opts.branch === undefined
        ? undefined
        : checkNonNegativeInt(opts.branch, "--branch", 9_999_999_999);
    const isCreateLike = method === "create" || method === "batchCreate";
    const effectiveId = isCreateLike ? (id ?? (module === "task" ? projectId : productId)) : id;
    const hasExtraOptions =
      projectId !== undefined ||
      productId !== undefined ||
      storyId !== undefined ||
      moduleId !== undefined ||
      parentId !== undefined ||
      branch !== undefined;
    const probeOpts: ProbeOptions | undefined = hasExtraOptions
      ? {
          projectId,
          productId,
          storyId,
          moduleId,
          parentId,
          branch,
          objectType,
        }
      : undefined;
    const path = formPath(module, method, effectiveId, storyId, objectType, probeOpts);
    meta.source_url = buildSiteUrl(baseUrl, path);
    const form = probeOpts
      ? await reader.probe(module, method, effectiveId, objectType, probeOpts)
      : await reader.probe(module, method, effectiveId, objectType);
    if (method === "view" && !form.fields.length) {
      meta.warnings.push("详情页没有静态评论表单，无法据此确认评论权限。");
    }
    if (form.unknown_required.length) {
      meta.warnings.push(
        `检测到自定义必填字段（${form.unknown_required.join(", ")}），提交时如报错可改用网页补全`,
      );
    }

    if (opts.optionsOnly) {
      const fieldOptions = extractFormOptions(form);
      const cleanOptions = fieldOptions.map((field) => ({
        ...field,
        label: sanitize(field.label),
        options: field.options.map((o) => ({
          value: o.value,
          label: sanitize(o.label),
        })),
      }));
      const lines = cleanOptions.length
        ? cleanOptions.map((field) => {
            const flags = [field.required ? "必填" : "可选", field.multiple ? "多选" : "单选"].join(
              "，",
            );
            const optsText = field.options.length
              ? field.options.map((o) => `${sanitize(o.value)}(${o.label})`).join(", ")
              : "无选项";
            return `- ${sanitize(field.name)} [${field.label}，${flags}]：${optsText}`;
          })
        : ["无可枚举下拉或选择字段"];
      return {
        data: cleanOptions,
        text: `表单 ${module}/${method}${effectiveId ? ` #${effectiveId}` : ""} 可选字段：\n${lines.join("\n")}`,
      };
    }

    const safeForm = {
      ...form,
      fields: form.fields.map((field) => {
        const { raw_default_value: _rawDefault, ...rest } = field;
        return {
          ...rest,
          ...(rest.label !== undefined ? { label: sanitize(rest.label) } : {}),
          options: rest.options.map((o) => ({
            value: o.value,
            label: sanitize(o.label),
          })),
        };
      }),
    };
    const fieldSummary = form.fields.length
      ? form.fields.map((f) => `${f.name}${f.required ? "*" : ""}`).join(", ")
      : "无";
    const unknownSummary = form.unknown_required.length
      ? `；自定义必填字段：${form.unknown_required.join(", ")}`
      : "";
    return {
      data: safeForm,
      text: `表单 ${module}/${method}${effectiveId ? ` #${effectiveId}` : ""} 字段：${fieldSummary}${unknownSummary}`,
    };
  }

  if (action === "file download") {
    const targets = (["task", "bug", "story"] as const).filter((kind) => opts[kind] !== undefined);
    let ids: number[];
    if (opts.all) {
      if (args.length || targets.length !== 1) {
        throw new CliError("INVALID_ARGUMENT", "--all 只接受一个单据参数 --task、--bug 或 --story");
      }
      const kind = targets[0];
      const id = checkId(opts[kind]);
      meta.source_url = buildSiteUrl(baseUrl, detailPath(kind, id));
      const item = parseDetail(kind, await reader.detail(kind, id), id);
      ids = [...new Set(item.files.map((file) => file.id))];
      if (!ids.length) return { data: [], text: "无附件" };
    } else {
      if (targets.length || !args.length) {
        throw new CliError("INVALID_ARGUMENT", "请指定附件编号，或用 --all 配合单据编号");
      }
      ids = [checkId(args[0])];
      meta.source_url = buildSiteUrl(baseUrl, `/file-download-${ids[0]}.html`);
    }
    const dir = await cacheDirectory(baseUrl, opts.out);
    const data = [];
    for (const id of ids) {
      try {
        const file = await reader.openFile(`/file-download-${id}.html`);
        const fileName = attachmentName(file.headers.get("content-disposition") ?? "");
        const saved = await saveStreamAttachment(file.body, fileName, dir);
        if (!opts.all) {
          return {
            data: saved,
            text: `已下载附件：${saved.path}（${saved.bytes}B，${saved.mime}）`,
          };
        }
        data.push({ id, ...saved });
      } catch (error) {
        if (data.length)
          meta.warnings.push(`附件 #${id} 下载失败，已保存前 ${data.length} 个附件到 ${dir}`);
        throw error;
      }
    }
    return {
      data,
      text: asText ? renderTable(data, ["id", "path", "bytes", "mime"]) : undefined,
    };
  }

  if (group === "case" || group === "build") {
    const id = checkId(args[0]);
    meta.source_url = buildSiteUrl(baseUrl, detailPath(group, id));
    const raw = await reader.detail(group, id);
    if (group === "case") {
      const data = parseCase(raw, id);
      data.precondition = await renderContent(data.precondition, "case.precondition");
      for (const step of data.steps) {
        step.description = await renderContent(step.description, "case.steps.description");
        step.expect = await renderContent(step.expect, "case.steps.expect");
      }
      const text = asText
        ? [
            `# 用例 #${id} ${sanitize(data.title)}（${sanitize(data.status)}）`,
            data.precondition,
            "## 测试步骤",
            renderTable(data.steps, ["id", "description", "expect"]),
            ...imageSections(),
          ].join("\n\n")
        : undefined;
      return { data: images.length ? { ...data, images } : data, text };
    }
    const data = parseBuild(raw, id);
    if (data.story_total > data.stories.length || data.bug_total > data.bugs.length) {
      meta.warnings.push("版本详情仅包含部分关联需求或缺陷，请在网页查看完整清单。");
    }
    data.description = await renderContent(data.description, "build.description");
    const text = asText
      ? [
          `# 版本 #${id} ${sanitize(data.name)} ${data.date ?? ""}`,
          data.description,
          "## 关联需求",
          renderTable(data.stories, ["id", "title", "status"]),
          "## 关联缺陷",
          renderTable(data.bugs, ["id", "title", "status"]),
          ...imageSections(),
        ].join("\n\n")
      : undefined;
    return { data: images.length ? { ...data, images } : data, text };
  }

  const kind = checkKind(group === "file" ? args[0] : group);
  const id = checkId(group === "file" ? args[1] : args[0]);
  meta.source_url = buildSiteUrl(baseUrl, detailPath(kind, id));
  const payload = await reader.detail(kind, id);
  const item = parseDetail(kind, payload, id);
  if (group === "file") {
    const listData = item.files.map((f) => ({ ...f, title: sanitize(f.title) }));
    const listText = listData.length
      ? listData.map((f) => `#${f.id} ${f.title} (${f.size}B)`).join("\n")
      : "无附件";
    return { data: listData, text: listText };
  }

  const projection = opts.brief
    ? [
        "id",
        "title",
        "status",
        "priority",
        "assigned_to",
        ...(opts.related ? ["related"] : []),
        ...(kind === "task"
          ? ["project", "left", "deadline", "story_id"]
          : kind === "bug"
            ? ["product", "severity", "story_id"]
            : ["product", "stage", "version"]),
      ]
    : fields;
  const raw = format === "raw-json" && (!projection || projection.includes("raw"));
  if (projection?.includes("children") && kind === "task") item.children ??= [];
  const total = item.history.length;
  const showHistory = !projection || projection.includes("history");
  const showImages = !projection || projection.includes("images");
  item.history = showHistory || showImages ? item.history.slice(offset, offset + limit) : [];
  if (showHistory) {
    meta.pagination = { returned: item.history.length, total, has_more: offset + limit < total };
  }
  if (meta.pagination?.has_more) {
    meta.next_command = `ztcli ${kind} history ${id} --offset ${offset + limit} --limit ${limit === 0 ? 20 : limit}${nextFlags}`;
  }

  let story: Detail | null = null;
  if (
    sub !== "history" &&
    kind !== "story" &&
    item.story_id &&
    (projection
      ? projection.includes("story") || projection.includes("story_version_drift")
      : opts.full)
  ) {
    story = parseDetail("story", await reader.detail("story", item.story_id), item.story_id);
    story.history = story.history.slice(0, limit);
  }
  const drift = storyVersionDrift(item, story);
  if (drift && story) {
    const entityLabel = kind === "bug" ? "缺陷" : "任务";
    meta.warnings.push(
      `STORY_VERSION_DRIFT: ${entityLabel}关联需求 v${item.story_version}，当前最新 v${story.version}`,
    );
  }

  const related =
    opts.related || fields?.includes("related") ? parseRelated(kind, payload) : undefined;
  const sections: string[] = [];
  const renderSections = asText && !projection;
  const download =
    opts.images && showImages ? async (path: string) => reader.file(path) : undefined;
  async function render(row: Detail, entity: EntityKind, isPrimary: boolean) {
    const selected = (field: string) => !isPrimary || !projection || projection.includes(field);
    if (selected("title")) row.title = sanitize(row.title);
    const entityLines: string[] = [];
    if (renderSections) {
      const assigneeLabel = sanitize(
        row.assigned_to?.realname || row.assigned_to?.account || "未指派",
      );
      const headerMeta =
        `状态 ${sanitize(row.status)}　指派 ${assigneeLabel}` +
        (entity === "task" ? `　剩余工时 ${row.left}h` : "");
      if (isPrimary && format === "table") {
        entityLines.push(
          `编号 | 状态 | 标题\n--- | --- | ---\n${row.id} | ${sanitize(row.status)} | ${row.title
            .replaceAll("|", "\\|")
            .replaceAll("\n", " ")}`,
          headerMeta,
        );
      } else {
        entityLines.push(`# ${entity} #${row.id} ${row.title}`, headerMeta);
      }
    }

    async function bodyPlain(source: string, text: string) {
      if (!text) return "";
      return richText(text, `${entity}.${source}`, { ...rich, download });
    }

    if (sub !== "history") {
      for (const field of ["description", "spec", "verify", "steps"] as const) {
        if (!row[field] || (!selected(field) && !selected("images"))) continue;
        const plain = await bodyPlain(field, row[field]);
        row[field] = plain;
        if (renderSections)
          entityLines.push(
            "## " +
              { description: "描述", spec: "需求正文", verify: "验收标准", steps: "重现步骤" }[
                field
              ],
            plain,
          );
      }
      if (selected("children") && row.children?.length) {
        const childLines: string[] = [];
        for (const child of row.children) {
          const cleanName = sanitize(child.name);
          child.name = cleanName;
          if (!renderSections) continue;
          const assignee = sanitize(
            child.assigned_to?.realname || child.assigned_to?.account || "未指派",
          );
          childLines.push(
            `- #${child.id} [${sanitize(child.status)}] ${cleanName}（指派：${assignee}，已消耗 ${child.consumed}h / 剩余 ${child.left}h）`,
          );
        }
        if (childLines.length) entityLines.push("## 子任务", childLines.join("\n"));
      }
      const effortLines: string[] = [];
      for (const effort of selected("efforts") || selected("images") ? row.efforts : []) {
        const plainWork = await renderContent(effort.work, `${entity}.efforts.work`, {
          ...rich,
          download,
        });
        effort.work = plainWork;
        if (renderSections)
          effortLines.push(
            `${sanitize(effort.date ?? "")} ${effort.consumed}h ${plainWork}`.trim(),
          );
      }
      const fileLines: string[] = [];
      for (const file of selected("files") ? row.files : []) {
        const plainFileTitle = sanitize(file.title);
        file.title = plainFileTitle;
        if (renderSections) fileLines.push(`#${file.id} ${plainFileTitle}`);
      }
      if (fileLines.length) entityLines.push("## 附件", fileLines.join("\n"));
      if (effortLines.length) entityLines.push("## 工时", effortLines.join("\n"));
    }

    if (row.history.length) {
      const historyLines: string[] = [];
      for (const h of row.history) {
        const plainComment = await bodyPlain("history.comment", h.comment);
        h.comment = plainComment;
        if (renderSections) {
          const header = sanitize([h.date, h.actor?.realname, h.action].filter(Boolean).join(" "));
          if (header) historyLines.push(header);
          if (plainComment) historyLines.push(plainComment);
        }
        for (const change of h.changes) {
          const plainOld = HTML_TAG_PATTERN.test(change.old)
            ? await bodyPlain("history.old", change.old)
            : sanitize(change.old);
          const plainNew = HTML_TAG_PATTERN.test(change.new)
            ? await bodyPlain("history.new", change.new)
            : sanitize(change.new);
          change.old = plainOld;
          change.new = plainNew;
          change.diff = change.diff.trim() ? await renderDiffText(change.diff, bodyPlain) : "";
          if (renderSections) {
            const changeLine = `${sanitize(change.field)} ${plainOld} → ${plainNew}`;
            historyLines.push(change.diff ? `${changeLine}\n差异：\n${change.diff}` : changeLine);
          }
        }
      }
      if (renderSections) entityLines.push("## 最近历史", historyLines.join("\n\n"));
    }
    if (renderSections) sections.push(entityLines.join("\n\n"));
  }

  await render(item, kind, true);
  if (story && (!projection || projection.includes("story"))) await render(story, "story", false);

  function rawValue(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(rawValue);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value).map(([key, v]) => [
          key
            .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
            .replace(/[^a-zA-Z0-9_]/g, "_")
            .toLowerCase(),
          rawValue(v),
        ]),
      );
    }
    return typeof value === "string" ? sanitize(value) : value;
  }

  const data = {
    ...(sub === "history" ? { id, history: item.history } : item),
    story,
    story_version_drift: drift,
    ...(related && { related }),
    images,
    ...(raw ? { raw: rawValue(sanitizeValue(payload)) } : {}),
  };
  if (projection) {
    const projected = Object.fromEntries(
      projection.map((field) => [field, Reflect.get(data, field)]),
    );
    return { data: projected, text: asText ? renderTable([projected], projection) : undefined };
  }
  if (!asText) return { data, text: undefined };
  if (related) {
    const labels = { tasks: "任务", stories: "需求", bugs: "缺陷", cases: "测试用例" };
    for (const key of Object.keys(labels) as (keyof typeof labels)[]) {
      if (related[key].length)
        sections.push(
          `## 关联${labels[key]}\n\n${renderTable(related[key], ["id", "title", "status"])}`,
        );
    }
  }
  const rawImageTable = images.length ? imageTable(images) : "";
  const warningBlocks: string[] = [];
  if (drift && story) {
    const entityLabel = kind === "bug" ? "缺陷" : "任务";
    warningBlocks.push(
      `> [!WARNING] 关联需求版本不一致（STORY_VERSION_DRIFT）\n> ${entityLabel} #${item.id} 绑定需求 #${story.id} 的 **v${item.story_version}**，服务端当前最新为 **v${story.version}**。\n> 建议先运行 \`ztcli story history ${story.id} --limit 10\` 核对变更差异后再编码。`,
    );
  }
  for (const warning of meta.warnings) {
    if (!warning.startsWith("STORY_VERSION_DRIFT")) {
      warningBlocks.push(`> [!WARNING] ${warning}`);
    }
  }
  const warningPrefix = warningBlocks.length ? `${warningBlocks.join("\n\n")}\n\n` : "";
  if (rawImageTable) {
    sections.push("## 图片清单", rawImageTable);
  }
  return {
    data,
    text: warningPrefix + sections.join("\n\n"),
  };
}
