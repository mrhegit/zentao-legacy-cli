import { CliError } from "@ztcli/domain";
import { load } from "cheerio";

type Field = {
  name: string;
  type: string;
  required: boolean;
  default_value: string | string[] | null;
  options: { value: string; label: string }[];
};
export type FormProbe = { fields: Field[]; unknown_required: string[] };

const builtins = new Set([
  "id",
  "uid",
  "lastEditedDate",
  "version",
  "token",
  "csrfToken",
  "comment",
  "assignedTo",
  "consumed",
  "left",
  "realStarted",
  "currentConsumed",
  "finishedDate",
  "work",
  "date",
  "dates",
  "resolution",
  "resolvedBuild",
  "duplicateBug",
  "resolvedDate",
  "status",
  "account",
  "objectID",
  "objectType",
]);

export type ParseFormOptions = {
  action?: string;
};

function isCommentFormAction(actionAttr: string | undefined): boolean {
  if (!actionAttr) return false;
  const lower = actionAttr.toLowerCase();
  return (
    /(?:^|[/?&])action[-/]comment\b/.test(lower) ||
    (/[?&]m=action\b/.test(lower) && /[?&]f=comment\b/.test(lower))
  );
}

export function parseForm(html: string, options?: ParseFormOptions): FormProbe | null {
  const $ = load(html);
  const controls = "input[name],textarea[name],select[name]";
  const forms = $("form")
    .toArray()
    .filter((form) => $(form).find(controls).length > 0);
  const preferCommentForm = options?.action === "comment" || options?.action === "view";
  const commentForm = forms.find((node) => isCommentFormAction($(node).attr("action")));
  const mainForm = forms.find((node) => $(node).is("#ajaxForm,#mainForm,.main-form"));
  const form =
    (preferCommentForm ? commentForm : undefined) ??
    mainForm ??
    commentForm ??
    forms.sort((a, b) => $(b).find(controls).length - $(a).find(controls).length)[0];
  if (!form) return null;
  const root = $(form);
  const fields: Field[] = [];
  const unknown = new Set<string>();
  for (const node of root.find(controls).toArray()) {
    const input = $(node);
    const name = input.attr("name")?.trim();
    const type =
      node.tagName === "input" ? (input.attr("type") ?? "text").toLowerCase() : node.tagName;
    if (!name || ["button", "submit", "reset", "image"].includes(type)) continue;
    const id = input.attr("id");
    const label =
      id &&
      root
        .find("label.required")
        .toArray()
        .some((el) => $(el).attr("for") === id);
    const required =
      input.is("[required],.required") ||
      !!label ||
      input.closest("label.required,.form-group.required,td.required").length > 0 ||
      input.closest("td").prev("th.required").length > 0;
    const key = name.split("[")[0];
    if (required && !builtins.has(key)) unknown.add(name);
    const options = input
      .find("option:not([disabled])")
      .toArray()
      .filter((option) => !$(option).closest("optgroup[disabled]").length)
      .map((option) => ({
        value: $(option).attr("value") ?? $(option).text(),
        label: $(option).text().trim(),
      }));
    // 探测只输出凭据字段的存在性，隐藏控件中的任意自定义令牌也不回传。
    const sensitive =
      type === "password" ||
      /password|cookie|token|csrf|sid|secret|verifyrand/i.test(name) ||
      (type === "hidden" && !["lastEditedDate", "version"].includes(name));
    const unchecked = ["checkbox", "radio"].includes(type) && !input.is("[checked]");
    const value = input.val();
    const defaultValue =
      sensitive || unchecked
        ? null
        : Array.isArray(value)
          ? value
          : String(value ?? options[0]?.value ?? "");
    fields.push({
      name,
      type,
      required,
      default_value: defaultValue,
      options: sensitive ? [] : options,
    });
  }
  return fields.length === 0 ? null : { fields, unknown_required: [...unknown] };
}

export function assertKnownFields(probe: FormProbe): void {
  if (probe.unknown_required.length > 0) {
    throw new CliError("UNKNOWN_REQUIRED_CUSTOM_FIELD", undefined, {
      fields: probe.unknown_required,
    });
  }
}
