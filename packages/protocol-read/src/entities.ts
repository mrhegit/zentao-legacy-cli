import {
  CliError,
  type Detail,
  type EntityKind,
  type EntityRef,
  type Summary,
  type UserRef,
} from "@ztcli/domain";
import { load } from "cheerio";
import { z } from "zod";
import type { DirectoryKind } from "./client.js";
import {
  phpBool,
  phpFloat,
  phpInt,
  phpIntOptional,
  phpMapOrEmptyArray,
  phpNullableDate,
  phpString,
} from "./wire.js";

const id = phpInt().pipe(z.int().positive().max(9_999_999_999));
const optionalId = phpIntOptional()
  .transform((value) => (value === 0 ? null : value))
  .pipe(z.int().positive().max(9_999_999_999).nullable());
const optionalRefId = z.preprocess(
  (value) => (value && typeof value === "object" && "id" in value ? value.id : value),
  optionalId,
);
const optionalParentId = z.preprocess(
  (value) => (value && typeof value === "object" && "id" in value ? value.id : value),
  phpIntOptional()
    .transform((value) => (value === 0 ? null : value))
    .pipe(z.int().min(-1).max(9_999_999_999).nullable()),
);
const optionalNonNegativeInt = phpIntOptional().pipe(z.int().nonnegative().nullable());
const phpNullableString = () =>
  z.preprocess((value) => {
    if (value == null || value === false) return null;
    const trimmed = String(value).trim();
    return trimmed === "" ? null : trimmed;
  }, z.string().nullable());
const phpStringList = () =>
  z.preprocess((value) => {
    if (value == null || value === false) return [];
    if (Array.isArray(value)) {
      return value
        .map((item) => (item == null || item === false ? "" : String(item).trim()))
        .filter((item) => item.length > 0);
    }
    if (typeof value === "string" || typeof value === "number") {
      return String(value)
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
    }
    return value;
  }, z.array(z.string()));
const dictionaryValue = z.union([
  z.string(),
  z.object({ realname: phpString(), name: phpString(), title: phpString() }),
  z.number(),
  z.literal(false),
  z.null(),
]);
const dictionary = phpMapOrEmptyArray(dictionaryValue);
const dictionaries = z.object({
  users: dictionary,
  projects: dictionary,
  products: dictionary,
  modules: dictionary,
  plans: dictionary,
});
type Dictionary = z.output<typeof dictionary>;
const user = z
  .union([
    z.object({ account: phpString(), realname: phpString() }),
    z.string(),
    z.number(),
    z.literal(false),
    z.null(),
  ])
  .optional();
const reference = z.union([z.object({ id, name: phpString() }), optionalId]);
const planReference = z.union([
  z
    .object({ id, name: phpString(), title: phpString() })
    .transform((obj) => ({ id: obj.id, name: obj.name || obj.title })),
  z.preprocess((value) => {
    if (typeof value === "string" && value.includes(",")) {
      const first = value
        .split(",")
        .map((item) => item.trim())
        .find((item) => item.length > 0 && item !== "0");
      return first ?? null;
    }
    return value;
  }, optionalId),
]);

function userRef(input: z.output<typeof user>, users: Dictionary): UserRef | null {
  const account = typeof input === "object" && input ? input.account : String(input || "");
  if (!account) return null;
  const item = users[account];
  const realname =
    typeof item === "string" ? item : item && typeof item === "object" ? item.realname : undefined;
  return {
    account,
    realname:
      typeof input === "object" && input ? input.realname || realname || "" : (realname ?? ""),
  };
}

function entityRef(
  value: z.output<typeof reference>,
  dict: Dictionary,
  label: string,
): EntityRef | null {
  if (value === null || typeof value === "object") return value;
  const item = dict[value];
  const fallback =
    typeof item === "string"
      ? item
      : item && typeof item === "object"
        ? item.name || item.title
        : "";
  return { id: value, name: label || fallback };
}

const summary = z.object({
  id,
  name: phpString(),
  title: phpString(),
  status: phpString(),
  type: phpString(),
  pri: phpIntOptional(),
  severity: phpIntOptional(),
  project: reference,
  projectName: phpString(),
  module: reference,
  moduleName: phpString(),
  product: reference,
  productName: phpString(),
  assignedTo: user,
  openedBy: user,
  openedDate: phpNullableDate(),
  lastEditedDate: phpNullableDate(),
  deadline: phpNullableDate(),
  estimate: phpFloat(),
  consumed: phpFloat(),
  left: phpFloat(),
  story: optionalRefId,
  story_id: optionalRefId,
  storyVersion: optionalId,
  task: optionalRefId,
  task_id: optionalRefId,
  version: optionalId,
  deleted: phpBool(),
  confirmed: phpBool(),
  parent: optionalParentId,
  parent_id: optionalParentId,
  mode: phpNullableString(),
  openedBuild: phpStringList(),
  resolution: phpNullableString(),
  resolvedBuild: phpNullableString(),
  activatedCount: phpIntOptional(0).pipe(z.int().nonnegative()),
  execution: optionalRefId,
  estStarted: phpNullableDate(),
  realStarted: phpNullableDate(),
  fromBug: optionalRefId,
  stage: phpNullableString(),
  plan: planReference,
  planName: phpString(),
  planTitle: phpString(),
  branch: optionalNonNegativeInt,
  source: phpNullableString(),
});

function mapSummary(row: z.output<typeof summary>, dict: z.output<typeof dictionaries>): Summary {
  return {
    id: row.id,
    title: row.title || row.name,
    status: row.status,
    type: row.type,
    priority: row.pri,
    severity: row.severity,
    project: entityRef(row.project, dict.projects, row.projectName),
    product: entityRef(row.product, dict.products, row.productName),
    module: entityRef(row.module, dict.modules, row.moduleName),
    assigned_to: userRef(row.assignedTo, dict.users),
    opened_by: userRef(row.openedBy, dict.users),
    opened_date: row.openedDate,
    last_edited_date: row.lastEditedDate,
    deadline: row.deadline,
    estimate: row.estimate,
    consumed: row.consumed,
    left: row.left,
    story_id: row.story ?? row.story_id,
    story_version: row.storyVersion,
    task_id: row.task ?? row.task_id,
    version: row.version,
    deleted: row.deleted,
    confirmed: row.confirmed,
    parent_id: row.parent ?? row.parent_id,
    mode: row.mode,
    opened_build: row.openedBuild,
    resolution: row.resolution,
    resolved_build: row.resolvedBuild,
    activated_count: row.activatedCount,
    execution_id: row.execution,
    est_started: row.estStarted,
    real_started: row.realStarted,
    from_bug: row.fromBug,
    stage: row.stage,
    plan: entityRef(row.plan, dict.plans, row.planName || row.planTitle),
    branch: row.branch,
    source: row.source,
  };
}

const FIELD_ALIASES: Readonly<Record<string, string>> = {
  pri: "priority",
  desc: "description",
  assignee: "assigned_to",
  assignedto: "assigned_to",
  name: "title",
};

export function createInvalidFieldsError(
  invalidFields: string[],
  allowedFields: readonly string[],
  scopeLabel: string,
): CliError {
  const uniqueInvalid = [...new Set(invalidFields)];
  const hints = uniqueInvalid
    .map((field) => {
      const target = FIELD_ALIASES[field.toLowerCase()];
      return target && allowedFields.includes(target) ? `${field} -> ${target}` : null;
    })
    .filter((item): item is string => item !== null);
  const hintText = hints.length ? `（可能指：${hints.join("，")}）` : "";
  return new CliError(
    "INVALID_ARGUMENT",
    `未知${scopeLabel}字段：${uniqueInvalid.join(", ")}${hintText}；可选字段：${allowedFields.join(", ")}`,
    {
      invalid_fields: uniqueInvalid,
      allowed_fields: [...allowedFields],
    },
  );
}

// 从映射结果校验字段，空列表与非空列表使用相同的字段名。
export function checkSummaryFields(fields: string[]): void {
  const shape = mapSummary(summary.parse({ id: 1 }), dictionaries.parse({}));
  const allowed = Object.keys(shape);
  const invalid = fields.filter((field) => !Object.hasOwn(shape, field));
  if (invalid.length > 0) {
    throw createInvalidFieldsError(invalid, allowed, "列表");
  }
}

// PHP 顺序数组和以 ID 为键的关联数组都存在，后者的键有时是唯一的 ID 来源。
const records = <T extends z.ZodType>(item: T) =>
  z.preprocess((value) => {
    if (value == null || value === false) return [];
    if (Array.isArray(value) || typeof value !== "object") return value;
    return Object.entries(value).map(([key, record]) =>
      record && typeof record === "object" && !Array.isArray(record)
        ? { id: key, ...record }
        : record,
    );
  }, z.array(item));

const changes = records(
  z.object({ field: phpString(), old: phpString(), new: phpString(), diff: phpString() }),
);
const actions = records(
  z.object({
    id,
    action: phpString(),
    actor: user,
    date: phpNullableDate(),
    comment: phpString(),
    history: changes,
  }),
);
const files = records(
  z.object({
    id,
    title: phpString(),
    extension: phpString(),
    size: phpIntOptional(0).pipe(z.int().nonnegative()),
  }),
);
const effort = z.object({
  id,
  account: user,
  date: phpNullableDate(),
  work: phpString(),
  consumed: phpFloat(),
  left: phpFloat(),
});
const efforts = records(effort);
const personalEfforts = records(
  effort.extend({
    objectType: phpString(),
    objectID: optionalId,
    objectTitle: phpString(),
  }),
);
const childTasks = records(
  z.object({
    id,
    name: phpString(),
    title: phpString(),
    status: phpString(),
    assignedTo: user,
    consumed: phpFloat(),
    left: phpFloat(),
  }),
);
const detail = summary.extend({
  desc: phpString(),
  spec: phpString(),
  verify: phpString(),
  steps: phpString(),
  mailto: phpStringList(),
  duplicateBug: optionalRefId,
  os: phpNullableString(),
  browser: phpNullableString(),
  children: childTasks,
  actions,
  files,
  efforts,
});
const payloadSchema = z.record(z.string(), z.unknown());

// 仅输出出错路径与原因，严禁包含服务端原始字段值。
function decode<T extends z.ZodType>(schema: T, value: unknown, prefix?: string): z.output<T> {
  const result = schema.safeParse(value);
  if (!result.success) {
    const invalidFields = result.error.issues.slice(0, 8).map((issue) => {
      const path = [...(prefix ? [prefix] : []), ...issue.path.map((part) => String(part))];
      const location = path.length > 0 ? path.join(".") : "$";
      const reason = issue.message.replace(/\s+/g, " ").trim().slice(0, 120);
      return `${location}: ${reason}`;
    });
    throw new CliError("PROTOCOL_PARSE_ERROR", "禅道响应中的字段不符合预期", {
      invalid_fields: invalidFields,
    });
  }
  return result.data;
}

function decodeItem<T extends z.ZodType<{ id: number }>>(
  schema: T,
  root: Record<string, unknown>,
  kind: string,
  expectedId?: number,
): z.output<T> {
  if (root[kind] === false || root[kind] === null) throw new CliError("NOT_FOUND");
  const item = decode(schema, root[kind], kind);
  if (expectedId !== undefined && item.id !== expectedId)
    throw new CliError("PROTOCOL_INTEGRITY_ERROR", "返回的实体编号与请求不一致");
  return item;
}

export function parseDetail(kind: EntityKind, payload: unknown, expectedId?: number): Detail {
  const root = decode(payloadSchema, payload);
  const item = decodeItem(detail, root, kind, expectedId);
  const dict = decode(dictionaries, root);
  // 顶层数组为空时回退实体内嵌集合，避免空数组覆盖真实附件、历史、工时或子任务。
  const rootActions = root.actions == null ? [] : decode(actions, root.actions, "actions");
  const entries = rootActions.length > 0 ? rootActions : item.actions;
  const rootEfforts = root.efforts == null ? [] : decode(efforts, root.efforts, "efforts");
  const logs = rootEfforts.length > 0 ? rootEfforts : item.efforts;
  const rootFiles = root.files == null ? [] : decode(files, root.files, "files");
  const attachments = rootFiles.length > 0 ? rootFiles : item.files;
  const rootChildren =
    kind === "task" && root.children != null ? decode(childTasks, root.children, "children") : [];
  const rawChildren =
    kind === "task" ? (item.children.length > 0 ? item.children : rootChildren) : [];
  const children = rawChildren.map((child) => ({
    id: child.id,
    name: child.name || child.title,
    status: child.status,
    assigned_to: userRef(child.assignedTo, dict.users),
    consumed: child.consumed,
    left: child.left,
  }));
  return {
    ...mapSummary(item, dict),
    description: item.desc,
    spec: item.spec,
    verify: item.verify,
    steps: item.steps,
    mailto: item.mailto,
    duplicate_bug: item.duplicateBug,
    os: item.os,
    browser: item.browser,
    ...(children.length > 0 ? { children } : {}),
    files: attachments,
    efforts: logs.map((log) => ({ ...log, account: userRef(log.account, dict.users) })),
    history: entries
      .map(({ actor, history, ...entry }) => ({
        ...entry,
        actor: userRef(actor, dict.users),
        changes: history,
      }))
      .sort((a, b) => (b.date ?? "").localeCompare(a.date ?? "") || b.id - a.id),
  };
}

const effortTarget = z.object({ id, efforts: efforts.optional() });

export function parseEfforts(
  kind: "task" | "bug",
  payload: unknown,
  expectedId: number,
): { items: Detail["efforts"]; total: number } {
  const root = decode(payloadSchema, payload);
  let embedded: z.output<typeof efforts> | undefined;
  if (root.objectType != null || root.objectID != null) {
    if (root.objectType !== kind || decode(id, root.objectID, "objectID") !== expectedId)
      throw new CliError("PROTOCOL_INTEGRITY_ERROR", "返回工时关联的单据与请求不一致");
  } else {
    embedded = decodeItem(effortTarget, root, kind, expectedId).efforts;
  }
  const key = kind === "task" && root.estimates != null ? "estimates" : "efforts";
  if (root[key] == null && !embedded)
    throw new CliError("CAPABILITY_UNSUPPORTED", "此单据未返回工时明细");
  const logs = decode(efforts, root[key], key);
  const users = decode(dictionary, root.users, "users");
  const items = (logs.length ? logs : (embedded ?? [])).map((log) => ({
    ...log,
    account: userRef(log.account, users),
  }));
  return { items, total: parsePager(root.pager).total ?? items.length };
}

export function parseMyEfforts(payload: unknown, expectedPage?: number) {
  const root = decode(payloadSchema, payload);
  if (!Object.hasOwn(root, "efforts"))
    throw new CliError("PROTOCOL_PARSE_ERROR", "个人工时响应缺少工时集合");
  const logs = decode(personalEfforts, root.efforts, "efforts");
  // PHP 数字键对象按编号升序枚举，需在客户端截取扫描上限前恢复 date_desc。
  if (!Array.isArray(root.efforts)) {
    logs.sort((a, b) => (b.date ?? "").localeCompare(a.date ?? "") || b.id - a.id);
  }
  const users = decode(dictionary, root.users, "users");
  return {
    items: logs.map(({ objectID, objectType, objectTitle, ...log }) => ({
      ...log,
      account: userRef(log.account, users),
      object_type: objectType,
      object_id: objectID,
      object_title: objectTitle,
    })),
    ...parsePager(root.pager, expectedPage),
  };
}

const testCase = z.object({
  id,
  title: z.string(),
  product: id,
  module: optionalId,
  story: optionalRefId,
  status: phpString(),
  type: phpString(),
  pri: phpIntOptional(),
  version: optionalId,
  precondition: phpString(),
  steps: records(
    z.object({
      id,
      parent: optionalId,
      type: phpString(),
      desc: phpString(),
      expect: phpString(),
    }),
  ),
});

export function parseCase(payload: unknown, expectedId: number) {
  const item = decodeItem(testCase, decode(payloadSchema, payload), "case", expectedId);
  return {
    id: item.id,
    title: item.title,
    product_id: item.product,
    module_id: item.module,
    story_id: item.story,
    status: item.status,
    type: item.type,
    priority: item.pri,
    version: item.version,
    precondition: item.precondition,
    steps: item.steps.map(({ id, parent, type, desc, expect }) => ({
      id,
      parent_id: parent,
      type,
      description: desc,
      expect,
    })),
  };
}

const related = records(
  z
    .object({ id, name: phpString(), title: phpString(), status: phpString() })
    .transform(({ id, name, title, status }) => ({ id, title: title || name, status })),
);
const tasksByProject = phpMapOrEmptyArray(related);

export function parseBuild(payload: unknown, expectedId: number) {
  const $ = load(decode(z.string(), payload));
  const selector = "a[data-toggle='dropdown'] .label-id";
  const mainLabel = $("#mainContent").find(selector);
  const label = mainLabel.length ? mainLabel : $(selector);
  if (label.length !== 1) throw new CliError("PROTOCOL_PARSE_ERROR", "无法唯一确定版本标题");
  const buildId = decode(id, label.text(), "build.id");
  if (buildId !== expectedId)
    throw new CliError("PROTOCOL_INTEGRITY_ERROR", "返回的版本编号与请求不一致");
  const heading = label.parent();
  heading.children().remove();
  const result = {
    id: buildId,
    name: decode(z.string().min(1), heading.text().trim(), "build.name"),
    date: null as string | null,
    description: "",
    stories: [] as z.output<typeof related>,
    bugs: [] as z.output<typeof related>,
    story_total: 0,
    bug_total: 0,
  };
  for (const row of $("#buildInfo .table-data tr")) {
    const field = $(row).find("th").text().trim();
    const cell = $(row).find("td");
    if (/^(Date|打包日期)$/i.test(field)) result.date = decode(phpNullableDate(), cell.text());
    if (/^(Description|描述)$/i.test(field)) result.description = cell.html()?.trim() ?? "";
  }
  for (const kind of ["story", "bug"] as const) {
    const list = $(`#${kind}List`);
    if (!list.length) throw new CliError("PROTOCOL_PARSE_ERROR", "版本页面缺少关联列表");
    const items = kind === "story" ? result.stories : result.bugs;
    for (const row of list.find("tbody tr")) {
      const link = $(row).find(`a[href*='/${kind}-view-']`).last();
      const match = /-view-(\d+)\.html/.exec(link.attr("href") ?? "");
      if (!match) continue;
      const classes = $(row).find(`.status-${kind}`).attr("class")?.split(/\s+/);
      const status = classes?.find(
        (name) => name.startsWith("status-") && name !== `status-${kind}`,
      );
      items.push({
        id: decode(id, match[1], kind),
        title: link.text().trim(),
        status: status?.slice(7) ?? "",
      });
    }
    const total = list.closest("form").find(".pager").attr("data-rec-total");
    result[`${kind}_total`] = decode(optionalNonNegativeInt, total) ?? items.length;
  }
  return result;
}

const references = z.object({
  story: optionalRefId,
  storyTitle: phpString(),
  fromBug: optionalRefId,
  task: optionalRefId,
  taskName: phpString(),
  toTask: optionalRefId,
  toStory: optionalRefId,
  duplicateBug: optionalRefId,
  case: optionalRefId,
  linkBug: phpStringList(),
});
const relatedTitles = phpMapOrEmptyArray(z.string());

export function parseRelated(kind: EntityKind, payload: unknown) {
  const root = decode(payloadSchema, payload);
  const item = decode(payloadSchema, root[kind], kind);
  if (kind === "story") {
    return {
      tasks: Object.values(decode(tasksByProject, item.tasks, "story.tasks")).flat(),
      stories: decode(related, item.children, "story.children"),
      bugs: decode(related, root.bugs, "bugs"),
      cases: decode(related, root.cases, "cases"),
    };
  }
  const refs = decode(references, item, kind);
  const tasks = decode(related, item.children, `${kind}.children`);
  if (kind === "task" && !tasks.length && root.children != null) {
    tasks.push(...decode(related, root.children, "children"));
  }
  const stories: z.output<typeof related> = [];
  const bugs: z.output<typeof related> = [];
  const titles = decode(relatedTitles, kind === "task" ? item.cases : item.toCases, kind);
  const cases = Object.entries(titles).map(([key, title]) => ({
    id: decode(id, key, kind),
    title,
    status: "",
  }));
  const add = (rows: z.output<typeof related>, id: number | null, title = "") => {
    if (id && !rows.some((row) => row.id === id)) rows.push({ id, title, status: "" });
  };
  add(stories, refs.story, refs.storyTitle);
  add(bugs, refs.fromBug);
  if (kind === "bug") {
    add(tasks, refs.task, refs.taskName);
    add(tasks, refs.toTask);
    add(stories, refs.toStory);
    add(bugs, refs.duplicateBug);
    for (const key of refs.linkBug) add(bugs, decode(optionalId, key, "bug.linkBug"));
    add(cases, refs.case);
  }
  return { tasks, stories, bugs, cases };
}

const summaries = records(summary);
const groupedSummaries = records(summary.extend({ children: summaries }));
const pagerSchema = z.object({
  recTotal: optionalNonNegativeInt,
  pageID: optionalId,
  recPerPage: optionalId,
  pageTotal: optionalNonNegativeInt,
});
export type PageInfo = {
  total: number | null;
  page?: number;
  pageSize?: number;
  pageCount?: number;
};

function parsePager(value: unknown, expectedPage?: number): PageInfo {
  let pager = value;
  if (typeof pager === "string") {
    try {
      pager = JSON.parse(pager);
    } catch {
      throw new CliError("PROTOCOL_PARSE_ERROR", "分页信息格式错误");
    }
  }
  if (pager == null || (Array.isArray(pager) && pager.length === 0)) return { total: null };
  const { recTotal, pageID, recPerPage, pageTotal } = decode(pagerSchema, pager, "pager");
  // 旧版会把超范围页码改成最后一页，不能将其作为新一页交给调用者。
  if (expectedPage !== undefined && pageID !== null && pageID !== expectedPage) {
    throw new CliError(
      "INVALID_ARGUMENT",
      `请求第 ${expectedPage} 页，禅道返回第 ${pageID} 页，请核对页码`,
    );
  }
  return {
    total: recTotal,
    ...(pageID !== null && { page: pageID }),
    ...(recPerPage !== null && { pageSize: recPerPage }),
    ...(pageTotal !== null && { pageCount: pageTotal }),
  };
}

const listKeys: Record<EntityKind | "case", string> = {
  task: "tasks",
  story: "stories",
  bug: "bugs",
  case: "cases",
};

export function parseList(
  kind: EntityKind | "case",
  payload: unknown,
  expectedPage?: number,
): PageInfo & { items: Summary[] } {
  const root = decode(payloadSchema, payload);
  const dict = decode(dictionaries, root);
  const key = listKeys[kind];
  if (!Object.hasOwn(root, key)) throw new CliError("PROTOCOL_PARSE_ERROR", "列表响应缺少集合字段");
  // 项目任务和产品需求先分页再把同页子项折进父项，必须展开后恢复 id_desc 顺序。
  const container = kind === "task" ? "project" : "product";
  const nested = root[container];
  const grouped =
    (kind === "task" || kind === "story") &&
    (Object.hasOwn(root, `${container}ID`) ||
      (nested != null && typeof nested === "object" && "id" in nested));
  const rows = grouped
    ? decode(groupedSummaries, root[key], key).flatMap((row) => [row, ...row.children])
    : decode(summaries, root[key], key);
  if (grouped || !Array.isArray(root[key])) rows.sort((a, b) => b.id - a.id);
  return {
    items: rows.map((row) => mapSummary(row, dict)),
    ...parsePager(root.pager, expectedPage),
  };
}

export type DirectoryItem = (EntityRef & { status?: string; product_id?: number }) | UserRef;

const directoryKeys: Record<DirectoryKind, string> = {
  product: "productStats",
  project: "projectStats",
  user: "teamMembers",
  module: "modules",
  build: "projectBuilds",
  productBuild: "builds",
};
const stats = records(z.object({ id, name: z.string(), status: phpString() }));
const members = records(z.object({ account: z.string().min(1), realname: phpString() }));
const moduleNames = phpMapOrEmptyArray(z.string());
const builds = records(z.object({ id, name: z.string(), product: id }));
const projectBuilds = phpMapOrEmptyArray(builds);

export function parseDirectory(
  kind: DirectoryKind,
  payload: unknown,
  expectedPage?: number,
): PageInfo & { items: DirectoryItem[] } {
  const root = decode(payloadSchema, payload);
  const key = directoryKeys[kind];
  if (!Object.hasOwn(root, key)) throw new CliError("PROTOCOL_PARSE_ERROR", "目录响应缺少集合字段");
  const value = root[key];
  let items: DirectoryItem[];
  switch (kind) {
    case "user":
      items = decode(members, value, key);
      break;
    case "module":
      items = Object.entries(decode(moduleNames, value, key))
        .filter(([moduleId]) => moduleId !== "0")
        .map(([moduleId, name]) => ({ id: decode(id, moduleId, key), name }));
      break;
    case "build":
    case "productBuild": {
      const rows =
        kind === "build"
          ? Object.values(decode(projectBuilds, value, key)).flat()
          : decode(builds, value, key);
      items = rows.map(({ id, name, product }) => ({ id, name, product_id: product }));
      break;
    }
    default: {
      const rows = decode(stats, value, key);
      if (!Array.isArray(value)) rows.sort((a, b) => b.id - a.id);
      return { items: rows, ...parsePager(root.pager, expectedPage) };
    }
  }
  return { items, total: items.length };
}
