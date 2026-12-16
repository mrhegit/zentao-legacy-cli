import type { WriteAction } from "./actions.js";
import type { EntityKind } from "./models.js";

export type StoryStatus = "draft" | "active" | "changed" | "closed";

export type TransitionEntitySnapshot = {
  status: string;
  confirmed?: boolean | undefined;
  parent_id?: number | null | undefined;
  mode?: string | null | undefined;
  children?: readonly { id: number }[] | undefined;
};

export type TransitionRule = {
  action: WriteAction;
  entities: readonly EntityKind[];
  allowedFrom: readonly string[];
  targetStatus: string | null;
  rejectParentTask?: boolean;
  rejectMultiTask?: boolean;
  requireUnconfirmed?: boolean;
};

export type TransitionCheckResult =
  | {
      ok: true;
      rule: TransitionRule | null;
      targetStatus: string | null;
    }
  | {
      ok: false;
      reason: string;
      details: Record<string, unknown>;
    };

export type SubtaskSplitCheckResult =
  | {
      ok: true;
      isFirstSplit: boolean;
    }
  | {
      ok: false;
      reason: string;
      details: Record<string, unknown>;
    };

// 禅道任务、缺陷与研发需求的声明式状态转换表。
export const STATE_TRANSITIONS: Readonly<Partial<Record<WriteAction, TransitionRule>>> = {
  "task.start": {
    action: "task.start",
    entities: ["task"],
    allowedFrom: ["wait"],
    targetStatus: "doing",
    rejectParentTask: true,
    rejectMultiTask: true,
  },
  "task.pause": {
    action: "task.pause",
    entities: ["task"],
    allowedFrom: ["doing"],
    targetStatus: "pause",
    rejectParentTask: true,
    rejectMultiTask: true,
  },
  "task.restart": {
    action: "task.restart",
    entities: ["task"],
    allowedFrom: ["pause"],
    targetStatus: "doing",
    rejectParentTask: true,
    rejectMultiTask: true,
  },
  "task.finish": {
    action: "task.finish",
    entities: ["task"],
    allowedFrom: ["wait", "doing", "pause"],
    targetStatus: "done",
    rejectParentTask: true,
    rejectMultiTask: true,
  },
  "task.activate": {
    action: "task.activate",
    entities: ["task"],
    allowedFrom: ["done", "closed", "cancel"],
    targetStatus: "doing",
    rejectParentTask: true,
    rejectMultiTask: true,
  },
  "task.close": {
    action: "task.close",
    entities: ["task"],
    allowedFrom: ["done", "cancel"],
    targetStatus: "closed",
    rejectParentTask: true,
    rejectMultiTask: false,
  },
  "task.cancel": {
    action: "task.cancel",
    entities: ["task"],
    allowedFrom: ["wait", "doing", "pause"],
    targetStatus: "cancel",
    rejectParentTask: true,
    rejectMultiTask: true,
  },
  "task.assign": {
    action: "task.assign",
    entities: ["task"],
    allowedFrom: ["wait", "doing", "pause"],
    targetStatus: null,
    rejectParentTask: true,
    rejectMultiTask: true,
  },
  "task.estimate": {
    action: "task.estimate",
    entities: ["task"],
    allowedFrom: ["wait", "doing", "pause"],
    targetStatus: null,
    rejectParentTask: true,
    rejectMultiTask: false,
  },
  "task.edit": {
    action: "task.edit",
    entities: ["task"],
    allowedFrom: ["wait", "doing", "pause", "done", "cancel", "closed"],
    targetStatus: null,
    rejectParentTask: false,
    rejectMultiTask: false,
  },
  "effort.add": {
    action: "effort.add",
    entities: ["task", "bug"],
    allowedFrom: [],
    targetStatus: null,
    rejectParentTask: true,
    rejectMultiTask: false,
  },
  "bug.confirm": {
    action: "bug.confirm",
    entities: ["bug"],
    allowedFrom: ["active"],
    targetStatus: "active",
    requireUnconfirmed: true,
  },
  "bug.resolve": {
    action: "bug.resolve",
    entities: ["bug"],
    allowedFrom: ["active"],
    targetStatus: "resolved",
  },
  "bug.close": {
    action: "bug.close",
    entities: ["bug"],
    allowedFrom: ["resolved"],
    targetStatus: "closed",
  },
  "bug.activate": {
    action: "bug.activate",
    entities: ["bug"],
    allowedFrom: ["resolved", "closed"],
    targetStatus: "active",
  },
  "bug.assign": {
    action: "bug.assign",
    entities: ["bug"],
    allowedFrom: ["active", "resolved"],
    targetStatus: null,
  },
  "bug.edit": {
    action: "bug.edit",
    entities: ["bug"],
    allowedFrom: ["active", "resolved", "closed"],
    targetStatus: null,
  },
  "story.edit": {
    action: "story.edit",
    entities: ["story"],
    allowedFrom: ["draft", "active", "changed", "closed"],
    targetStatus: null,
  },
  "story.assign": {
    action: "story.assign",
    entities: ["story"],
    allowedFrom: ["draft", "active", "changed"],
    targetStatus: null,
  },
  "story.activate": {
    action: "story.activate",
    entities: ["story"],
    allowedFrom: ["closed"],
    targetStatus: null,
  },
  "story.change": {
    action: "story.change",
    entities: ["story"],
    allowedFrom: ["active", "changed"],
    targetStatus: "changed",
  },
  "story.review": {
    action: "story.review",
    entities: ["story"],
    allowedFrom: ["draft", "changed"],
    targetStatus: null,
  },
  "story.close": {
    action: "story.close",
    entities: ["story"],
    allowedFrom: ["draft", "active", "changed"],
    targetStatus: "closed",
  },
};

export const STORY_REVIEW_TARGET_STATUS: Readonly<Record<string, StoryStatus>> = {
  pass: "active",
  revert: "active",
  clarify: "draft",
  reject: "closed",
};

export function resolveStoryReviewTargetStatus(result: string): StoryStatus | null {
  return STORY_REVIEW_TARGET_STATUS[result] ?? null;
}

export function getTransitionRule(action: WriteAction): TransitionRule | null {
  return STATE_TRANSITIONS[action] ?? null;
}

export function isParentTask(snapshot: Pick<TransitionEntitySnapshot, "parent_id">): boolean {
  return snapshot.parent_id === -1;
}

export function isSubtask(snapshot: Pick<TransitionEntitySnapshot, "parent_id">): boolean {
  return typeof snapshot.parent_id === "number" && snapshot.parent_id > 0;
}

export function isMultiUserTask(snapshot: Pick<TransitionEntitySnapshot, "mode">): boolean {
  return snapshot.mode === "multi";
}

// 首次向普通任务拆分子任务时，禅道会将该任务转换为父任务（parent_id = -1）并重算汇总工时。
export function isFirstSubtaskSplit(
  parent: Pick<TransitionEntitySnapshot, "parent_id" | "children">,
): boolean {
  return !isParentTask(parent) && !isSubtask(parent) && (parent.children?.length ?? 0) === 0;
}

export function checkSubtaskSplit(parent: TransitionEntitySnapshot): SubtaskSplitCheckResult {
  if (isSubtask(parent)) {
    return {
      ok: false,
      reason: "当前任务本身是子任务，禅道不支持多级嵌套拆分子任务",
      details: { parent_id: parent.parent_id },
    };
  }
  if (isMultiUserTask(parent)) {
    return {
      ok: false,
      reason: "多人协作任务不支持拆分子任务",
      details: { mode: parent.mode },
    };
  }
  if (!["wait", "doing", "pause"].includes(parent.status)) {
    return {
      ok: false,
      reason: `任务当前状态为 ${parent.status || "未知"}，不允许拆分子任务`,
      details: { current_status: parent.status },
    };
  }
  return {
    ok: true,
    isFirstSplit: isFirstSubtaskSplit(parent),
  };
}

export function checkStateTransition(
  action: WriteAction,
  entity: EntityKind,
  snapshot: TransitionEntitySnapshot,
): TransitionCheckResult {
  const rule = getTransitionRule(action);
  if (!rule) {
    return { ok: true, rule: null, targetStatus: null };
  }
  if (!rule.entities.includes(entity)) {
    return {
      ok: false,
      reason: `动作 ${action} 不适用于实体类型 ${entity}`,
      details: { action, entity, allowed_entities: [...rule.entities] },
    };
  }
  if (entity === "task") {
    if (rule.rejectParentTask && isParentTask(snapshot)) {
      return {
        ok: false,
        reason: "父任务的状态与工时由子任务自动汇总，不支持直接执行该操作",
        details: { action, parent_id: snapshot.parent_id, reason: "parent_task_forbidden" },
      };
    }
    if (rule.rejectMultiTask && isMultiUserTask(snapshot)) {
      return {
        ok: false,
        reason: "多人协作任务不支持直接执行单人状态流转，请改用网页表单处理",
        details: { action, mode: snapshot.mode, reason: "multi_user_task_forbidden" },
      };
    }
  }
  if (rule.allowedFrom.length > 0 && !rule.allowedFrom.includes(snapshot.status)) {
    return {
      ok: false,
      reason: `当前状态 ${snapshot.status} 不允许执行 ${action}，允许的前置状态：${rule.allowedFrom.join(", ")}`,
      details: {
        action,
        current_status: snapshot.status,
        allowed_from: [...rule.allowedFrom],
      },
    };
  }
  if (rule.requireUnconfirmed && snapshot.confirmed === true) {
    return {
      ok: false,
      reason: "该缺陷已处于确认状态，无需重复确认",
      details: { action, confirmed: true },
    };
  }
  return {
    ok: true,
    rule,
    targetStatus: rule.targetStatus,
  };
}
