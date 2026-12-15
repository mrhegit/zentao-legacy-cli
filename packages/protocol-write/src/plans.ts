import { lstat, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { CliError, type Detail, type EntityKind } from "@ztcli/domain";
import { configDir, withSessionLock } from "@ztcli/security";
import { z } from "zod";
import {
  canonicalJson,
  ensurePrivateDir,
  readPrivateOptional,
  savePrivateAtomic,
  sha256Hex,
  type WriteAction,
} from "./audit.js";

export type StateAnchor = {
  status: string;
  version: number | null;
  last_edited_date: string | null;
  assigned_to: string | null;
  consumed: number;
  left: number;
};

export type PlanDigestInput = {
  origin: string;
  account: string;
  action: WriteAction;
  entity_type: EntityKind;
  entity_id: number;
  state_anchor: StateAnchor;
  payload: Record<string, unknown>;
};

export type PlanStub = {
  digest: string;
  created_at: string;
  expires_at: string;
  consumed: boolean;
};

const PLAN_DIGEST_REGEX = /^sha256:([0-9a-f]{64})$/;
const STUB_FILE_REGEX = /^[0-9a-f]{64}\.json$/;
const STUB_CLEANUP_GRACE_MS = 24 * 60 * 60 * 1000;

const planStubSchema = z.strictObject({
  digest: z.string().regex(PLAN_DIGEST_REGEX),
  created_at: z.iso.datetime(),
  expires_at: z.iso.datetime(),
  consumed: z.boolean(),
});

export function extractStateAnchor(detail: Detail): StateAnchor {
  return {
    status: detail.status,
    version: detail.version,
    last_edited_date: detail.last_edited_date,
    assigned_to: detail.assigned_to?.account ?? null,
    consumed: detail.consumed,
    left: detail.left,
  };
}

export function computeStateHash(anchor: StateAnchor): string {
  return `sha256:${sha256Hex(canonicalJson(anchor))}`;
}

export function computePlanDigest(input: PlanDigestInput): string {
  const canonical = canonicalJson({
    v: 1,
    origin: input.origin,
    account: input.account,
    action: input.action,
    entity_type: input.entity_type,
    entity_id: input.entity_id,
    state_anchor: input.state_anchor,
    payload: input.payload,
  });
  return `sha256:${sha256Hex(canonical)}`;
}

export function parsePlanDigestHex(digest: string): string {
  const match = PLAN_DIGEST_REGEX.exec(digest);
  if (!match?.[1]) {
    throw new CliError(
      "INVALID_ARGUMENT",
      "if-match 摘要格式无效，必须为 sha256:<64位小写十六进制>",
    );
  }
  return match[1];
}

function plansDirectory(baseDir: string): string {
  return join(baseDir, "plans");
}

function stubFilePath(baseDir: string, hex: string): string {
  return join(plansDirectory(baseDir), `${hex}.json`);
}

// 惰性清理过期超过 24 小时的历史计划存根，防止 plans/ 目录长期堆积。
async function pruneExpiredPlanStubs(dir: string, keepFileName?: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  const now = Date.now();
  for (const name of names) {
    if (!STUB_FILE_REGEX.test(name) || name === keepFileName) continue;
    const filePath = join(dir, name);
    try {
      const info = await lstat(filePath);
      if (!info.isFile() || info.nlink !== 1) continue;
      const raw = await readPrivateOptional(filePath);
      if (raw === null) continue;
      let expiredLongAgo = false;
      try {
        const parsed = planStubSchema.parse(JSON.parse(raw));
        expiredLongAgo = now - Date.parse(parsed.expires_at) > STUB_CLEANUP_GRACE_MS;
      } catch {
        expiredLongAgo = now - info.mtimeMs > STUB_CLEANUP_GRACE_MS;
      }
      if (expiredLongAgo) {
        await unlink(filePath).catch(() => {});
      }
    } catch {
      // 单条存根清理失败不影响主流程
    }
  }
}

export async function savePlanStub(
  digest: string,
  ttlSeconds: number,
  baseDir: string = configDir,
): Promise<PlanStub> {
  const hex = parsePlanDigestHex(digest);
  const now = Date.now();
  const stub: PlanStub = {
    digest,
    created_at: new Date(now).toISOString(),
    expires_at: new Date(now + ttlSeconds * 1000).toISOString(),
    consumed: false,
  };
  await withSessionLock(async () => {
    await ensurePrivateDir(baseDir);
    const dir = plansDirectory(baseDir);
    await ensurePrivateDir(dir);
    await savePrivateAtomic(stubFilePath(baseDir, hex), stub);
    await pruneExpiredPlanStubs(dir, `${hex}.json`);
  });
  return stub;
}

async function loadAndCheckStub(
  ifMatchDigest: string,
  liveDigest: string,
  baseDir: string,
): Promise<{ path: string; stub: PlanStub; hex: string }> {
  const hex = parsePlanDigestHex(ifMatchDigest);
  await ensurePrivateDir(baseDir);
  await ensurePrivateDir(plansDirectory(baseDir));
  const path = stubFilePath(baseDir, hex);
  const raw = await readPrivateOptional(path);
  if (raw === null) {
    throw new CliError("IF_MATCH_MISMATCH", "未找到对应的预演计划存根，请先执行预演");
  }
  let stub: PlanStub;
  try {
    stub = planStubSchema.parse(JSON.parse(raw));
  } catch {
    throw new CliError("IF_MATCH_MISMATCH", "预演计划存根已损坏，请重新执行预演");
  }
  if (stub.digest !== ifMatchDigest) {
    throw new CliError("IF_MATCH_MISMATCH", "预演计划存根摘要不匹配，请重新执行预演");
  }
  if (stub.consumed) {
    throw new CliError("IF_MATCH_MISMATCH", "该预演计划已消费，禁止重复提交");
  }
  if (Date.now() > Date.parse(stub.expires_at)) {
    throw new CliError("PLAN_EXPIRED", "预演计划已过期，请重新执行预演", {
      expires_at: stub.expires_at,
    });
  }
  if (liveDigest !== ifMatchDigest) {
    throw new CliError("IF_MATCH_MISMATCH", "目标实体状态已变化或提交参数与预演不一致，请重新预演");
  }
  return { path, stub, hex };
}

export async function verifyPlanStub(
  ifMatchDigest: string,
  liveDigest: string,
  baseDir: string = configDir,
): Promise<PlanStub> {
  const { stub } = await loadAndCheckStub(ifMatchDigest, liveDigest, baseDir);
  return stub;
}

// 供外层已持有会话锁的事务（频控检查 + 存根消费 + 频控落盘）直接调用。
export async function consumePlanStubUnlocked(
  ifMatchDigest: string,
  liveDigest: string,
  baseDir: string = configDir,
): Promise<PlanStub> {
  const { path, stub, hex } = await loadAndCheckStub(ifMatchDigest, liveDigest, baseDir);
  const consumedStub: PlanStub = {
    ...stub,
    consumed: true,
  };
  await savePrivateAtomic(path, consumedStub);
  await pruneExpiredPlanStubs(plansDirectory(baseDir), `${hex}.json`);
  return consumedStub;
}

// 在进程互斥锁内二次核验状态并原子标记已消费，彻底阻断并发双花与重放提交。
export async function consumePlanStub(
  ifMatchDigest: string,
  liveDigest: string,
  baseDir: string = configDir,
): Promise<PlanStub> {
  return withSessionLock(() => consumePlanStubUnlocked(ifMatchDigest, liveDigest, baseDir));
}
