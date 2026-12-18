import { CliError, checkId, type EntityKind } from "@ztcli/domain";
import { getBasePath, getBaseUrlOrigin, normalizeBaseUrl, stripBasePath } from "@ztcli/security";

export function isHttpUrlInput(input: string): boolean {
  return /^https?:\/\//i.test(input.trim());
}

export type ParsedZenTaoItemUrl = {
  kind: EntityKind;
  id: number;
};

const VIEW_PATH_PATTERN = /^\/(task|bug|story)-view-([1-9]\d{0,9})\.(?:html|json)$/i;

function getSearchParamCaseInsensitive(params: URLSearchParams, name: string): string | null {
  const lower = name.toLowerCase();
  for (const [key, value] of params.entries()) {
    if (key.toLowerCase() === lower) return value;
  }
  return null;
}

export function parseZenTaoItemUrl(input: string, baseUrl: string): ParsedZenTaoItemUrl {
  const trimmed = input.trim();
  const parsed = URL.parse(trimmed);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    throw new CliError(
      "INVALID_ARGUMENT",
      "请输入完整的禅道详情链接（http:// 或 https://），如 /task-view-1001.html 或 ?m=task&f=view&taskID=1001",
    );
  }
  if (parsed.username || parsed.password) {
    throw new CliError("POLICY_DENIED", "禁止使用包含内嵌凭据的禅道链接");
  }

  const normalizedBase = normalizeBaseUrl(baseUrl);
  const expectedOrigin = getBaseUrlOrigin(normalizedBase);
  const expectedBasePath = getBasePath(normalizedBase);
  const pathMatchesBase =
    !expectedBasePath ||
    parsed.pathname === expectedBasePath ||
    parsed.pathname.startsWith(`${expectedBasePath}/`);
  if (parsed.origin !== expectedOrigin || !pathMatchesBase) {
    throw new CliError(
      "POLICY_DENIED",
      `链接站点与当前配置的 base_url（${normalizedBase}）不一致，已拒绝跨站请求`,
    );
  }

  const relPath = stripBasePath(parsed.pathname, normalizedBase);
  const pathMatch = VIEW_PATH_PATTERN.exec(relPath);
  if (pathMatch) {
    return {
      kind: pathMatch[1].toLowerCase() as EntityKind,
      id: checkId(pathMatch[2]),
    };
  }

  const lowerRelPath = relPath.toLowerCase();
  if (lowerRelPath === "/" || lowerRelPath === "/index.php") {
    const moduleName = getSearchParamCaseInsensitive(parsed.searchParams, "m")?.toLowerCase();
    const methodName = getSearchParamCaseInsensitive(parsed.searchParams, "f")?.toLowerCase();
    if (
      (moduleName === "task" || moduleName === "bug" || moduleName === "story") &&
      methodName === "view"
    ) {
      const rawId =
        getSearchParamCaseInsensitive(parsed.searchParams, `${moduleName}ID`) ??
        getSearchParamCaseInsensitive(parsed.searchParams, "id");
      if (rawId !== null) {
        return {
          kind: moduleName,
          id: checkId(rawId),
        };
      }
    }
  }

  throw new CliError(
    "INVALID_ARGUMENT",
    "无法从该链接识别禅道任务、缺陷或需求详情，仅支持 task/bug/story 的 view 链接",
  );
}

export function resolveEntityViewTarget(
  input: string,
  expectedKind: EntityKind,
  baseUrl: string,
): number {
  if (!isHttpUrlInput(input)) {
    return checkId(input);
  }
  const parsed = parseZenTaoItemUrl(input, baseUrl);
  if (parsed.kind !== expectedKind) {
    throw new CliError(
      "INVALID_ARGUMENT",
      `链接指向 ${parsed.kind} #${parsed.id}，与当前命令 ${expectedKind} view 不匹配；请改用 ztcli ${parsed.kind} view ${parsed.id} 或 ztcli view <url>`,
    );
  }
  return parsed.id;
}
