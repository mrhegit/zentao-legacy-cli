import { CliError, type ErrorCode, exitCodes } from "@ztcli/domain";
import { sanitize, sanitizeValue, untrusted } from "@ztcli/security";

export * from "./git.js";

export const version = "1.0.0";
export type ExitCode = 0 | (typeof exitCodes)[keyof typeof exitCodes] | 9;
export type SpillResult = { path: string; lines: number; bytes: number };
export type Meta = {
  command: string;
  mode: "read";
  timestamp: string;
  source_url: string | null;
  inferred_from_branch: string | null;
  pagination: { returned: number; total: number | null; has_more: boolean } | null;
  budget_bytes: number;
  payload_bytes: number;
  truncated: false;
  spilled: boolean;
  spill_path: string | null;
  spill_lines: number | null;
  warnings: string[];
  session_refreshed: boolean;
  next_command: string | null;
  audit_id: null;
};
export function metadata(command: string): Meta {
  return {
    command,
    mode: "read",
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
    audit_id: null,
  };
}
const remedies = [
  "",
  "协议或内部异常，停止并报告错误码",
  "按帮助修正参数或改用网页表单",
  "请用户在独立终端运行 ztcli-read auth login",
  "请人工核对策略、访问权限和缓存忽略规则，禁止绕过",
  "核对单号和实体类型",
  "只读核对最新状态",
  "检查网络或等待限流解除，只有允许重试时才可再查一次",
  "禁止重试，请先只读核对并交由人工判断",
];
// 按细粒度错误码提供确定性自愈提示，避免用退出码兜底文案误导 Agent。
const codeRemedies: Partial<Record<ErrorCode, string>> = {
  INTERNAL_ERROR: "内部异常，停止重试并报告错误码",
  PROTOCOL_INTEGRITY_ERROR: "服务端响应摘要校验失败，停止并核对网络或响应完整性，禁止跳过校验",
  PROTOCOL_PARSE_ERROR: "禅道响应结构与预期不符，停止并结合错误码排查",
  INVALID_ARGUMENT: "按 --help 修正命令参数或单号",
  EMPTY_INPUT: "输入内容为空，请补充有效输入后重试",
  VALIDATION_ERROR:
    "参数或字段校验未通过，请按提示修正，复杂表单可改用 ztcli-read draft 走网页提交",
  IF_MATCH_REQUIRED: "写操作必须先预演获取摘要，并按预演指引附带执行确认与摘要核对参数提交",
  CONFIG_FORBIDDEN_KEY:
    "请检查仓库根 .ztcli.json，仅允许保留 default_project、default_product、branch_patterns",
  SKILL_TARGET_EXISTS:
    "目标 Skill 目录非空；请核对路径，确认需替换同名文件时由人工显式追加 --force",
  UNKNOWN_REQUIRED_CUSTOM_FIELD:
    "检测到企业版未知必填自定义字段，请改用 ztcli-read draft 走网页补全",
  AUTH_REQUIRED: "请用户在独立终端运行 ztcli-read auth login 完成交互登录",
  SESSION_EXPIRED: "登录会话已过期，请用户在独立终端重新运行 ztcli-read auth login",
  POLICY_INVALID:
    "请人工核对 ~/.config/ztcli/policy.json 的内容、属主与只读权限，首次使用请运行 ztcli-read auth login",
  POLICY_DENIED: "请求被本地安全策略或范围限制拦截，禁止绕过，请如实向用户说明原因",
  DLP_BLOCKED: "内容命中出站敏感信息拦截规则，请人工核查并移除凭据或大段源码",
  SECURITY_CROSS_ORIGIN_REDIRECT: "检测到跨源跳转或非同源资源，已安全阻断，禁止绕过",
  GITIGNORE_MISSING:
    "目标路径位于 Git 仓库内且未被忽略；请由用户核对并将 .zt-cache/ 等目标路径加入 .gitignore，或写入仓库本地 .git/info/exclude（不修改团队共享 .gitignore）后重试，勿擅自修改规则",
  FORBIDDEN: "当前禅道账号无权访问目标资源，请核对项目或产品权限",
  NOT_FOUND: "目标对象不存在，请核对单号和实体类型（task/story/bug）",
  STATE_CONFLICT: "目标状态或版本存在冲突，请先只读核对最新状态",
  IF_MATCH_MISMATCH: "服务端对象已发生变化，请重新只读查询并重新预演",
  PLAN_EXPIRED: "预演计划已过期，请重新预演并请人工确认",
  NETWORK_ERROR: "网络请求失败或超时，仅只读查询且 retryable 为真时可重试一次",
  RATE_LIMITED: "触发限流，请稍候片刻后再试",
  CIRCUIT_OPEN: "连续失败已触发熔断，请暂停请求并在冷却后通过 ztcli-read doctor 排查",
  SERVER_ERROR: "禅道服务端返回 5xx 异常，仅只读查询且 retryable 为真时可重试一次",
  WRITE_RESULT_UNKNOWN:
    "非幂等写入结果未知，严禁自动重试；请先用 ztcli-read 回查服务端记录并交由人工裁决",
};

export function failure(meta: Meta, cause: unknown) {
  const err =
    cause instanceof CliError ? cause : new CliError("INTERNAL_ERROR", "内部错误，已隐藏底层异常");
  const exit = exitCodes[err.code];
  const details = { ...err.details };
  let server_excerpt: string | null = null;
  if (typeof details.server_excerpt === "string") {
    server_excerpt = untrusted(
      details.server_excerpt,
      "error",
      0,
      meta.source_url ? new URL(meta.source_url).origin : "",
    );
    delete details.server_excerpt;
  }
  let remediation = codeRemedies[err.code] ?? remedies[exit];
  if (typeof details.file === "string" && details.file.includes("runtime-state.json")) {
    remediation = `本地限流与熔断状态文件（${details.file}）损坏或格式异常，请人工核对并在冷却期外手动清理损坏文件后重试，无需修改 policy.json`;
  } else if (typeof details.file === "string" && details.file.includes("write-rate.json")) {
    remediation = `本地写频控状态文件（${details.file}）损坏或格式异常，请人工核对并在确认无异常后手动清理损坏文件再重试，无需修改 policy.json`;
  } else if (typeof details.remediation === "string" && details.remediation.trim()) {
    remediation = details.remediation;
    delete details.remediation;
  }
  const error = {
    code: err.code,
    message: err.message,
    details,
    retryable:
      meta.mode === "read" &&
      exit === 7 &&
      err.code !== "CIRCUIT_OPEN" &&
      !meta.command.startsWith("ztcli-read auth"),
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
  if (/\bfile list\b/.test(command)) return "file";
  const first = items[0] as Record<string, unknown> | undefined;
  if (first && typeof first.kind === "string" && first.kind) return first.kind;
  return "list";
}

// JSON 的结构先递归净化；不得在序列化后的文本上替换引号等 JSON 语法。
export async function output(
  meta: Meta,
  data: unknown,
  rendered: string | undefined,
  spill?: (content: string, ext: "md" | "json") => Promise<SpillResult>,
) {
  const envelope = sanitizeValue({ schema_version: "1.0", ok: true, meta, data, error: null });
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
    // 仅确认需要溢出写盘时才格式化多行 JSON，避免常态输出重复序列化开销。
    const content = text ?? JSON.stringify(envelope.data, null, 2);
    m.payload_bytes = Buffer.byteLength(content);
    const spilled = await spill(content, ext);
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
    } else {
      const lines = content.split("\n");
      // 目录只收录工具自己的标题。正文中的伪造 Markdown 标题不能跳出不可信边界。
      const allSections = lines.flatMap((line, i) => {
        const title =
          text === undefined
            ? /^ {2,4}"(story|history|spec|description|steps|verify|children|images|files|efforts|raw|markdown)":/.exec(
                line,
              )?.[1]
            : /^## (描述|需求正文|验收标准|重现步骤|子任务|最近历史|图片清单|附件|工时|本地变更依据)$/.exec(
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
        status: string;
        story_id: unknown;
        story_version_drift: unknown;
        sections: { line: number; title: string }[];
        images: Array<Record<string, unknown>>;
        read_hint: string;
      } = {
        id: item?.id,
        ...(typeof item?.title === "string"
          ? {
              title: item.title.replace(
                /^(<untrusted_zentao_data [^>]+>)([\s\S]*)(<\/untrusted_zentao_data>)$/,
                (_, open, body, close) => open + Array.from(body).slice(0, 80).join("") + close,
              ),
            }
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
      // 超出 3 KiB 摘要预算时逐级优雅裁切次要目录，始终保底 spill_path 与图片线索而不抛错。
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
