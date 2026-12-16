import { type CheerioAPI, load } from "cheerio";
import { DETAIL_PAGE_SELECTOR } from "./wire.js";

export type FieldOption = {
  value: string;
  label: string;
};

export type Field = {
  name: string;
  type: string;
  required: boolean;
  disabled: boolean;
  readonly?: boolean;
  multiple: boolean;
  default_value: string | string[] | null;
  selected_values?: string[];
  raw_default_value?: string | null;
  label?: string;
  options: FieldOption[];
};

export type FormProbe = {
  fields: Field[];
  unknown_required: string[];
  form_action: string | null;
  enctype: string | null;
  has_file_input: boolean;
  hidden_fields: Record<string, string>;
};

export type FormCsrfToken = {
  name: string;
  value: string;
};

export type FormFieldOptions = {
  name: string;
  label: string;
  multiple: boolean;
  required: boolean;
  options: FieldOption[];
};

export type ParseFormOptions = {
  module?: string | undefined;
  action?: string | undefined;
  knownFields?: ReadonlySet<string> | undefined;
  preserveHiddenFields?: ReadonlySet<string> | undefined;
};

// 非敏感业务隐藏字段白名单：用于表单并发控制与实体上下文传递。
export const SAFE_HIDDEN_FIELDS: ReadonlySet<string> = new Set([
  "lastEditedDate",
  // 禅道 12.5.3 编辑任务时只用隐藏字段提交累计工时，漏传会被服务端按 0 处理。
  "consumed",
  "version",
  "uid",
  "parent",
  "project",
  "execution",
  "product",
  "status",
  "confirmed",
  "objectType",
  "objectID",
  "story",
  "storyVersion",
  "module",
  "branch",
  "fromBug",
  "mode",
]);

const SENSITIVE_FIELD_PATTERN = /password|cookie|token|csrf|sid|secret|verifyrand/i;
const CSRF_TOKEN_NAME_PATTERN = /csrf|token|verifyrand/i;
const NON_CSRF_SECRET_PATTERN = /password|cookie|sid|secret/i;

// 用内置字段识别企业版表单中需要提示的自定义必填项。
const BUILTIN_KNOWN_FIELDS: ReadonlySet<string> = new Set([
  "id",
  "uid",
  "lastEditedDate",
  "version",
  "token",
  "csrfToken",
  "csrf_token",
  "verifyRand",
  "status",
  "account",
  "objectID",
  "objectType",
  "files",
  "labels",
  "project",
  "execution",
  "product",
  "parent",
  "module",
  "branch",
  "plan",
  "story",
  "storyVersion",
  "task",
  "fromBug",
  "mode",
  "name",
  "title",
  "color",
  "type",
  "category",
  "pri",
  "severity",
  "estimate",
  "consumed",
  "currentConsumed",
  "left",
  "realStarted",
  "estStarted",
  "deadline",
  "finishedBy",
  "finishedDate",
  "canceledBy",
  "canceledDate",
  "closedBy",
  "closedReason",
  "closedDate",
  "assignedTo",
  "openedBy",
  "openedBuild",
  "resolvedBy",
  "resolution",
  "resolvedBuild",
  "resolvedDate",
  "duplicateBug",
  "buildName",
  "createBuild",
  "confirmed",
  "os",
  "browser",
  "keywords",
  "mailto",
  "desc",
  "spec",
  "verify",
  "steps",
  "comment",
  "work",
  "dates",
  "date",
  "after",
  "multiple",
  "team",
  "teamEstimate",
  "teamConsumed",
  "teamLeft",
  "ditto",
  "moduleDitto",
  "storyDitto",
  "typeDitto",
  "assignedToDitto",
  "source",
  "sourceNote",
  "reviewedBy",
  "reviewedDate",
  "needNotReview",
  "result",
  "duplicateStory",
  "childStories",
  "preVersion",
  "feedbackBy",
  "notifyEmail",
  "case",
  "caseVersion",
  "testtask",
  "oldTaskID",
  "linkBug",
]);

function resolveKnownFields(options?: ParseFormOptions): ReadonlySet<string> {
  if (!options?.knownFields || options.knownFields.size === 0) {
    return BUILTIN_KNOWN_FIELDS;
  }
  const merged = new Set<string>(BUILTIN_KNOWN_FIELDS);
  for (const field of options.knownFields) {
    merged.add(field);
  }
  return merged;
}

function isCommentFormAction(actionAttr: string | undefined): boolean {
  if (!actionAttr) return false;
  const lower = actionAttr.toLowerCase();
  return (
    /(?:^|[/?&])action[-/]comment\b/.test(lower) ||
    (/[?&]m=action\b/.test(lower) && /[?&]f=comment\b/.test(lower))
  );
}

const CONTROL_SELECTOR = "input[name],textarea[name],select[name]";

function selectTargetForm($: CheerioAPI, action?: string) {
  const forms = $("form")
    .toArray()
    .filter((form) => $(form).find(CONTROL_SELECTOR).length > 0);
  const commentForm = forms.find((node) => isCommentFormAction($(node).attr("action")));
  if (action === "comment" || action === "view") {
    return commentForm ? $(commentForm) : null;
  }
  const mainForm = forms.find((node) => $(node).is("#ajaxForm,#mainForm,.main-form"));
  const chosen =
    mainForm ??
    commentForm ??
    forms.sort(
      (a, b) => $(b).find(CONTROL_SELECTOR).length - $(a).find(CONTROL_SELECTOR).length,
    )[0];
  return chosen ? $(chosen) : null;
}

function cleanLabelText(raw: string): string {
  return raw
    .replace(/\s+/g, " ")
    .replace(/^\*+\s*|\s*\*+$/g, "")
    .trim();
}

function extractFieldLabel(
  $: CheerioAPI,
  root: ReturnType<CheerioAPI>,
  input: ReturnType<CheerioAPI>,
  id: string | undefined,
): string | undefined {
  if (id) {
    const linked = root
      .find("label[for]")
      .toArray()
      .find((el) => $(el).attr("for") === id);
    if (linked) {
      const text = cleanLabelText($(linked).text());
      if (text) return text;
    }
  }
  const parentLabel = input.closest("label");
  if (parentLabel.length > 0) {
    const cloned = parentLabel.clone();
    cloned.find("input,select,textarea,button").remove();
    const text = cleanLabelText(cloned.text());
    if (text) return text;
  }
  const prevHeader = input.closest("td").prev("th");
  if (prevHeader.length > 0) {
    const text = cleanLabelText(prevHeader.text());
    if (text) return text;
  }
  return undefined;
}

function isSensitiveName(name: string): boolean {
  return SENSITIVE_FIELD_PATTERN.test(name);
}

function isAllowedHiddenField(
  name: string,
  baseKey: string,
  preserveHiddenFields?: ReadonlySet<string>,
): boolean {
  if (isSensitiveName(name)) return false;
  return (
    SAFE_HIDDEN_FIELDS.has(name) ||
    SAFE_HIDDEN_FIELDS.has(baseKey) ||
    Boolean(preserveHiddenFields?.has(name)) ||
    Boolean(preserveHiddenFields?.has(baseKey))
  );
}

export function parseForm(html: string, options?: ParseFormOptions): FormProbe | null {
  const $ = load(html);
  const root = selectTargetForm($, options?.action);
  if (!root && options?.action === "view" && $(DETAIL_PAGE_SELECTOR).length) {
    return {
      fields: [],
      unknown_required: [],
      form_action: null,
      enctype: null,
      has_file_input: false,
      hidden_fields: {},
    };
  }
  if (!root) return null;
  const knownFields = resolveKnownFields(options);
  const fields: Field[] = [];
  const unknown = new Set<string>();
  const hiddenFields: Record<string, string> = {};

  const formAction = root.attr("action")?.trim() || null;
  const enctype = root.attr("enctype")?.trim().toLowerCase() || null;
  const hasFileInput = root
    .find("input")
    .toArray()
    .some((node) => ($(node).attr("type") ?? "").trim().toLowerCase() === "file");

  for (const node of root.find(CONTROL_SELECTOR).toArray()) {
    const input = $(node);
    const name = input.attr("name")?.trim();
    const type =
      node.tagName === "input" ? (input.attr("type") ?? "text").toLowerCase() : node.tagName;
    if (!name || ["button", "submit", "reset", "image"].includes(type)) continue;

    const disabled = input.is("[disabled]") || input.closest("fieldset[disabled]").length > 0;
    const multiple = input.is("[multiple]");
    const id = input.attr("id");
    const labelRequired =
      Boolean(id) &&
      root
        .find("label.required")
        .toArray()
        .some((el) => $(el).attr("for") === id);
    const required =
      input.is("[required],.required") ||
      labelRequired ||
      input.closest("label.required,.form-group.required,td.required").length > 0 ||
      input.closest("td").prev("th.required").length > 0;
    const key = name.split("[")[0];
    if (required && !disabled && !knownFields.has(key)) unknown.add(name);

    const fieldLabel = extractFieldLabel($, root, input, id);
    const sensitive =
      type === "password" ||
      isSensitiveName(name) ||
      (type === "hidden" && !isAllowedHiddenField(name, key, options?.preserveHiddenFields));

    let fieldOptions: FieldOption[] = [];
    let selectedValues: string[] | undefined;
    let defaultValue: string | string[] | null;
    let rawDefaultValue: string | null | undefined;

    if (node.tagName === "select") {
      const optionNodes = input
        .find("option:not([disabled])")
        .toArray()
        .filter((option) => !$(option).closest("optgroup[disabled]").length);
      fieldOptions = sensitive
        ? []
        : optionNodes.map((option) => ({
            value: $(option).attr("value") ?? $(option).text(),
            label: $(option).text().trim(),
          }));
      // 失效的已选项仍是编辑基线，但不再属于可供新选的候选项。
      const selected = input
        .find("option[selected]")
        .toArray()
        .map((option) => $(option).attr("value") ?? $(option).text());
      if (sensitive) {
        defaultValue = null;
        rawDefaultValue = null;
      } else if (multiple) {
        selectedValues = selected;
        defaultValue = selected;
      } else {
        const chosen = selected.length > 0 ? selected[0] : (fieldOptions[0]?.value ?? "");
        selectedValues = chosen !== "" || fieldOptions.length > 0 ? [chosen] : [];
        defaultValue = chosen;
        rawDefaultValue = chosen;
      }
    } else if (type === "checkbox" || type === "radio") {
      const attrVal = input.attr("value") ?? "on";
      const checked = input.is("[checked]");
      if (!sensitive) {
        fieldOptions = [{ value: attrVal, label: fieldLabel ?? attrVal }];
        selectedValues = checked ? [attrVal] : [];
      }
      if (sensitive || !checked) {
        defaultValue = null;
        rawDefaultValue = null;
      } else {
        defaultValue = attrVal;
        rawDefaultValue = attrVal;
      }
    } else if (type === "file") {
      defaultValue = null;
      rawDefaultValue = null;
    } else {
      const val = input.val();
      if (sensitive) {
        defaultValue = null;
        rawDefaultValue = null;
      } else if (Array.isArray(val)) {
        defaultValue = val;
        selectedValues = val;
      } else {
        const strVal = String(val ?? "");
        defaultValue = strVal;
        rawDefaultValue = strVal;
        if (type === "hidden" && !disabled) {
          hiddenFields[name] = strVal;
        }
      }
    }

    fields.push({
      name,
      type,
      required,
      disabled,
      ...(input.is("[readonly]") ? { readonly: true } : {}),
      multiple,
      default_value: defaultValue,
      ...(selectedValues !== undefined ? { selected_values: selectedValues } : {}),
      ...(rawDefaultValue !== undefined ? { raw_default_value: rawDefaultValue } : {}),
      ...(fieldLabel ? { label: fieldLabel } : {}),
      options: fieldOptions,
    });
  }

  return fields.length === 0
    ? null
    : {
        fields,
        unknown_required: [...unknown],
        form_action: formAction,
        enctype,
        has_file_input: hasFileInput,
        hidden_fields: hiddenFields,
      };
}

// 仅在进程内存中提取表单隐藏防伪令牌，绝不写入 FormProbe JSON 输出。
export function extractFormCsrfTokens(
  html: string,
  options?: { action?: string | undefined },
): FormCsrfToken[] {
  const $ = load(html);
  const targetForm = selectTargetForm($, options?.action);
  if (!targetForm && (options?.action === "view" || options?.action === "comment")) return [];
  const inputNodes = targetForm
    ? targetForm.find("input[name]").toArray()
    : $("input[name]").toArray();
  const tokens: FormCsrfToken[] = [];
  const seen = new Set<string>();
  for (const node of inputNodes) {
    const input = $(node);
    const type = (input.attr("type") ?? "text").trim().toLowerCase();
    if (type !== "hidden") continue;
    if (input.is("[disabled]") || input.closest("fieldset[disabled]").length > 0) continue;
    const name = input.attr("name")?.trim();
    if (!name || seen.has(name)) continue;
    if (!CSRF_TOKEN_NAME_PATTERN.test(name) || NON_CSRF_SECRET_PATTERN.test(name)) continue;
    seen.add(name);
    tokens.push({ name, value: String(input.val() ?? "") });
  }
  return tokens;
}

export function extractFormOptions(probe: FormProbe): FormFieldOptions[] {
  const result: FormFieldOptions[] = [];
  const grouped = new Map<string, FormFieldOptions>();

  for (const field of probe.fields) {
    if (isSensitiveName(field.name)) continue;
    if (field.type === "select") {
      result.push({
        name: field.name,
        label: field.label ?? field.name,
        multiple: field.multiple,
        required: field.required,
        options: field.options.map((opt) => ({ value: opt.value, label: opt.label })),
      });
      continue;
    }
    if (field.type === "radio" || field.type === "checkbox") {
      let group = grouped.get(field.name);
      if (!group) {
        group = {
          name: field.name,
          label: field.label ?? field.name,
          multiple: field.type === "checkbox",
          required: field.required,
          options: [],
        };
        grouped.set(field.name, group);
        result.push(group);
      } else if (field.required) {
        group.required = true;
      }
      for (const opt of field.options) {
        if (!group.options.some((existing) => existing.value === opt.value)) {
          group.options.push({ value: opt.value, label: opt.label });
        }
      }
    }
  }
  return result;
}

// 提取编辑提交所需的当前表单全量基线键值对（保留原始 HTML 富文本，跳过禁用/敏感/未勾选字段）。
export function extractFormBaseline(probe: FormProbe): Record<string, string | string[]> {
  const baseline: Record<string, string | string[]> = {};

  for (const field of probe.fields) {
    if (field.disabled || field.type === "file" || field.type === "password") continue;
    // 每个附件的标签由 multipart 编码时配对生成，表单里的空标签会造成错位。
    if (field.name === "labels[]") continue;
    if (field.type === "textarea" && field.readonly) continue;
    if (isSensitiveName(field.name)) continue;

    if (field.type === "radio") {
      if (typeof field.default_value === "string") {
        baseline[field.name] = field.default_value;
      }
      continue;
    }

    if (field.type === "checkbox") {
      if (typeof field.default_value === "string") {
        const existing = baseline[field.name];
        if (Array.isArray(existing)) {
          existing.push(field.default_value);
        } else if (typeof existing === "string") {
          baseline[field.name] = [existing, field.default_value];
        } else if (field.name.endsWith("[]")) {
          baseline[field.name] = [field.default_value];
        } else {
          baseline[field.name] = field.default_value;
        }
      }
      continue;
    }

    if (field.multiple) {
      baseline[field.name] = Array.isArray(field.selected_values)
        ? [...field.selected_values]
        : Array.isArray(field.default_value)
          ? [...field.default_value]
          : [];
      continue;
    }

    if (field.type === "hidden") {
      if (field.default_value !== null) {
        baseline[field.name] =
          field.raw_default_value !== undefined && field.raw_default_value !== null
            ? field.raw_default_value
            : String(field.default_value);
      }
      continue;
    }

    if (field.raw_default_value !== undefined && field.raw_default_value !== null) {
      baseline[field.name] = field.raw_default_value;
    } else if (typeof field.default_value === "string") {
      baseline[field.name] = field.default_value;
    } else if (Array.isArray(field.default_value)) {
      baseline[field.name] = [...field.default_value];
    }
  }

  for (const [key, value] of Object.entries(probe.hidden_fields)) {
    if (isSensitiveName(key)) continue;
    if (!Object.hasOwn(baseline, key)) {
      baseline[key] = value;
    }
  }

  return baseline;
}
