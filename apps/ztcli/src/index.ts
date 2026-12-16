#!/usr/bin/env node
import {
  type CliMode,
  failure,
  inferId,
  type Meta,
  metadata,
  output,
  repoConfig,
  version,
} from "@ztcli/cli-shared";
import { CliError, storyVersionDrift } from "@ztcli/domain";
import { cacheDirectory, checkId, parseDetail, Reader, spillText } from "@ztcli/protocol-read";
import { executeWrite } from "@ztcli/protocol-write";
import {
  buildSiteUrl,
  clearAutoReloginCooldown,
  clearSession,
  getBaseUrlOrigin,
  getSession,
  hasCredential,
  loadConfig,
  sanitize,
  withSessionLock,
} from "@ztcli/security";
import { Command, CommanderError } from "commander";
import { canAutoRelogin, clearLoginCredential, createReader, handleAuthLogin } from "./auth.js";
import {
  resolveOutputFormat,
  resolveWriteOutputFormat,
  setConfigValue,
  showConfig,
  VALID_OUTPUT_FORMATS,
  VALID_WRITE_OUTPUT_FORMATS,
} from "./config-cmd.js";
import {
  handleKeepAlive,
  keepAliveStatus,
  recordActivity,
  runKeepAlive,
  stopKeepAlive,
} from "./keep-alive.js";
import { draft, exportSkill, inspectBundledSkill, scanInstalledSkills } from "./local.js";
import { checkPositiveInt, parseReadOptions, query } from "./read.js";
import {
  registerWriteCommands,
  renderWriteText,
  type WriteInputBuilder,
  type WriteMeta,
} from "./write/index.js";

let activeMeta: Meta<CliMode> = metadata("ztcli", "read");
let handled = false;

const program = new Command()
  .name("ztcli")
  .version(version)
  .description("禅道企业版 4.1.3 及对应开源版 12.5.x 读写合一命令行工具")
  .helpCommand(false)
  .exitOverride()
  .configureOutput({ writeErr: () => {} })
  .option("-o, --output <format>", "json、md、table、text 或 raw-json")
  .option("--no-refresh", "本次命令只使用现有会话，禁止自动重新登录")
  .option("--no-keep-alive", "本次业务命令不启动后台保活，也不延长空闲期限")
  .option("--dry-run", "仅适用于业务写命令，预检时不提交业务表单或上传文件");

function bindRead(cmd: Command) {
  cmd.action(async () => {
    handled = true;
    await executeRead(cmd);
  });
  return cmd;
}

const auth = program.command("auth").description("管理登录会话与凭据").helpCommand(false);
bindRead(auth.command("login").description("登录并保存会话"))
  .option("--url <base_url>", "禅道地址（支持 http/https 与可选子路径，首次或切换站点时指定）")
  .option("--account <account>", "登录账号（交互模式可留空后提示输入）")
  .option("--password-stdin", "从标准输入读取密码（用于无交互终端或脚本环境，禁明文命令行参数）")
  .option("--no-save-password", "仅保存会话，不在系统凭据库保存密码");
bindRead(auth.command("status").description("查看本地会话与自动重新登录状态"));
bindRead(auth.command("check").description("在线检查会话，加 --no-refresh 禁止自动重新登录"));
const keepAlive = auth
  .command("keep-alive")
  .description("管理当前会话的保活进程")
  .helpCommand(false);
bindRead(keepAlive.command("start").description("开启并启动后台保活"))
  .option("--foreground", "仅在前台诊断，不更改后台开关")
  .option("--duration <time>", "前台持续时长，1m 至 24h，默认按空闲期限退出")
  .option("--interval <time>", "前台检查间隔，1m 至 30m，默认 8m")
  .option("--non-interactive", "允许非交互前台诊断，须指定 --duration");
bindRead(keepAlive.command("stop").description("关闭自动保活并请求当前进程停止"));
bindRead(auth.command("logout").description("退出登录并清理本地会话与凭据"));

const configCmd = program.command("config").description("查看或修改本地配置").helpCommand(false);
bindRead(configCmd.command("show").description("查看 ~/.config/ztcli/config.json 当前配置"));
bindRead(configCmd.command("set <key> <value>").description("设置配置项（如 allow_write false）"));

bindRead(program.command("doctor").description("检查配置、会话与版本"));

function bindPagedList(cmd: Command) {
  if (cmd.parent?.name() !== "effort") {
    cmd
      .option("--keyword <text>", "按名称或标题包含关键词筛选，忽略大小写")
      .option("--status <value>", "按状态筛选");
  }
  return bindRead(cmd)
    .option("--page <number>", "页码，默认 1，与 --all 互斥")
    .option("--limit <number>", "每页条数，默认 20，--all 时默认 100，最高 100")
    .option("--all", "从首页自动翻页，按编号去重")
    .option("--max-items <number>", "仅配合 --all，限制筛选前的原始记录数，默认 500")
    .option("--max-stdout-bytes <n>", "默认 16384，最高 1048576");
}

function bindList(cmd: Command) {
  if (cmd.parent?.name() !== "case") cmd.option("--assigned-to <account>", "按指派人账号筛选");
  return bindPagedList(cmd)
    .option("--date-field <field>", "日期依据，opened 为创建日期（默认），edited 为最后编辑日期")
    .option("--since <date>", "日期起点（YYYY-MM-DD，含当日）")
    .option("--until <date>", "日期终点（YYYY-MM-DD，含当日）")
    .option("--fields <list>", "仅返回指定字段（以逗号分隔的 snake_case）");
}

const my = program.command("my").description("我的任务、需求与缺陷").helpCommand(false);
bindList(my.command("tasks").description("查询我的任务"))
  .option("--role <role>", "按角色筛选：assignedTo、openedBy 或 finishedBy，默认 assignedTo")
  .option("--project <id>", "按项目 ID 筛选");
bindList(my.command("stories").description("查询我的需求"))
  .option("--role <role>", "按角色筛选：assignedTo 或 openedBy，默认 assignedTo")
  .option("--product <id>", "按产品 ID 筛选");
bindList(my.command("bugs").description("查询我的缺陷"))
  .option("--role <role>", "按角色筛选：assignedTo、openedBy 或 resolvedBy，默认 assignedTo")
  .option("--project <id>", "按项目 ID 筛选")
  .option("--product <id>", "按产品 ID 筛选");

for (const [kind, label] of [
  ["product", "产品"],
  ["project", "项目"],
  ["user", "项目成员"],
  ["module", "产品模块"],
  ["build", "项目版本"],
]) {
  const group = program.command(kind).description(`查询${label}`).helpCommand(false);
  const list = group.command("list").description(`列出可见的${label}`);
  if (kind === "project" || kind === "product") {
    bindPagedList(list);
    continue;
  }
  bindRead(list).option("--max-stdout-bytes <n>", "默认 16384，最高 1048576");
  if (kind === "user" || kind === "build") {
    list.option("--project <id>", "项目 ID，默认读取仓库 default_project");
  }
  if (kind === "module") list.option("--product <id>", "产品 ID，默认读取仓库 default_product");
  if (kind === "user") list.option("--keyword <text>", "按成员账号或姓名筛选，忽略大小写");
  if (kind === "build") {
    list.option(
      "--product <id>",
      "与 --project 互斥，仓库未配 default_project 时默认读取 default_product",
    );
    bindRead(group.command("view <id>").description("查看版本与关联需求、缺陷")).option(
      "--max-stdout-bytes <n>",
      "默认 16384，最高 1048576",
    );
  }
}

const caseGroup = program.command("case").description("查询测试用例").helpCommand(false);
bindList(caseGroup.command("list").description("查询产品下的测试用例")).option(
  "--product <id>",
  "产品 ID，默认读取仓库 default_product",
);
bindRead(caseGroup.command("view <id>").description("查看测试步骤和预期结果")).option(
  "--max-stdout-bytes <n>",
  "默认 16384，最高 1048576",
);

function registerEntityReadCommands(group: Command, name: "task" | "story" | "bug") {
  const list = bindList(
    group
      .command("list")
      .description(
        name === "task"
          ? "查询项目下的任务"
          : name === "story"
            ? "查询产品下的需求"
            : "查询产品下的缺陷",
      ),
  );
  if (name === "task") list.option("--project <id>", "项目 ID，默认读取仓库 default_project");
  else list.option("--product <id>", "产品 ID，默认读取仓库 default_product");
  const view = bindRead(
    group.command("view [id...]").description("查看单据详情，每次最多指定 100 个不同编号"),
  )
    .option(
      "--brief",
      `仅输出主要字段，不含正文和历史，与 --fields${name === "story" ? "" : "、--full"} 互斥`,
    )
    .option("--related", "附加一层关联单据，与 --fields 合用时需包含 related")
    .option(
      "--fields <list>",
      "仅输出指定的顶层字段，以逗号分隔的 snake_case" +
        (name === "story" ? "" : "，选择 story 或 story_version_drift 会联查需求"),
    )
    .option("--images", "下载同源图片，指定 --fields 时需包含 images")
    .option("--image-dir <dir>", "图片与溢出缓存目录")
    .option("--history-limit <n>", "默认 5，可设为 0")
    .option("--max-stdout-bytes <n>", "默认 16384，最高 1048576");
  if (name !== "story") view.option("--full", "查看完整内容，任务与缺陷联查关联需求");
  bindRead(group.command("history [id]").description("分页查看历史记录"))
    .option("--images", "下载同源图片")
    .option("--image-dir <dir>", "图片与溢出缓存目录")
    .option("--offset <n>", "起始偏移量，默认 0")
    .option("--limit <n>", "返回条数，默认 20，最高 100")
    .option("--max-stdout-bytes <n>", "默认 16384，最高 1048576");
}

const taskGroup = program.command("task").description("任务查询与操作").helpCommand(false);
registerEntityReadCommands(taskGroup, "task");

const storyGroup = program.command("story").description("需求查询与操作").helpCommand(false);
registerEntityReadCommands(storyGroup, "story");

const bugGroup = program.command("bug").description("缺陷查询与操作").helpCommand(false);
registerEntityReadCommands(bugGroup, "bug");

const fileGroup = program.command("file").description("附件清单、下载与上传").helpCommand(false);
bindRead(fileGroup.command("list <entity> <id>").description("列出实体附件清单"));
bindRead(
  fileGroup.command("download [file_id]").description("按附件编号下载，或下载一张单据的全部附件"),
)
  .option("--task <id>", "任务编号，配合 --all")
  .option("--bug <id>", "缺陷编号，配合 --all")
  .option("--story <id>", "需求编号，配合 --all")
  .option("--all", "需指定 --task、--bug、--story 之一，不能再指定附件编号")
  .option("--out <dir>", "输出目录（默认保存到临时缓存目录）");

const drafts = program
  .command("draft")
  .description("生成 Markdown 草稿和网页链接")
  .helpCommand(false);
const draftDescriptions: Record<string, string> = {
  bug: "生成新建缺陷结构化草稿与网页链接",
  task: "生成新建任务结构化草稿与网页链接",
  story: "生成需求新建、变更或评审草稿与网页链接",
  subtasks: "生成批量子任务拆分草稿模板与网页链接",
  effort: "结合本地 Git 变更生成工时草稿",
  resolve: "结合本地 Git 变更生成缺陷解决草稿",
};
for (const kind of ["bug", "task", "story", "subtasks", "effort", "resolve"]) {
  const cmd = bindRead(drafts.command(kind).description(draftDescriptions[kind]))
    .option("--title <text>", "草稿标题（仅允许单行）")
    .option("--out <file>", "输出 Markdown 文件路径")
    .option("--open", "打开网页供人工核对");
  if (kind === "bug") {
    cmd
      .option("--product <id>", "所属产品 ID")
      .option("--project <id>", "所属项目 ID")
      .option("--module <id>", "所属模块 ID")
      .option("--story <id>", "关联需求 ID")
      .option("--task <id>", "关联任务 ID")
      .option("--build <value>", "影响版本（默认取仓库配置或 trunk）")
      .option("--severity <n>", "严重程度（1 至 4）")
      .option("--pri <n>", "优先级（1 至 4）")
      .option("--type <value>", "缺陷类型（如 codeerror）")
      .option("--assigned-to <account>", "指派人账号");
  }
  if (kind === "task") {
    cmd
      .option("--project <id>", "所属项目 ID")
      .option("--story <id>", "关联需求 ID")
      .option("--module <id>", "所属模块 ID")
      .option("--type <value>", "任务类型（如 devel、test、design）")
      .option("--pri <n>", "优先级（1 至 4）")
      .option("--estimate <hours>", "预计工时（小时）")
      .option("--deadline <date>", "截止日期（YYYY-MM-DD）")
      .option("--assigned-to <account>", "指派人账号");
  }
  if (kind === "story") {
    cmd
      .option("--product <id>", "所属产品 ID")
      .option("--module <id>", "所属模块 ID")
      .option("--id <id>", "变更已有需求")
      .option("--review", "评审已有需求")
      .option("--pri <n>", "优先级（1 至 4）")
      .option("--estimate <hours>", "预计工时（小时）");
  }
  if (kind === "subtasks") {
    cmd
      .option("--project <id>", "所属项目 ID")
      .option("--parent <id>", "父任务 ID")
      .option("--story <id>", "关联需求 ID")
      .option("--module <id>", "所属模块 ID")
      .option("--type <value>", "默认子任务类型（如 devel）");
  }
  if (kind === "effort" || kind === "resolve") {
    cmd
      .option("--since <date>", "仅纳入指定日期或相对时间后的提交（如 2026-01-01 或 7 days ago）")
      .option("--base <revision>", "Git 基线引用（统计 <base>..HEAD，与 --since 互斥）")
      .option("--check-story", "联网核对关联需求版本，将核对结果写入草稿")
      .option("--id <id>", "目标单号（未传时尝试从当前 Git 分支推断）");
  }
}

bindRead(program.command("probe <module> <action> [id]").description("只读探测表单字段与可选枚举"))
  .option("--entity <kind>", "effort 表单关联实体：task 或 bug（默认 task）")
  .option("--project <id>", "所属项目 ID（用于 task create/batchCreate/assignTo 等表单）")
  .option("--product <id>", "所属产品 ID（用于 bug/story create 等表单）")
  .option("--story <id>", "关联需求 ID（用于 task create/batchCreate 等表单）")
  .option("--module <id>", "所属模块 ID（用于 create/batchCreate 等表单）")
  .option("--parent <id>", "父任务 ID（用于 task batchCreate 拆分子任务表单）")
  .option("--branch <id>", "分支 ID（用于 bug/story create 表单，默认 0）")
  .option("--options-only", "仅输出下拉、单选与多选字段的可选枚举字典");

bindRead(
  program
    .command("skill")
    .description("显式导出配套 Skill")
    .helpCommand(false)
    .command("export")
    .description("导出配套 Skill 至指定客户端或目录"),
)
  .option("--target <client>", "codex、claude、cursor 或 agents")
  .option("--to <dir>", "自定义导出目标目录（与 --target 互斥）")
  .option("--force", "替换同名文件");

function parseBatchIds(args: string[]): number[] {
  if (args.length > 100) throw new CliError("INVALID_ARGUMENT", "每次最多指定 100 个单据编号");
  const ids = args.map(checkId);
  if (new Set(ids).size !== ids.length) {
    throw new CliError("INVALID_ARGUMENT", "同一命令不能重复指定编号");
  }
  return ids;
}

async function runBatch(
  meta: Meta<CliMode>,
  ids: number[],
  execute: (id: number) => Promise<{
    data: unknown;
    text: string | undefined;
    warnings: string[];
    pagination?: Meta["pagination"];
    next_command?: string | null;
  }>,
) {
  const items = [];
  const errors = [];
  const lines = [];
  let error = null;
  // 旧版禅道对同一会话加锁，按输入顺序逐单执行并保留部分成功结果。
  for (const id of ids) {
    try {
      const { text, ...result } = await execute(id);
      items.push({ id, ...result });
      if (text !== undefined)
        lines.push([`#${id}`, text, result.next_command].filter(Boolean).join("\n"));
    } catch (cause) {
      const { exit, envelope } = failure(meta, cause);
      errors.push({ id, ...envelope.error });
      lines.push(
        `#${id} ${envelope.error.code} ${envelope.error.message}\n${envelope.error.remediation}`,
      );
      const stop = exit === 3 || envelope.error.code === "INVALID_ARGUMENT";
      if (!error || exit === 8 || (stop && process.exitCode !== 8)) {
        error = { ...envelope.error, retryable: false };
        process.exitCode = exit;
      }
      if (stop) break;
    }
  }
  const summary = { requested: ids.length, succeeded: items.length, failed: errors.length };
  const skipped = ids.slice(items.length + errors.length);
  lines.push(
    `共 ${ids.length} 项，成功 ${items.length} 项，失败 ${errors.length} 项${skipped.length ? `，未执行编号 ${skipped.join("、")}` : ""}`,
  );
  return {
    data: { items, errors, summary, ...(skipped.length && { skipped_ids: skipped }) },
    text: lines.join("\n\n"),
    error,
  };
}

async function runWrite(
  metaCommand: string,
  buildInput: WriteInputBuilder,
  opts: Record<string, unknown>,
  args?: string[],
): Promise<void> {
  handled = true;
  const dryRun = Boolean(opts.dryRun);
  const writeMeta: WriteMeta = metadata(`ztcli ${metaCommand}`, dryRun ? "dry-run" : "write");
  activeMeta = writeMeta;
  if (args && opts.id !== undefined) {
    throw new CliError("INVALID_ARGUMENT", "多个位置编号不能与 --id 一起使用");
  }
  const ids = args && parseBatchIds(args);
  const outputOpt = typeof opts.output === "string" ? opts.output : undefined;
  if (outputOpt !== undefined && !VALID_WRITE_OUTPUT_FORMATS.has(outputOpt)) {
    throw new CliError(
      "INVALID_ARGUMENT",
      VALID_OUTPUT_FORMATS.has(outputOpt) ? "写命令仅支持 json 或 text 输出格式" : "未知输出格式",
    );
  }

  const config = await loadConfig();
  const format = resolveWriteOutputFormat(outputOpt, config.default_output);
  const input = await buildInput(writeMeta);
  const { reader, account, getSid, wasRefreshed } = await createReader(
    config,
    opts.refresh !== false,
  );
  if (!account) {
    await reader.close().catch(() => {});
    throw new CliError("AUTH_REQUIRED", "未找到登录账号，请先运行 ztcli auth login");
  }
  let result: Awaited<ReturnType<typeof executeWrite>>;
  try {
    if (ids) {
      const batch = await runBatch(writeMeta, ids, async (id) => {
        const command = { ...input, entity_id: id };
        const data = await executeWrite(config, account, getSid, reader, command, {
          dryRun,
          workspaceDir: process.cwd(),
        });
        return {
          data,
          text: format === "text" ? renderWriteText(data) : undefined,
          warnings: data.warnings,
        };
      });
      writeMeta.session_refreshed = wasRefreshed();
      if (!batch.error && opts.keepAlive !== false)
        await recordActivity(config, getSid(), writeMeta);
      return output(
        writeMeta,
        batch.data,
        format === "text" ? batch.text : undefined,
        async (content, ext) => spillText(await cacheDirectory(config.base_url), content, ext),
        batch.error,
      );
    }
    result = await executeWrite(config, account, getSid, reader, input, {
      dryRun,
      workspaceDir: process.cwd(),
    });
    if (opts.keepAlive !== false) await recordActivity(config, getSid(), writeMeta);
  } finally {
    writeMeta.session_refreshed = wasRefreshed();
    await reader.close();
  }

  if (result.endpoint) {
    writeMeta.source_url = buildSiteUrl(config.base_url, result.endpoint);
  }
  for (const warning of result.warnings) {
    if (!writeMeta.warnings.includes(warning)) {
      writeMeta.warnings.push(warning);
    }
  }
  await output(writeMeta, result, format === "text" ? renderWriteText(result) : undefined);
}

registerWriteCommands({
  program,
  groups: {
    task: taskGroup,
    bug: bugGroup,
    story: storyGroup,
    file: fileGroup,
  },
  runWrite,
});

const effortGroup = program.commands.find((group) => group.name() === "effort") as Command;
effortGroup.description("查询与登记工时");
bindPagedList(
  effortGroup.command("list").description("分页查询个人工时，指定单据时一次读取该单据全部工时"),
)
  .option("--task <id>", "任务编号，与 --bug 互斥")
  .option("--bug <id>", "缺陷编号，与 --task 互斥")
  .option("--since <date>", "工时日期起点（YYYY-MM-DD，含当日）")
  .option("--fields <list>", "仅返回指定工时字段，以逗号分隔")
  .option("--until <date>", "工时日期终点（YYYY-MM-DD，含当日）");

async function executeRead(cmd: Command) {
  const action =
    (cmd.parent === program
      ? ""
      : cmd.parent === keepAlive
        ? "auth keep-alive "
        : `${cmd.parent?.name()} `) + cmd.name();
  const meta = metadata(`ztcli ${action}`, "read");
  activeMeta = meta;
  const [group, sub] = action.split(" ");
  const opts = cmd.optsWithGlobals();
  if (opts.dryRun) {
    throw new CliError("INVALID_ARGUMENT", "--dry-run 仅适用于业务写命令");
  }
  const args: string[] = cmd.processedArgs.flat().filter((a) => a !== undefined);
  if (opts.output && !VALID_OUTPUT_FORMATS.has(opts.output)) {
    throw new CliError("INVALID_ARGUMENT", "未知输出格式");
  }

  if (action === "auth login") return handleAuthLogin(meta, opts);

  if (action === "config show") {
    const shown = await showConfig();
    const format = resolveOutputFormat(opts.output, shown.config?.default_output);
    return output(
      meta,
      { config_path: shown.config_path, initialized: shown.initialized, config: shown.config },
      format === "text" ? shown.text : undefined,
    );
  }

  if (action === "config set") {
    const format = opts.output ?? repoConfig().default_output;
    const updated = await withSessionLock(async () => {
      const result = await setConfigValue(args[0], args[1]);
      if (result.connectionChanged || (result.key === "keep_alive" && !result.config.keep_alive))
        await stopKeepAlive(meta);
      return result;
    });
    return output(
      meta,
      { config_path: updated.config_path, key: updated.key, config: updated.config },
      (format ?? updated.config.default_output) === "text" ? updated.text : undefined,
    );
  }

  if (action === "skill export") {
    const format = resolveOutputFormat(opts.output, undefined);
    const exported = await exportSkill(opts);
    return output(
      meta,
      exported,
      format === "text"
        ? `已导出 Skill ${exported.skill_version} 至 ${exported.directory}（共 ${exported.files.length} 个文件）`
        : undefined,
    );
  }

  if (opts.maxStdoutBytes !== undefined) {
    meta.budget_bytes = checkPositiveInt(opts.maxStdoutBytes, "--max-stdout-bytes", 1_048_576);
  }
  if ((group === "task" || group === "bug" || group === "story") && sub !== "list") {
    if (args[0] === undefined) {
      const inferred = inferId(group);
      args[0] = String(inferred.id);
      meta.inferred_from_branch = inferred.branch;
    }
    if (args.length === 1) checkId(args[0]);
  }
  if (group === "draft" && (sub === "effort" || sub === "resolve") && opts.id === undefined) {
    const inferred = inferId(sub === "effort" ? "task" : "bug");
    opts.id = String(inferred.id);
    meta.inferred_from_branch = inferred.branch;
  }
  if (opts.status && !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(opts.status)) {
    throw new CliError("INVALID_ARGUMENT", "状态不合法");
  }

  const config = await loadConfig();
  if (action === "auth keep-alive start") return handleKeepAlive(meta, config, opts);
  const allowRefresh = opts.refresh !== false;
  const baseUrl = config.base_url;
  const origin = getBaseUrlOrigin(baseUrl);
  const format = resolveOutputFormat(opts.output, config.default_output);
  if (action === "auth keep-alive stop") {
    const status = await withSessionLock(async () => {
      const updated = await setConfigValue("keep_alive", "false");
      await stopKeepAlive(meta);
      return keepAliveStatus(updated.config);
    });
    return output(
      meta,
      status,
      format === "text" ? `已关闭自动保活，当前状态：${status.status}` : undefined,
    );
  }
  const spill = async (content: string, ext: "md" | "json") =>
    spillText(await cacheDirectory(baseUrl, opts.imageDir), content, ext);

  if (group === "draft") {
    let sid: string | undefined;
    if (opts.checkStory) {
      const kind = sub === "effort" ? "task" : "bug";
      const id = checkId(opts.id);
      const { reader, wasRefreshed } = await createReader(config, allowRefresh);
      try {
        const item = parseDetail(kind, await reader.detail(kind, id), id);
        const story = item.story_id
          ? parseDetail("story", await reader.detail("story", item.story_id), item.story_id)
          : null;
        opts.storyCheck = {
          story_id: item.story_id,
          story_version: item.story_version,
          latest_version: story?.version ?? null,
          story_version_drift: storyVersionDrift(item, story),
        };
        sid = reader.currentSid;
      } finally {
        meta.session_refreshed = wasRefreshed();
        await reader.close();
      }
    }
    const result = await draft(baseUrl, sub, opts);
    if (sid && opts.keepAlive !== false) await recordActivity(config, sid, meta);
    return output(
      meta,
      result,
      format === "md" || format === "text" ? result.markdown : undefined,
      spill,
    );
  }

  if (group === "doctor") {
    const [session, skill, installed_skills] = await Promise.all([
      getSession(config, meta.warnings),
      inspectBundledSkill(),
      scanInstalledSkills(),
    ]);
    const session_store = config.session_store ?? "keyring";
    const credential_saved = await hasCredential(config);
    const auto_relogin_enabled = canAutoRelogin(config) && credential_saved;
    if (skill.status !== "ok") {
      meta.warnings.push(`${skill.warning}（${skill.remediation}）`);
    }
    const result = {
      node_version: process.versions.node,
      cli_version: version,
      config_valid: true,
      keep_alive: await keepAliveStatus(config, session === null ? null : session?.issued_at),
      base_url: baseUrl,
      origin,
      allow_write: config.allow_write,
      allow_auto_relogin: config.allow_auto_relogin,
      allow_insecure_tls: config.allow_insecure_tls,
      allowed_products: config.allowed_products,
      allowed_projects: config.allowed_projects,
      session_present: session === undefined ? null : !!session,
      session_store,
      credential_saved,
      auto_relogin_enabled,
      skill,
      installed_skills,
    };
    const skillSummary =
      skill.status === "ok"
        ? `Skill ${skill.skill_version}`
        : "Skill 清单缺失（仅影响 skill export）";
    return output(
      meta,
      result,
      format === "text"
        ? `配置有效（${baseUrl}），CLI ${version}，${skillSummary}，写入开关${config.allow_write ? "开启" : "关闭"}，本地会话${session === undefined ? "未确认" : session ? "存在" : "缺失"}（${session_store}），自动重新登录${auto_relogin_enabled ? "已启用" : "未启用"}，保活状态：${result.keep_alive.status}`
        : undefined,
    );
  }

  if (action === "auth status") {
    const session = await getSession(config, meta.warnings);
    const session_store = config.session_store ?? "keyring";
    const account = session?.account ?? config.default_account ?? null;
    const credential_saved = await hasCredential(config);
    const auto_relogin_enabled = canAutoRelogin(config) && credential_saved;
    const logged_in = session === undefined ? null : !!session;
    const activity = await keepAliveStatus(config, session === null ? null : session?.issued_at);
    const note =
      logged_in === null
        ? "本地会话未确认，保活状态仅按站点和账号匹配。"
        : logged_in
          ? auto_relogin_enabled
            ? "本地会话存在，已启用自动重新登录。"
            : session_store === "file"
              ? "本地会话已保存在 ~/.config/ztcli/session.json，未启用自动重新登录。"
              : "本地会话存在，未启用自动重新登录。"
          : auto_relogin_enabled
            ? "本地无会话，已启用自动重新登录。"
            : "当前未登录，请运行 ztcli auth login。";
    let text: string | undefined;
    if (format === "text") {
      const state = {
        inactive: "未启动（当前会话无记录）",
        starting: "启动中",
        running: "运行中",
        stopping: "停止中",
        stopped: "已停止",
      }[activity.status];
      const lines = [
        `${note}（站点：${baseUrl}，账号：${account ?? "未知"}，存储：${session_store}）`,
        `自动保活：${activity.enabled ? "开启" : "关闭"}，空闲时限：${config.keep_alive_ttl}`,
        `${activity.foreground ? "前台诊断" : "后台进程"}：${state}${activity.pid ? `（PID ${activity.pid}）` : ""}`,
      ];
      const remaining = activity.remaining_seconds;
      if (remaining !== null) {
        lines.push(`预计剩余时间：${Math.floor(remaining / 60)} 分 ${remaining % 60} 秒`);
      }
      if (activity.last_activity_at) {
        lines.push(`最近活动：${new Date(activity.last_activity_at).toLocaleString("zh-CN")}`);
      }
      if (activity.last_check_at) {
        lines.push(
          `最近检查：${new Date(activity.last_check_at).toLocaleString("zh-CN")}（${activity.last_error ?? "成功"}）`,
          `检查次数：成功 ${activity.ticks_ok} 次，失败 ${activity.ticks_failed} 次`,
        );
        if (activity.last_error && activity.last_ok_at) {
          lines.push(`上次成功：${new Date(activity.last_ok_at).toLocaleString("zh-CN")}`);
        }
      } else if (activity.status !== "inactive") {
        lines.push("最近检查：尚未检查");
      }
      if (activity.stop_reason) {
        const reasons: Record<string, string> = {
          stopped: "收到停止请求",
          idle_timeout: "空闲超时",
          duration_elapsed: "诊断时间已到",
          interrupted: "诊断中断",
          process_exited: "进程意外退出",
        };
        lines.push(`停止原因：${reasons[activity.stop_reason] ?? activity.stop_reason}`);
      }
      text = lines.join("\n");
    }
    return output(
      meta,
      {
        logged_in,
        keep_alive: activity,
        session_store,
        base_url: baseUrl,
        origin,
        account,
        credential_saved,
        allow_auto_relogin: config.allow_auto_relogin,
        auto_relogin_enabled,
        issued_at: session?.issued_at ?? null,
        last_refreshed_at: session?.last_refreshed_at ?? null,
        note,
      },
      text,
    );
  }

  if (action === "auth logout") {
    return withSessionLock(async () => {
      const current = await loadConfig();
      if (
        current.base_url !== config.base_url ||
        current.default_account !== config.default_account ||
        current.allow_insecure_tls !== config.allow_insecure_tls
      ) {
        throw new CliError("STATE_CONFLICT", "站点、账号或 TLS 配置已变更，请核对后再注销");
      }
      await stopKeepAlive(meta).catch(() => {
        meta.warnings.push("未确认保活已停止，继续注销并清理本地会话。");
      });
      const session = await getSession(current, meta.warnings);
      let server_revoked = false;
      let session_cleared: boolean | null;
      let credential_cleared = false;
      const logoutReader = session ? new Reader(current, session.sid) : null;
      try {
        if (logoutReader) server_revoked = await logoutReader.logout();
      } catch (error) {
        if (!(error instanceof CliError)) throw error;
        meta.warnings.push(`未确认服务端注销，请核验。${error.code}`);
      } finally {
        if (logoutReader) await logoutReader.close().catch(() => {});
        session_cleared = await clearSession(current).catch(() => null);
        if (session_cleared === null) {
          meta.warnings.push("无法确认本地会话已清除，请检查会话存储后重新注销。");
        }
        const cleanup = await clearLoginCredential(current);
        credential_cleared = cleanup.cleared;
        if (cleanup.warning) meta.warnings.push(cleanup.warning);
        await clearAutoReloginCooldown().catch(() => {});
      }
      return output(
        meta,
        {
          server_revoked,
          session_cleared,
          credential_cleared,
        },
        format === "text"
          ? `注销结果（服务端注销：${server_revoked ? "成功" : "未确认"}，本地会话清除：${session_cleared === null ? "未确认" : session_cleared ? "是" : "否"}，凭据清除：${credential_cleared ? "是" : "否"}）`
          : undefined,
      );
    });
  }

  if (action === "auth check") {
    const { reader, account, wasRefreshed } = await createReader(config, allowRefresh);
    try {
      await reader.check();
    } finally {
      meta.session_refreshed = wasRefreshed();
      await reader.close();
    }
    const refreshed = meta.session_refreshed;
    const latest = await getSession(refreshed ? await loadConfig() : config, meta.warnings);
    const resolvedAccount = latest?.account ?? account;
    return output(
      meta,
      {
        online: true,
        account: resolvedAccount,
        refreshed,
        last_refreshed_at: latest?.last_refreshed_at ?? null,
      },
      format === "text"
        ? `会话有效（账号：${resolvedAccount ?? "未知"}，自动重新登录：${refreshed ? "是" : "否"}）`
        : undefined,
    );
  }

  const ids = sub === "view" && args.length > 1 ? parseBatchIds(args) : undefined;
  const parsed = parseReadOptions(action, opts, format);
  const { reader, wasRefreshed } = await createReader(config, allowRefresh);
  let result: Awaited<ReturnType<typeof query>>;
  try {
    if (ids) {
      const batch = await runBatch(meta, ids, async (id) => {
        const entry = metadata(meta.command, "read");
        const value = await query(
          reader,
          config,
          entry,
          action,
          [String(id)],
          opts,
          format,
          parsed,
        );
        return {
          data: value.data,
          text:
            value.text && (parsed.fields || opts.brief)
              ? [value.text, ...entry.warnings].join("\n")
              : value.text,
          warnings: entry.warnings,
          ...(entry.pagination && {
            pagination: entry.pagination,
            next_command: entry.next_command,
          }),
        };
      });
      meta.session_refreshed = wasRefreshed();
      if (!batch.error && opts.keepAlive !== false)
        await recordActivity(config, reader.currentSid, meta);
      return output(
        meta,
        batch.data,
        ["md", "table", "text"].includes(format) ? batch.text : undefined,
        spill,
        batch.error,
      );
    }
    result = await query(reader, config, meta, action, args, opts, format, parsed);
    if (opts.keepAlive !== false) await recordActivity(config, reader.currentSid, meta);
  } finally {
    meta.session_refreshed = wasRefreshed();
    await reader.close();
  }
  await output(
    meta,
    result.data,
    ["md", "table", "text"].includes(format) ? result.text : undefined,
    spill,
  );
}

function safeFlagToken(raw: string | undefined): string | null {
  if (!raw) return null;
  const cleaned = sanitize(raw.trim());
  return /^[-a-zA-Z0-9_<>[\] ]{1,64}$/.test(cleaned) ? cleaned : null;
}

// 在脱敏前提下保留出错的选项或参数名，绝不回显参数值。
function formatCommanderError(error: CommanderError): string {
  const msg = error.message ?? "";
  if (error.code === "commander.unknownOption") {
    const token = safeFlagToken(/unknown option '([^'=\s]+)/i.exec(msg)?.[1]);
    return token ? `未知选项 ${token}，请查看 --help` : "未知选项，请查看 --help";
  }
  if (error.code === "commander.optionMissingArgument") {
    const token = safeFlagToken(/option '([^']+)'/i.exec(msg)?.[1]);
    return token ? `选项 ${token} 缺少参数值，请查看 --help` : "选项缺少参数值，请查看 --help";
  }
  if (error.code === "commander.missingArgument") {
    const token = safeFlagToken(/argument '([^']+)'/i.exec(msg)?.[1]);
    return token ? `缺少必填参数 ${token}，请查看 --help` : "缺少必填参数，请查看 --help";
  }
  if (error.code === "commander.missingMandatoryOptionValue") {
    const token = safeFlagToken(/option '([^']+)'/i.exec(msg)?.[1]);
    return token ? `缺少必填选项 ${token}，请查看 --help` : "缺少必填选项，请查看 --help";
  }
  if (error.code === "commander.excessArguments") {
    return "参数数量过多，请查看 --help";
  }
  if (error.code === "commander.unknownCommand") {
    return "未知子命令，请查看 --help";
  }
  return "命令或参数错误，请查看 --help";
}

// Commander 可能在调用 action 前就拒绝选项。仅记录已匹配的命令名，不回显参数。
for (const parent of [program, ...program.commands, keepAlive]) {
  parent.hook("preSubcommand", (_, child) => {
    activeMeta.command += ` ${child.name()}`;
  });
}

try {
  if (process.argv[2] === "--keep-alive-worker") {
    await runKeepAlive(process.argv[3], process.argv[4] === "start");
  } else {
    await program.parseAsync(process.argv);
    if (!handled) throw new CliError("INVALID_ARGUMENT", "请指定子命令");
  }
} catch (cause) {
  if (!(cause instanceof CommanderError && cause.exitCode === 0)) {
    const { exit, envelope } = failure(
      activeMeta,
      cause instanceof CommanderError
        ? new CliError("INVALID_ARGUMENT", formatCommanderError(cause))
        : cause,
    );
    process.exitCode = exit;
    process.stdout.write(`${JSON.stringify(envelope)}\n`);
  }
}
