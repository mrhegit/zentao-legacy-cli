import { join } from "node:path";
import { CliError, type Detail, type EntityKind } from "@ztcli/domain";
import { configDir, type Policy, runDirectory, withSessionLock } from "@ztcli/security";
import { z } from "zod";
import {
  appendAuditLog,
  ensurePrivateDir,
  readPrivateOptional,
  savePrivateAtomic,
  type WriteAction,
} from "./audit.js";

const TEN_MINUTES_MS = 10 * 60 * 1000;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

const writeRateSchema = z.strictObject({
  schema_version: z.literal(1).default(1),
  last_write_at: z.number().nonnegative().default(0),
  timestamps: z.array(z.number().nonnegative()).default([]),
});

export type WriteRateState = z.output<typeof writeRateSchema>;

export type WriteRateCheckResult =
  | { ok: true; ratePath: string; nextState: WriteRateState }
  | { ok: false; message: string; details: Record<string, unknown> };

export type GuardAuditContext = {
  account: string;
  target: {
    origin: string;
    entity_type: EntityKind;
    entity_id: number;
    action: WriteAction;
  };
  plan_digest: string | null;
  pre_state_hash: string | null;
  payload_summary: {
    bytes: number;
    fields: string[];
    redacted_preview: string;
  };
  auditDir?: string | undefined;
};

async function denyWithAudit(
  ctx: GuardAuditContext,
  code: "POLICY_DENIED" | "RATE_LIMITED",
  message: string,
  details: Record<string, unknown> = {},
): Promise<never> {
  const err = new CliError(code, message, details);
  await appendAuditLog(
    {
      phase: "denied",
      account: ctx.account,
      target: ctx.target,
      plan_digest: ctx.plan_digest,
      pre_state_hash: ctx.pre_state_hash,
      payload_summary: ctx.payload_summary,
      result: {
        ok: false,
        exit_code: err.exitCode,
        http_status: null,
        readback_verified: false,
        error_code: err.code,
      },
    },
    ctx.auditDir,
  );
  throw err;
}

export async function denyRateLimitedWithAudit(
  ctx: GuardAuditContext,
  message: string,
  details: Record<string, unknown> = {},
): Promise<never> {
  return denyWithAudit(ctx, "RATE_LIMITED", message, details);
}

// 发起网络请求与 DLP 扫描前先校验总开关与动作白名单；拒绝审计固定使用占位摘要，杜绝明文入审计日志。
export async function assertWritePolicyEnabled(
  policy: Policy,
  ctx: GuardAuditContext,
): Promise<void> {
  const safeCtx: GuardAuditContext = {
    ...ctx,
    payload_summary: {
      ...ctx.payload_summary,
      redacted_preview: "[策略拒绝，原文未记录]",
    },
  };
  if (!policy.write_scope.enabled) {
    await denyWithAudit(
      safeCtx,
      "POLICY_DENIED",
      "策略未启用写入能力（write_scope.enabled 为 false）",
      {
        reason: "write_disabled",
      },
    );
  }
  if (!policy.write_scope.allowed_write_actions.includes(ctx.target.action)) {
    await denyWithAudit(
      safeCtx,
      "POLICY_DENIED",
      `写动作 ${ctx.target.action} 不在 allowed_write_actions 白名单中`,
      {
        reason: "action_not_allowed",
        action: ctx.target.action,
      },
    );
  }
}

// 拉取目标实体后校验产品/项目白名单（两维度同时配置且实体兼有两者时按 AND 校验）、黑名单与指派人约束。
export async function assertWriteEntityScope(
  policy: Policy,
  detail: Detail,
  ctx: GuardAuditContext,
): Promise<void> {
  const productId = detail.product?.id ?? null;
  const projectId = detail.project?.id ?? null;

  if (productId !== null && policy.read_scope.blocked_products.includes(productId)) {
    await denyWithAudit(ctx, "POLICY_DENIED", `目标产品 ${productId} 位于黑名单中，禁止写入`, {
      reason: "product_blocked",
      product_id: productId,
    });
  }
  if (projectId !== null && policy.read_scope.blocked_projects.includes(projectId)) {
    await denyWithAudit(ctx, "POLICY_DENIED", `目标项目 ${projectId} 位于黑名单中，禁止写入`, {
      reason: "project_blocked",
      project_id: projectId,
    });
  }

  const hasProductAllowlist = policy.write_scope.allowed_products.length > 0;
  const hasProjectAllowlist = policy.write_scope.allowed_projects.length > 0;
  const productAllowed =
    productId !== null && policy.write_scope.allowed_products.includes(productId);
  const projectAllowed =
    projectId !== null && policy.write_scope.allowed_projects.includes(projectId);

  const scopeMatched =
    hasProductAllowlist && hasProjectAllowlist && productId !== null && projectId !== null
      ? productAllowed && projectAllowed
      : productAllowed || projectAllowed;

  if (!scopeMatched) {
    await denyWithAudit(
      ctx,
      "POLICY_DENIED",
      "目标实体未命中 write_scope 允许的产品或项目白名单，禁止写入",
      {
        reason: "scope_not_allowed",
        product_id: productId,
        project_id: projectId,
      },
    );
  }

  if (policy.write_scope.only_assigned_to_me) {
    const assignee = detail.assigned_to?.account ?? null;
    if (assignee !== ctx.account) {
      await denyWithAudit(
        ctx,
        "POLICY_DENIED",
        "策略要求仅允许操作指派给当前账号的实体（only_assigned_to_me）",
        {
          reason: "not_assigned_to_me",
        },
      );
    }
  }
}

async function loadWriteRateState(ratePath: string): Promise<WriteRateState> {
  const raw = await readPrivateOptional(ratePath);
  try {
    return writeRateSchema.parse(raw === null ? {} : JSON.parse(raw));
  } catch {
    throw new CliError("POLICY_INVALID", `写频控状态文件已损坏（${ratePath}），拒绝自动重置计数`, {
      file: ratePath,
    });
  }
}

function resolveWriteRatePath(baseDir: string): { runDir: string; ratePath: string } {
  const runDir = runDirectory(baseDir);
  return { runDir, ratePath: join(runDir, "write-rate.json") };
}

// 仅校验频控配额并计算下一状态，不写盘；供外层已持有会话锁的原子事务调用。
export async function checkWriteRateLimitUnlocked(
  policy: Policy,
  baseDir: string = configDir,
): Promise<WriteRateCheckResult> {
  await ensurePrivateDir(baseDir);
  const { runDir, ratePath } = resolveWriteRatePath(baseDir);
  await ensurePrivateDir(runDir);
  const state = await loadWriteRateState(ratePath);
  const now = Date.now();
  const recentDay = state.timestamps.filter((ts) => ts <= now && now - ts < ONE_DAY_MS);

  if (state.last_write_at > 0 && now - state.last_write_at < policy.rate_limit.min_interval_ms) {
    return {
      ok: false,
      message: "写入请求过于频繁，未满足最小写入间隔限制",
      details: {
        rule: "min_interval_ms",
        retry_after_ms: policy.rate_limit.min_interval_ms - (now - state.last_write_at),
      },
    };
  }

  const recentTenMin = recentDay.filter((ts) => now - ts < TEN_MINUTES_MS);
  if (recentTenMin.length >= policy.rate_limit.max_writes_per_10min) {
    return {
      ok: false,
      message: "10 分钟内写入次数已达上限，已触发频控拦截",
      details: {
        rule: "max_writes_per_10min",
        limit: policy.rate_limit.max_writes_per_10min,
      },
    };
  }

  if (recentDay.length >= policy.rate_limit.max_writes_per_day) {
    return {
      ok: false,
      message: "24 小时内写入次数已达上限，已触发频控拦截",
      details: {
        rule: "max_writes_per_day",
        limit: policy.rate_limit.max_writes_per_day,
      },
    };
  }

  return {
    ok: true,
    ratePath,
    nextState: {
      schema_version: 1,
      last_write_at: now,
      timestamps: [...recentDay, now],
    },
  };
}

export async function commitWriteRateLimitUnlocked(
  ratePath: string,
  nextState: WriteRateState,
): Promise<void> {
  await savePrivateAtomic(ratePath, nextState);
}

// 写频控独立保存在 ~/.config/ztcli/run/write-rate.json，复用会话锁保证跨进程并发一致。
export async function checkAndConsumeWriteRateLimit(
  policy: Policy,
  ctx: GuardAuditContext,
  consume: boolean,
  baseDir: string = configDir,
): Promise<void> {
  const violation = await withSessionLock(async () => {
    const check = await checkWriteRateLimitUnlocked(policy, baseDir);
    if (!check.ok) return check;
    if (consume) {
      await commitWriteRateLimitUnlocked(check.ratePath, check.nextState);
    }
    return null;
  });

  if (violation) {
    await denyWithAudit(ctx, "RATE_LIMITED", violation.message, violation.details);
  }
}
