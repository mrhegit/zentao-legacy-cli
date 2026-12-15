#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { failure, inferId, type Meta, version } from "@ztcli/cli-shared";
import { CliError } from "@ztcli/domain";
import { checkId, login, Reader } from "@ztcli/protocol-read";
import {
  executeWriteApply,
  executeWritePreview,
  type WriteApplyResult,
  type WriteCommandInput,
  type WritePreviewResult,
} from "@ztcli/protocol-write";
import {
  checkAutoReloginAllowed,
  clearCredential,
  clearSession,
  getCredential,
  getSession,
  hasCredential,
  loadConfig,
  loadPolicy,
  type Policy,
  recordAutoRelogin,
  sanitize,
  sanitizeValue,
  saveSession,
  untrusted,
  withSessionLock,
} from "@ztcli/security";
import { Command, CommanderError } from "commander";

const AUTO_REFRESH_NOTICE = "会话已失效，已通过系统凭据库自动刷新登录。\n";
const AUTO_REFRESH_AUTH_FAILED_REMEDIATION =
  "自动刷新登录失败，已清除系统凭据库中保存的密码以防止账号锁定，请在独立终端运行 ztcli-read auth login";
const MAX_STDIN_BYTES = 1024 * 1024;
const ACCOUNT_PATTERN = /^[^\s|=;\p{Cc}]{1,128}$/u;
const NUMBER_PATTERN = /^\d+(?:\.\d+)?$/;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

type WriteMeta = Omit<Meta, "mode" | "audit_id"> & {
  mode: "preview" | "apply";
  audit_id: string | null;
};

// 统一流分离与脱敏输出器：stdout 仅写单一 JSON 或可读文本，stderr 仅写诊断提示。
class SanitizingWriter {
  writeJson(value: unknown): void {
    const clean = sanitizeValue(value);
    process.stdout.write(`${JSON.stringify(clean)}\n`);
  }

  writeText(text: string): void {
    process.stdout.write(`${sanitize(text)}\n`);
  }

  writeRawStdout(text: string): void {
    process.stdout.write(sanitize(text));
  }

  writeStderr(text: string): void {
    const clean = sanitize(text);
    process.stderr.write(clean.endsWith("\n") ? clean : `${clean}\n`);
  }
}

const writer = new SanitizingWriter();

function createWriteMeta(command: string): WriteMeta {
  return {
    command,
    mode: "preview",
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

const meta = createWriteMeta("ztcli-write");

const program = new Command()
  .name("ztcli-write")
  .version(version)
  .description("禅道企业版 4.1.3 受限写入命令行工具（默认预演，需 --apply --if-match 提交）")
  .helpCommand(false)
  .exitOverride()
  .configureOutput({
    writeOut: (str) => writer.writeRawStdout(str),
    writeErr: () => {},
  })
  .option("-o, --output <format>", "输出格式：json 或 text", "json")
  .option("--dry-run", "仅执行预演并生成计划摘要（默认模式，退出码 9）")
  .option("--apply", "提交已预演的写操作（必须配合 --if-match 使用）")
  .option("--if-match <digest>", "预演返回的 sha256:<64位十六进制> 计划摘要");

let selected: Command | undefined;
function leaf(cmd: Command): Command {
  cmd.action(() => {
    selected = cmd;
  });
  return cmd;
}

leaf(program.command("comment [entity] [id]").description("为任务或缺陷发表评论"))
  .option("--entity <kind>", "目标实体类型：task 或 bug（位置参数别名）")
  .option("--id <id>", "目标单号（位置参数别名）")
  .option("--text <text>", "行内评论正文（与 --file / --stdin 互斥）")
  .option("--file <path>", "从 UTF-8 文件读取评论正文")
  .option("--stdin", "从标准输入管道读取 UTF-8 评论正文");

const taskGroup = program.command("task").description("受限任务流转").helpCommand(false);
leaf(taskGroup.command("start [id]").description("开始状态为 wait 的任务"))
  .option("--id <id>", "目标任务单号（位置参数别名）")
  .option("--consumed <hours>", "已消耗工时（可选，非负数）")
  .option("--left <hours>", "预计剩余工时（必填，非负数）")
  .option("--text <text>", "行内备注（与 --file / --stdin 互斥）")
  .option("--file <path>", "从 UTF-8 文件读取备注")
  .option("--stdin", "从标准输入管道读取 UTF-8 备注");

leaf(taskGroup.command("finish [id]").description("完成任务"))
  .option("--id <id>", "目标任务单号（位置参数别名）")
  .option("--current-consumed <hours>", "本次消耗工时（必填，非负数）")
  .option("--assigned-to <account>", "完成后指派人账号（可选）")
  .option("--text <text>", "行内备注（与 --file / --stdin 互斥）")
  .option("--file <path>", "从 UTF-8 文件读取备注")
  .option("--stdin", "从标准输入管道读取 UTF-8 备注");

const effortGroup = program.command("effort").description("登记日志工时").helpCommand(false);
leaf(effortGroup.command("add").description("为任务或缺陷新增工时日志"))
  .option("--task <id>", "关联任务单号（与 --bug 互斥）")
  .option("--bug <id>", "关联缺陷单号（与 --task 互斥）")
  .option("--hours <hours>", "本次消耗工时（必填，大于 0）")
  .option("--left <hours>", "剩余工时（--task 必填，--bug 可选，非负数）")
  .option("--date <YYYY-MM-DD>", "日志日期，默认今天本地日期")
  .option("--work <text>", "工作内容说明（与 --file / --stdin 互斥）")
  .option("--file <path>", "从 UTF-8 文件读取工作内容")
  .option("--stdin", "从标准输入管道读取 UTF-8 工作内容");

const bugGroup = program.command("bug").description("受限缺陷处理").helpCommand(false);
leaf(bugGroup.command("resolve [id]").description("解决状态为 active 的缺陷"))
  .option("--id <id>", "目标缺陷单号（位置参数别名）")
  .option("--resolution <enum>", "解决方案枚举（必填，如 fixed、duplicate）")
  .option("--resolved-build <value>", "解决版本（resolution=fixed 时必填，如 trunk 或版本编号）")
  .option("--duplicate-bug <id>", "重复缺陷单号（resolution=duplicate 时必填）")
  .option("--assigned-to <account>", "解决后指派人账号（可选）")
  .option("--text <text>", "行内备注（与 --file / --stdin 互斥）")
  .option("--file <path>", "从 UTF-8 文件读取备注")
  .option("--stdin", "从标准输入管道读取 UTF-8 备注");

function todayLocalDate(): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function parseNumberFlag(
  raw: unknown,
  flag: string,
  opts: { min: number; exclusive?: boolean; max?: number },
): number {
  if (raw === undefined || raw === null) {
    throw new CliError("INVALID_ARGUMENT", `缺少必填参数 ${flag}`);
  }
  const text = String(raw).trim();
  if (!NUMBER_PATTERN.test(text)) {
    throw new CliError("INVALID_ARGUMENT", `参数 ${flag} 必须为非负有效数字`);
  }
  const value = Number(text);
  const max = opts.max ?? 10_000;
  if (
    !Number.isFinite(value) ||
    (opts.exclusive ? value <= opts.min : value < opts.min) ||
    value > max
  ) {
    throw new CliError(
      "INVALID_ARGUMENT",
      `参数 ${flag} 必须${opts.exclusive ? `大于 ${opts.min}` : `大于等于 ${opts.min}`}且不超过 ${max}`,
    );
  }
  return value;
}

function parseAccountFlag(raw: unknown, flag: string): string | undefined {
  if (raw === undefined) return undefined;
  const value = String(raw).trim();
  if (!ACCOUNT_PATTERN.test(value)) {
    throw new CliError("INVALID_ARGUMENT", `参数 ${flag} 账号格式无效`);
  }
  return value;
}

function parseDateFlag(raw: unknown): string {
  if (raw === undefined) return todayLocalDate();
  const value = String(raw).trim();
  const match = DATE_PATTERN.exec(value);
  if (!match) {
    throw new CliError("INVALID_ARGUMENT", "参数 --date 必须为 YYYY-MM-DD 格式");
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() + 1 !== month ||
    parsed.getUTCDate() !== day
  ) {
    throw new CliError("INVALID_ARGUMENT", `参数 --date "${value}" 不是有效日历日期`);
  }
  return value;
}

function stripBom(text: string): string {
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

// 为预览中的确认命令提供安全参数引用，避免多行或 Shell 元字符在终端中产生意外展开。
function quoteShellArg(value: string): string {
  if (/^[A-Za-z0-9._/:+-]+$/.test(value)) return value;
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function formatInlineTextHint(inlineFlagName: "--text" | "--work", content: string): string {
  if (/[\r\n$`"']/.test(content) || content.length > 80) {
    return " --file <utf8-path>";
  }
  return ` ${inlineFlagName} '${content}'`;
}

function formatCommanderError(cause: CommanderError): string {
  const cleaned = sanitize(cause.message)
    .replace(/^error:\s*/i, "")
    .replace(/\s+/g, " ")
    .replace(/(--[a-z0-9-]+)=[^\s]+/gi, "$1=[已脱敏]")
    .trim()
    .slice(0, 160);
  return cleaned ? `命令或参数错误（${cleaned}），请查看 --help` : "命令或参数错误，请查看 --help";
}

async function readStdinUtf8(): Promise<string> {
  if (process.stdin.isTTY) {
    throw new CliError(
      "EMPTY_INPUT",
      "使用 --stdin 时必须通过管道或重定向提供标准输入，不支持在交互终端挂起等待",
    );
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > MAX_STDIN_BYTES) {
      throw new CliError("VALIDATION_ERROR", "标准输入内容超过 1 MiB 限制");
    }
    chunks.push(buf);
  }
  return stripBom(Buffer.concat(chunks, total).toString("utf8"));
}

type FreeTextResult = {
  text: string | undefined;
  sourceFlagHint: string;
};

// 统一 UTF-8 自由文本输入管道：--file、--stdin 与行内文本参数严格三选一互斥。
async function resolveFreeText(
  opts: { file?: unknown; stdin?: unknown; inline?: unknown },
  inlineFlagName: "--text" | "--work",
  required: boolean,
): Promise<FreeTextResult> {
  const hasInline = opts.inline !== undefined;
  const hasFile = opts.file !== undefined;
  const hasStdin = Boolean(opts.stdin);
  const count = Number(hasInline) + Number(hasFile) + Number(hasStdin);
  if (count > 1) {
    throw new CliError(
      "INVALID_ARGUMENT",
      `文本输入参数互斥：${inlineFlagName}、--file 与 --stdin 仅允许指定其一`,
    );
  }
  if (hasStdin) {
    const content = await readStdinUtf8();
    if (content.trim().length === 0) {
      throw new CliError("EMPTY_INPUT", "标准输入为空，请通过管道提供有效的 UTF-8 文本");
    }
    return { text: content, sourceFlagHint: " --stdin" };
  }
  if (hasFile) {
    const filePath = String(opts.file).trim();
    if (filePath.length === 0) {
      throw new CliError("INVALID_ARGUMENT", "参数 --file 不能为空路径");
    }
    let content: string;
    try {
      content = stripBom(await readFile(filePath, "utf8"));
    } catch {
      throw new CliError("INVALID_ARGUMENT", "无法读取 --file 指定的 UTF-8 文本文件");
    }
    if (content.trim().length === 0) {
      throw new CliError("EMPTY_INPUT", "输入文件内容为空，请补充有效文本后重试");
    }
    return { text: content, sourceFlagHint: ` --file ${quoteShellArg(filePath)}` };
  }
  if (hasInline) {
    const content = String(opts.inline);
    if (content.trim().length === 0) {
      throw new CliError("EMPTY_INPUT", `参数 ${inlineFlagName} 内容不能为空`);
    }
    return { text: content, sourceFlagHint: formatInlineTextHint(inlineFlagName, content) };
  }
  if (required) {
    throw new CliError(
      "EMPTY_INPUT",
      `缺少文本输入，请通过 ${inlineFlagName}、--file 或 --stdin 提供内容`,
    );
  }
  return { text: undefined, sourceFlagHint: "" };
}

function resolveEntityId(
  entity: "task" | "bug",
  positionalId: string | undefined,
  flagId: unknown,
): number {
  const flagStr = flagId === undefined ? undefined : String(flagId).trim();
  if (positionalId !== undefined && flagStr !== undefined && positionalId !== flagStr) {
    throw new CliError("INVALID_ARGUMENT", "位置单号与 --id 参数冲突，请保持一致或仅传其一");
  }
  const chosen = positionalId ?? flagStr;
  if (chosen !== undefined) {
    return checkId(chosen);
  }
  const inferred = inferId(entity);
  meta.inferred_from_branch = inferred.branch;
  return checkId(inferred.id);
}

async function getSessionSafe(origin: string) {
  try {
    return await getSession(origin);
  } catch (error) {
    if (error instanceof CliError && error.code === "SESSION_EXPIRED") return null;
    throw error;
  }
}

// 并发安全自动刷新登录：仅在读取会话或只读预检阶段使用，严禁在写 POST 超时后触发重试。
async function tryAutoRefreshSession(
  policy: Policy,
  failedSid: string | null,
): Promise<{ sid: string; refreshed: boolean }> {
  return withSessionLock(async () => {
    const latest = await getSessionSafe(policy.allowed_host);
    if (latest && latest.sid !== failedSid) {
      return { sid: latest.sid, refreshed: false };
    }
    const config = await loadConfig();
    if (!policy.session_refresh.enabled) {
      throw new CliError("SESSION_EXPIRED", "登录会话已失效，且当前策略已关闭自动刷新登录");
    }
    if (config.session_store === "tmpfs") {
      throw new CliError("SESSION_EXPIRED", "当前为 Linux tmpfs 临时会话模式，未保存密码");
    }
    const gate = await checkAutoReloginAllowed(
      policy.session_refresh.min_interval_seconds,
      policy.rate_limit.max_consecutive_auth_failures,
    );
    if (!gate.allowed) {
      if (gate.reason === "circuit_open") {
        throw new CliError("CIRCUIT_OPEN", "连续认证失败已触发熔断，暂停自动刷新登录", {
          retry_after_ms: gate.retry_after_ms,
        });
      }
      const waitSeconds = Math.max(1, Math.ceil(gate.retry_after_ms / 1000));
      throw new CliError(
        "SESSION_EXPIRED",
        `自动刷新登录处于冷却期（约 ${waitSeconds} 秒后重试）`,
        {
          reason: "cooldown",
          retry_after_ms: gate.retry_after_ms,
          remediation: `自动刷新登录处于冷却期（约 ${waitSeconds} 秒后可自动重试），也可由用户在独立终端运行 ztcli-read auth login`,
        },
      );
    }
    const cred = await getCredential(policy.allowed_host);
    if (!cred) {
      throw new CliError("SESSION_EXPIRED", "登录会话已失效且系统凭据库中未保存密码");
    }
    try {
      const sid = await login(policy, cred.account, cred.password);
      await saveSession(policy.allowed_host, cred.account, sid, { refreshed: true });
      await recordAutoRelogin();
      writer.writeStderr(AUTO_REFRESH_NOTICE);
      return { sid, refreshed: true };
    } catch (error) {
      if (error instanceof CliError && error.code === "CIRCUIT_OPEN") {
        throw error;
      }
      if (error instanceof CliError && error.code === "AUTH_REQUIRED") {
        await clearCredential(policy.allowed_host, cred.account).catch(() => {});
        await clearSession(policy.allowed_host).catch(() => {});
        await recordAutoRelogin().catch(() => {});
        throw new CliError("AUTH_REQUIRED", "自动刷新登录失败，已清除已保存密码", {
          auto_refresh_failed: true,
          credential_cleared: true,
          remediation: AUTO_REFRESH_AUTH_FAILED_REMEDIATION,
        });
      }
      await recordAutoRelogin().catch(() => {});
      throw error;
    }
  });
}

async function createWriteSession(policy: Policy): Promise<{
  reader: Reader;
  account: string;
  getSid: () => string;
  wasRefreshed: () => boolean;
}> {
  const origin = policy.allowed_host;
  const session = await getSessionSafe(origin);
  if (session) {
    let currentSid = session.sid;
    const reader = new Reader(policy, session.sid, {
      onSessionExpired: async (failedSid) => {
        const refreshed = await tryAutoRefreshSession(policy, failedSid);
        currentSid = refreshed.sid;
        return refreshed;
      },
    });
    return {
      reader,
      account: session.account,
      getSid: () => currentSid,
      wasRefreshed: () => reader.sessionRefreshed,
    };
  }
  const config = await loadConfig();
  if (
    policy.session_refresh.enabled &&
    config.session_store !== "tmpfs" &&
    (await hasCredential(origin))
  ) {
    const refreshed = await tryAutoRefreshSession(policy, null);
    const latest = await getSessionSafe(origin);
    const account = latest?.account ?? config.default_account;
    if (!account) {
      throw new CliError("AUTH_REQUIRED", "已刷新会话但无法确定当前账号，请重新登录");
    }
    return {
      reader: new Reader(policy, refreshed.sid, { alreadyRefreshed: true }),
      account,
      getSid: () => refreshed.sid,
      wasRefreshed: () => refreshed.refreshed,
    };
  }
  throw new CliError("AUTH_REQUIRED", "未找到有效登录会话，请在独立终端运行 ztcli-read auth login");
}

function renderPreviewText(preview: WritePreviewResult): string {
  const lines = [
    `[预演待确认] ${preview.action} ${preview.entity_type} #${preview.entity_id}`,
    `目标标题: ${preview.title}`,
    `提交端点: ${preview.endpoint}`,
    `计划摘要: ${preview.plan_digest}`,
    `有效期至: ${preview.expires_at}`,
  ];
  if (preview.side_effect_warnings.length > 0) {
    lines.push("副作用告警:");
    for (const warning of preview.side_effect_warnings) {
      lines.push(`- ${warning}`);
    }
  }
  lines.push(`确认提交命令: ${preview.apply_command}`);
  return lines.join("\n");
}

function renderApplyText(result: WriteApplyResult): string {
  const lines = [
    `[写入已提交] ${result.action} ${result.entity_type} #${result.entity_id}`,
    `目标标题: ${result.title}`,
    `提交端点: ${result.endpoint} (HTTP ${result.http_status})`,
    `回读核验: ${result.readback_verified ? "已验证变化" : "已回读（未检测到锚点字段变化）"}`,
    `审计编号: ${result.audit_event_id}`,
  ];
  if (result.side_effect_warnings.length > 0) {
    lines.push("副作用提示:");
    for (const warning of result.side_effect_warnings) {
      lines.push(`- ${warning}`);
    }
  }
  return lines.join("\n");
}

async function buildCommandInput(
  action: string,
  args: string[],
  opts: Record<string, unknown>,
): Promise<{ input: WriteCommandInput; applyTemplate: string }> {
  switch (action) {
    case "comment": {
      const posEntity = args[0];
      const posId = args[1];
      const flagEntity = opts.entity === undefined ? undefined : String(opts.entity).trim();
      if (posEntity !== undefined && flagEntity !== undefined && posEntity !== flagEntity) {
        throw new CliError("INVALID_ARGUMENT", "位置实体类型与 --entity 参数冲突");
      }
      const entity = posEntity ?? flagEntity;
      if (entity !== "task" && entity !== "bug") {
        throw new CliError("INVALID_ARGUMENT", "comment 仅支持 task 或 bug 实体类型");
      }
      const entityId = resolveEntityId(entity, posId, opts.id);
      const { text, sourceFlagHint } = await resolveFreeText(
        { file: opts.file, stdin: opts.stdin, inline: opts.text },
        "--text",
        true,
      );
      return {
        input: {
          action: "comment",
          entity_type: entity,
          entity_id: entityId,
          comment: text ?? "",
        },
        applyTemplate: `ztcli-write comment ${entity} ${entityId}${sourceFlagHint}`,
      };
    }
    case "task start": {
      const entityId = resolveEntityId("task", args[0], opts.id);
      const consumed =
        opts.consumed === undefined
          ? undefined
          : parseNumberFlag(opts.consumed, "--consumed", { min: 0 });
      const left = parseNumberFlag(opts.left, "--left", { min: 0 });
      const { text, sourceFlagHint } = await resolveFreeText(
        { file: opts.file, stdin: opts.stdin, inline: opts.text },
        "--text",
        false,
      );
      return {
        input: {
          action: "task.start",
          entity_type: "task",
          entity_id: entityId,
          consumed,
          left,
          comment: text,
        },
        applyTemplate:
          `ztcli-write task start ${entityId}` +
          (consumed !== undefined ? ` --consumed ${consumed}` : "") +
          ` --left ${left}${sourceFlagHint}`,
      };
    }
    case "effort add": {
      const hasTask = opts.task !== undefined;
      const hasBug = opts.bug !== undefined;
      if (hasTask === hasBug) {
        throw new CliError(
          "INVALID_ARGUMENT",
          "effort add 必须且仅能指定 --task <id> 或 --bug <id> 其一",
        );
      }
      const entityType: "task" | "bug" = hasTask ? "task" : "bug";
      const entityId = checkId(hasTask ? opts.task : opts.bug);
      const hours = parseNumberFlag(opts.hours, "--hours", { min: 0, exclusive: true });
      const left =
        entityType === "task"
          ? parseNumberFlag(opts.left, "--left", { min: 0 })
          : opts.left === undefined
            ? undefined
            : parseNumberFlag(opts.left, "--left", { min: 0 });
      const date = parseDateFlag(opts.date);
      const { text, sourceFlagHint } = await resolveFreeText(
        { file: opts.file, stdin: opts.stdin, inline: opts.work },
        "--work",
        true,
      );
      return {
        input: {
          action: "effort.add",
          entity_type: entityType,
          entity_id: entityId,
          hours,
          left,
          date,
          work: text ?? "",
        },
        applyTemplate:
          `ztcli-write effort add --${entityType} ${entityId} --hours ${hours}` +
          (left !== undefined ? ` --left ${left}` : "") +
          ` --date ${date}` +
          sourceFlagHint,
      };
    }
    case "task finish": {
      const entityId = resolveEntityId("task", args[0], opts.id);
      const currentConsumed = parseNumberFlag(opts.currentConsumed, "--current-consumed", {
        min: 0,
      });
      const assignedTo = parseAccountFlag(opts.assignedTo, "--assigned-to");
      const { text, sourceFlagHint } = await resolveFreeText(
        { file: opts.file, stdin: opts.stdin, inline: opts.text },
        "--text",
        false,
      );
      return {
        input: {
          action: "task.finish",
          entity_type: "task",
          entity_id: entityId,
          current_consumed: currentConsumed,
          assigned_to: assignedTo,
          comment: text,
        },
        applyTemplate:
          `ztcli-write task finish ${entityId} --current-consumed ${currentConsumed}` +
          (assignedTo ? ` --assigned-to ${quoteShellArg(assignedTo)}` : "") +
          sourceFlagHint,
      };
    }
    case "bug resolve": {
      const entityId = resolveEntityId("bug", args[0], opts.id);
      const resolution = opts.resolution === undefined ? "" : String(opts.resolution).trim();
      if (!resolution) {
        throw new CliError("INVALID_ARGUMENT", "缺少必填参数 --resolution");
      }
      const resolvedBuild =
        opts.resolvedBuild === undefined ? "" : String(opts.resolvedBuild).trim();
      if (resolution === "fixed" && !resolvedBuild) {
        throw new CliError(
          "INVALID_ARGUMENT",
          "当 --resolution 为 fixed 时缺少必填参数 --resolved-build",
        );
      }
      const duplicateBug = opts.duplicateBug === undefined ? undefined : checkId(opts.duplicateBug);
      const assignedTo = parseAccountFlag(opts.assignedTo, "--assigned-to");
      const { text, sourceFlagHint } = await resolveFreeText(
        { file: opts.file, stdin: opts.stdin, inline: opts.text },
        "--text",
        false,
      );
      return {
        input: {
          action: "bug.resolve",
          entity_type: "bug",
          entity_id: entityId,
          resolution,
          resolved_build: resolvedBuild || undefined,
          duplicate_bug: duplicateBug,
          assigned_to: assignedTo,
          comment: text,
        },
        applyTemplate:
          `ztcli-write bug resolve ${entityId} --resolution ${quoteShellArg(resolution)}` +
          (resolvedBuild ? ` --resolved-build ${quoteShellArg(resolvedBuild)}` : "") +
          (duplicateBug !== undefined ? ` --duplicate-bug ${duplicateBug}` : "") +
          (assignedTo ? ` --assigned-to ${quoteShellArg(assignedTo)}` : "") +
          sourceFlagHint,
      };
    }
    default:
      throw new CliError("INVALID_ARGUMENT", "未知写子命令，请查看 --help");
  }
}

async function execute(cmd: Command): Promise<void> {
  const action = (cmd.parent === program ? "" : `${cmd.parent?.name()} `) + cmd.name();
  meta.command = `ztcli-write ${action}`;
  const opts = cmd.optsWithGlobals() as Record<string, unknown>;
  const args: string[] = cmd.processedArgs.filter((item): item is string => item !== undefined);

  const outputFormat = String(opts.output ?? "json");
  if (outputFormat !== "json" && outputFormat !== "text") {
    throw new CliError("INVALID_ARGUMENT", "输出格式仅支持 json 或 text");
  }

  const isApply = Boolean(opts.apply);
  const isDryRun = Boolean(opts.dryRun);
  const ifMatch = opts.ifMatch === undefined ? undefined : String(opts.ifMatch).trim();

  if (isApply && isDryRun) {
    throw new CliError("INVALID_ARGUMENT", "--apply 与 --dry-run 不能同时指定");
  }
  if (!isApply && ifMatch !== undefined) {
    throw new CliError("INVALID_ARGUMENT", "--if-match 仅允许与 --apply 同时使用");
  }

  meta.mode = isApply ? "apply" : "preview";

  // 写端所有命令均强制执行完整 ACL 策略校验。
  const policy = await loadPolicy(undefined, { forceAclCheck: true });

  if (isApply && !ifMatch) {
    throw new CliError(
      "IF_MATCH_REQUIRED",
      "提交写操作必须提供预演返回的 --if-match <sha256:64位十六进制>",
    );
  }

  const { input, applyTemplate } = await buildCommandInput(action, args, opts);
  const { reader, account, getSid, wasRefreshed } = await createWriteSession(policy);

  try {
    if (!isApply) {
      const preview = await executeWritePreview(policy, account, reader, input, applyTemplate);
      const wrappedPreview: WritePreviewResult = {
        ...preview,
        title: untrusted(
          preview.title,
          preview.entity_type,
          preview.entity_id,
          policy.allowed_host,
        ),
      };
      meta.source_url = `${policy.allowed_host}${preview.endpoint}`;
      meta.next_command = preview.apply_command;
      meta.session_refreshed = wasRefreshed();
      meta.warnings.push(...preview.side_effect_warnings);
      for (const warning of meta.warnings) {
        writer.writeStderr(`告警: ${warning}`);
      }
      const content = JSON.stringify(wrappedPreview);
      meta.payload_bytes = Buffer.byteLength(content, "utf8");
      if (outputFormat === "text") {
        writer.writeText(renderPreviewText(wrappedPreview));
      } else {
        writer.writeJson({
          schema_version: "1.0",
          ok: true,
          meta,
          data: wrappedPreview,
          error: null,
        });
      }
      // 预演模式固定返回退出码 9，防止自动化脚本将预览误判为已完成提交。
      process.exitCode = 9;
      return;
    }

    const result = await executeWriteApply(
      policy,
      account,
      getSid,
      reader,
      input,
      ifMatch as string,
    );
    const wrappedResult: WriteApplyResult = {
      ...result,
      title: untrusted(result.title, result.entity_type, result.entity_id, policy.allowed_host),
    };
    meta.source_url = `${policy.allowed_host}${result.endpoint}`;
    meta.audit_id = result.audit_event_id;
    meta.session_refreshed = wasRefreshed();
    meta.warnings.push(...result.side_effect_warnings);
    for (const warning of meta.warnings) {
      writer.writeStderr(`提示: ${warning}`);
    }
    const content = JSON.stringify(wrappedResult);
    meta.payload_bytes = Buffer.byteLength(content, "utf8");
    if (outputFormat === "text") {
      writer.writeText(renderApplyText(wrappedResult));
    } else {
      writer.writeJson({
        schema_version: "1.0",
        ok: true,
        meta,
        data: wrappedResult,
        error: null,
      });
    }
    process.exitCode = 0;
  } finally {
    await (reader as { close?: () => Promise<void> }).close?.();
  }
}

try {
  program.parse(process.argv);
  if (!selected) {
    throw new CliError("INVALID_ARGUMENT", "请指定写子命令，可查看 --help");
  }
  await execute(selected);
} catch (cause) {
  if (!(cause instanceof CommanderError && cause.exitCode === 0)) {
    const cliError =
      cause instanceof CommanderError
        ? new CliError("INVALID_ARGUMENT", formatCommanderError(cause))
        : cause;
    const { exit, envelope } = failure(meta as unknown as Meta, cliError);
    // 写端任何失败（含 5xx/429 与 WRITE_RESULT_UNKNOWN）均严禁标注 retryable=true。
    const details = envelope.error.details as Record<string, unknown>;
    if (typeof details.retryable === "boolean") {
      delete details.retryable;
    }
    if (typeof details.requires_human === "boolean") {
      envelope.error.requires_human = details.requires_human;
      delete details.requires_human;
    }
    envelope.error.retryable = false;
    if (exit === 8) {
      envelope.error.requires_human = true;
    }
    process.exitCode = exit;
    writer.writeJson(envelope);
  }
}
