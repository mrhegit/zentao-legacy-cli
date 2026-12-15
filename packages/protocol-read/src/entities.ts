import {
  CliError,
  type Detail,
  type EntityKind,
  type EntityRef,
  type Summary,
  type UserRef,
} from "@ztcli/domain";
import { z } from "zod";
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
const dictionaryValue = z.union([
  z.string(),
  z.object({ realname: phpString(), name: phpString() }),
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
    typeof item === "string" ? item : item && typeof item === "object" ? item.name : "";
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
  };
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
const efforts = records(
  z.object({
    id,
    account: user,
    date: phpNullableDate(),
    work: phpString(),
    consumed: phpFloat(),
    left: phpFloat(),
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

export function parseDetail(kind: EntityKind, payload: unknown, expectedId?: number): Detail {
  const root = decode(payloadSchema, payload);
  const dict = decode(dictionaries, root);
  if (root[kind] === false || root[kind] === null) throw new CliError("NOT_FOUND");
  const item = decode(detail, root[kind], kind);
  if (expectedId !== undefined && item.id !== expectedId)
    throw new CliError("PROTOCOL_INTEGRITY_ERROR", "返回的实体编号与请求不一致");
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

const summaries = records(summary);
const pagerSchema = z.object({ recTotal: phpIntOptional().pipe(z.int().nonnegative().nullable()) });
const listKeys: Record<EntityKind, string> = {
  task: "tasks",
  story: "stories",
  bug: "bugs",
};

export function parseList(
  kind: EntityKind,
  payload: unknown,
): { items: Summary[]; total: number | null } {
  const root = decode(payloadSchema, payload);
  const dict = decode(dictionaries, root);
  const key = listKeys[kind];
  if (!Object.hasOwn(root, key)) throw new CliError("PROTOCOL_PARSE_ERROR", "列表响应缺少集合字段");
  const rows = decode(summaries, root[key], key);
  let pager = root.pager;
  if (typeof pager === "string") {
    try {
      pager = JSON.parse(pager);
    } catch {
      throw new CliError("PROTOCOL_PARSE_ERROR", "分页信息格式错误");
    }
  }
  const total = pager == null ? null : decode(pagerSchema, pager, "pager").recTotal;
  return { items: rows.map((row) => mapSummary(row, dict)), total };
}
