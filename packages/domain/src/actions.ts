import type { EntityKind } from "./models.js";

// 写动作语义枚举单一真源：仅包含领域语义名称，不包含任何服务端 HTTP 路径。
export const WRITE_ACTIONS = [
  "comment",
  "effort.add",
  "task.start",
  "task.finish",
  "bug.resolve",
  "task.assign",
  "bug.assign",
  "bug.confirm",
  "task.pause",
  "task.restart",
  "task.activate",
  "task.close",
  "task.cancel",
  "task.create",
  "task.batchCreate",
  "task.edit",
  "task.estimate",
  "bug.create",
  "bug.edit",
  "bug.close",
  "bug.activate",
  "file.upload",
  "story.create",
  "story.edit",
  "story.assign",
  "story.activate",
  "story.change",
  "story.review",
  "story.close",
] as const;

export type WriteAction = (typeof WRITE_ACTIONS)[number];

export type WriteLifecycleMode = "update" | "create" | "batch_create" | "upload";

export type WriteActionMeta = {
  mode: WriteLifecycleMode;
  entities: readonly EntityKind[];
};

export const WRITE_ACTION_META: Readonly<Record<WriteAction, WriteActionMeta>> = {
  comment: { mode: "update", entities: ["task", "bug", "story"] },
  "effort.add": { mode: "update", entities: ["task", "bug"] },
  "task.start": { mode: "update", entities: ["task"] },
  "task.finish": { mode: "update", entities: ["task"] },
  "bug.resolve": { mode: "update", entities: ["bug"] },
  "task.pause": { mode: "update", entities: ["task"] },
  "task.restart": { mode: "update", entities: ["task"] },
  "task.estimate": { mode: "update", entities: ["task"] },
  "bug.confirm": { mode: "update", entities: ["bug"] },
  "task.assign": { mode: "update", entities: ["task"] },
  "bug.assign": { mode: "update", entities: ["bug"] },
  "task.activate": { mode: "update", entities: ["task"] },
  "bug.activate": { mode: "update", entities: ["bug"] },
  "task.edit": { mode: "update", entities: ["task"] },
  "bug.edit": { mode: "update", entities: ["bug"] },
  "task.close": { mode: "update", entities: ["task"] },
  "task.cancel": { mode: "update", entities: ["task"] },
  "bug.close": { mode: "update", entities: ["bug"] },
  "task.create": { mode: "create", entities: ["task"] },
  "task.batchCreate": { mode: "batch_create", entities: ["task"] },
  "bug.create": { mode: "create", entities: ["bug"] },
  "file.upload": { mode: "upload", entities: ["task", "bug"] },
  "story.create": { mode: "create", entities: ["story"] },
  "story.edit": { mode: "update", entities: ["story"] },
  "story.assign": { mode: "update", entities: ["story"] },
  "story.activate": { mode: "update", entities: ["story"] },
  "story.change": { mode: "update", entities: ["story"] },
  "story.review": { mode: "update", entities: ["story"] },
  "story.close": { mode: "update", entities: ["story"] },
};
