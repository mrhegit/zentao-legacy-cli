import { CliError, type ErrorCode, exitCodes } from "@ztcli/domain";
import { sanitize, sanitizeValue } from "@ztcli/security";

export * from "./git.js";

export const version = "1.0.0";
export type SpillResult = { path: string; lines: number; bytes: number };
export type CliMode = "read" | "write" | "dry-run";
export type Meta<M extends CliMode = "read"> = {
  command: string;
  mode: M;
  timestamp: string;
  source_url: string | null;
  inferred_from_branch: string | null;
  container?: { project_id?: number; product_id?: number; source: "cli" | "repo" };
  pagination: {
    returned: number;
    total: number | null;
    has_more: boolean;
    fetched?: number;
    complete?: boolean;
  } | null;
  budget_bytes: number;
  payload_bytes: number;
  truncated: false;
  spilled: boolean;
  spill_path: string | null;
  spill_lines: number | null;
  warnings: string[];
  session_refreshed: boolean;
  next_command: string | null;
};

export function metadata<M extends CliMode = "read">(
  command: string,
  mode: M = "read" as M,
): Meta<M> {
  return {
    command,
    mode,
    timestamp: new Date().toISOString(),
    source_url: null,
    inferred_from_branch: null,
    pagination: null,
    budget_bytes: 16384,
    payload_bytes: 0,
    truncated: false,
    spilled: false,
    spill_path: null,
    spill_lines: null,
    warnings: [],
    session_refreshed: false,
    next_command: null,
  };
}

const remedies = [
  "",
  "协议或内部异常，停止并报告错误码",
  "按帮助修正参数或改用网页表单",
  "请运行 ztcli auth login 登录",
  "请核对配置、访问权限或安全限制",
  "核对单号和实体类型",
  "只读核对最新状态",
  "检查网络或稍后重试",
  "请先只读核对服务端结果后再决定是否操作",
];

const codeRemedies: Partial<Record<ErrorCode, string>> = {
  INTERNAL_ERROR: "内部异常，停止重试并报告错误码",
  PROTOCOL_INTEGRITY_ERROR: "服务端响应摘要校验失败，请核对网络或响应完整性",
  PROTOCOL_PARSE_ERROR: "禅道响应结构与预期不符，请结合错误码排查",
  INVALID_ARGUMENT: "按 --help 修正命令参数或单号",
  EMPTY_INPUT: "输入内容为空，请补充有效输入后重试",
  VALIDATION_ERROR: "参数或字段校验未通过，请按提示修正，复杂表单可改用 ztcli draft 走网页提交",
  SKILL_TARGET_EXISTS: "目标 Skill 目录非空，确认替换同名文件时请追加 --force",
  CAPABILITY_UNSUPPORTED: "当前禅道实例不支持该功能接口，请改用对应命令或网页表单",
  AUTH_REQUIRED: "请运行 ztcli auth login 完成登录",
  SESSION_EXPIRED: "登录会话已过期，请重新运行 ztcli auth login",
  CONFIG_INVALID: "请核对 ~/.config/ztcli/config.json，首次使用请运行 ztcli auth login",
  POLICY_DENIED: "请求被配置范围或安全底线拦截，请核对 ~/.config/ztcli/config.json",
  SECURITY_CROSS_ORIGIN_REDIRECT: "检测到跨源跳转，已阻断以防会话 Cookie 泄露",
  FORBIDDEN: "当前禅道账号无权访问目标资源，请核对项目或产品权限",
  NOT_FOUND: "目标对象不存在，请核对单号和实体类型（task/story/bug）",
  STATE_CONFLICT: "目标状态或版本存在冲突，请先只读核对最新状态",
  NETWORK_ERROR: "网络请求失败或超时，只读查询可重试，写操作请先核对服务端状态",
  RATE_LIMITED: "触发限流或等待锁超时，请稍候再试",
  SERVER_ERROR: "禅道服务端返回 5xx 异常，只读查询可稍后重试",
  WRITE_RESULT_UNKNOWN: "非幂等写入结果未知，请先用 ztcli 回查服务端记录后再决定是否操作",
};

export function failure<M extends CliMode = "read">(meta: Meta<M>, cause: unknown) {
  const err =
    cause instanceof CliError ? cause : new CliError("INTERNAL_ERROR", "内部错误，已隐藏底层异常");
  const exit = exitCodes[err.code];
  const details = { ...err.details };
  let server_excerpt: string | null = null;
  if (typeof details.server_excerpt === "string") {
    server_excerpt = sanitize(details.server_excerpt);
    delete details.server_excerpt;
  }
  let remediation = codeRemedies[err.code] ?? remedies[exit];
  if (typeof details.remediation === "string" && details.remediation.trim()) {
    remediation = details.remediation;
    delete details.remediation;
  }
  const error = {
    code: err.code,
    message: err.message,
    details,
    retryable: meta.mode === "read" && exit === 7 && !meta.command.startsWith("ztcli auth"),
    requires_human: [3, 4, 8].includes(exit),
    remediation,
    server_excerpt,
  };
  return {
    exit,
    envelope: sanitizeValue({ schema_version: "1.0", ok: false, meta, data: null, error }),
  };
}

function selectSections(
  sections: { line: number; title: string }[],
  maxCount: number,
): { line: number; title: string }[] {
  if (sections.length <= maxCount) return sections;
  const imageSection = sections.findLast((s) => s.title === "图片清单" || s.title === "images");
  const head = sections.slice(0, maxCount);
  if (imageSection && !head.some((s) => s.line === imageSection.line)) {
    return [...sections.slice(0, Math.max(0, maxCount - 1)), imageSection];
  }
  return head;
}

function inferArrayEntity(command: string, items: unknown[]): string {
  if (/\bmy tasks\b/.test(command)) return "task";
  if (/\bmy stories\b/.test(command)) return "story";
  if (/\bmy bugs\b/.test(command)) return "bug";
  if (command.endsWith("file download")) return "file";
  const entity = /\b(task|bug|story|file|product|project|user|module|build|case|effort) list$/.exec(
    command,
  )?.[1];
  if (entity) return entity;
  const first = items[0] as Record<string, unknown> | undefined;
  if (first && typeof first.kind === "string" && first.kind) return first.kind;
  return "list";
}

// JSON 结构先递归净化，避免在序列化后破坏 JSON 语法。
export async function output<M extends CliMode = "read">(
  meta: Meta<M>,
  data: unknown,
  rendered: string | undefined,
  spill?: (content: string, ext: "md" | "json") => Promise<SpillResult>,
  error: ReturnType<typeof failure>["envelope"]["error"] | null = null,
) {
  const envelope = sanitizeValue({ schema_version: "1.0", ok: !error, meta, data, error });
  const m = envelope.meta;
  const text = rendered === undefined ? undefined : sanitize(rendered);
  const ext: "md" | "json" = text === undefined ? "json" : "md";
  const compactData = text === undefined ? JSON.stringify(envelope.data) : undefined;
  m.payload_bytes = Buffer.byteLength(text ?? compactData ?? "");
  for (const warning of m.warnings) process.stderr.write(`${warning}\n`);
  const serializedEnvelope = text === undefined ? JSON.stringify(envelope) : undefined;
  if (
    spill &&
    (text === undefined ? Buffer.byteLength(serializedEnvelope as string) : m.payload_bytes) >
      m.budget_bytes
  ) {
    const content = text ?? JSON.stringify(envelope.data, null, 2);
    let spilled: SpillResult;
    try {
      spilled = await spill(content, ext);
    } catch (cause) {
      if (m.mode !== "write") throw cause;
      const warning =
        "无法保存完整结果文件，已将写入结果输出到标准输出，请按编号核对，勿整批重试。";
      m.warnings.push(warning);
      process.stderr.write(`${warning}\n`);
      process.stdout.write(`${text ?? JSON.stringify(envelope)}\n`);
      return;
    }
    m.payload_bytes = Buffer.byteLength(content);
    m.spill_path = spilled.path;
    m.spill_lines = spilled.lines;
    m.spilled = true;
    if (Array.isArray(envelope.data)) {
      const entity = inferArrayEntity(m.command, envelope.data);
      envelope.data = {
        entity,
        count: envelope.data.length,
        read_hint: "按 spill_path 分段读取完整列表，行号从 1 开始",
      };
      if (Buffer.byteLength(JSON.stringify(envelope)) >= 3072) {
        m.next_command = null;
      }
    } else if (
      envelope.data &&
      typeof envelope.data === "object" &&
      "summary" in envelope.data &&
      "items" in envelope.data
    ) {
      envelope.data = {
        summary: envelope.data.summary,
        read_hint: "按 spill_path 查看每个编号的结果与错误",
      };
    } else {
      const lines = content.split("\n");
      const allSections = lines.flatMap((line, i) => {
        const title =
          text === undefined
            ? /^ {2,4}"(story|history|spec|description|steps|verify|children|images|files|efforts|raw|markdown|related|stories|bugs|evidence|story_check)":/.exec(
                line,
              )?.[1]
            : /^## (描述|需求正文|验收标准|重现步骤|子任务|最近历史|图片清单|附件|工时|本地变更依据|关联任务|关联需求|关联缺陷|关联测试用例|测试步骤)$/.exec(
                line,
              )?.[1];
        return title ? [{ line: i + 1, title }] : [];
      });
      const item = envelope.data as Record<string, unknown>;
      const rawImages = Array.isArray(item?.images)
        ? (item.images as Array<Record<string, unknown>>)
        : [];
      const summary: {
        id: unknown;
        title?: string;
        name?: string;
        story_total?: unknown;
        bug_total?: unknown;
        status: string;
        story_id: unknown;
        story_version_drift: unknown;
        sections: { line: number; title: string }[];
        images: Array<Record<string, unknown>>;
        read_hint: string;
      } = {
        id: item?.id,
        ...(m.command === "ztcli build view" &&
          typeof item?.name === "string" && {
            name: Array.from(item.name).slice(0, 80).join(""),
            story_total: item.story_total,
            bug_total: item.bug_total,
          }),
        ...(typeof item?.title === "string"
          ? { title: Array.from(item.title).slice(0, 80).join("") }
          : {}),
        status: Array.from(String(item?.status ?? ""))
          .slice(0, 32)
          .join(""),
        story_id: item?.story_id,
        story_version_drift: item?.story_version_drift,
        sections: selectSections(allSections, 8),
        images: rawImages.map((image) => ({
          anchor_id: image.anchor_id ?? null,
          downloaded: Boolean(image.downloaded),
          local_path: typeof image.local_path === "string" ? image.local_path : null,
          nearby_heading: typeof image.nearby_heading === "string" ? image.nearby_heading : "",
        })),
        read_hint: "按 spill_path 分段读取全文和图片清单，行号从 1 开始",
      };
      envelope.data = summary;
      if (Buffer.byteLength(JSON.stringify(envelope)) >= 3072) {
        summary.images = summary.images.map(({ anchor_id, downloaded, local_path }) => ({
          anchor_id,
          downloaded,
          local_path,
        }));
        summary.sections = selectSections(allSections, 4);
      }
      if (Buffer.byteLength(JSON.stringify(envelope)) >= 3072) {
        delete summary.title;
        summary.sections = selectSections(allSections, 2);
        m.next_command = null;
      }
      if (Buffer.byteLength(JSON.stringify(envelope)) >= 3072) {
        summary.images = summary.images.slice(0, 6).map(({ anchor_id, downloaded }) => ({
          anchor_id,
          downloaded,
        }));
        summary.sections = selectSections(allSections, 1);
      }
    }
    if (text !== undefined) {
      process.stderr.write(
        `内容超过 ${m.budget_bytes} 字节上限，完整内容已写入 ${m.spill_path}（共 ${m.spill_lines} 行）。\n`,
      );
    }
    process.stdout.write(`${JSON.stringify(envelope)}\n`);
  } else process.stdout.write(`${text ?? serializedEnvelope}\n`);
}
