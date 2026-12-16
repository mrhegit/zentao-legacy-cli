import type { WriteAction } from "@ztcli/domain";
import type { HandlerRegistry, WriteActionHandler } from "../handler.js";
import type { WriteCommandInput } from "../types.js";
import {
  bugResolveHandler,
  commentHandler,
  effortAddHandler,
  taskEstimateHandler,
  taskFinishHandler,
  taskStartHandler,
} from "./core-actions.js";
import { bugCreateHandler, taskBatchCreateHandler, taskCreateHandler } from "./create.js";
import { bugEditHandler, taskEditHandler } from "./edit.js";
import {
  bugActivateHandler,
  bugCloseHandler,
  fileUploadHandler,
  taskActivateHandler,
  taskCancelHandler,
  taskCloseHandler,
} from "./lifecycle.js";
import {
  storyActivateHandler,
  storyAssignHandler,
  storyChangeHandler,
  storyCloseHandler,
  storyCreateHandler,
  storyEditHandler,
  storyReviewHandler,
} from "./story.js";
import {
  bugAssignHandler,
  bugConfirmHandler,
  taskAssignHandler,
  taskPauseHandler,
  taskRestartHandler,
} from "./workflow.js";

// 写动作处理器编译期完备注册表。
export const HANDLER_REGISTRY: HandlerRegistry = {
  comment: commentHandler,
  "effort.add": effortAddHandler,
  "task.start": taskStartHandler,
  "task.finish": taskFinishHandler,
  "bug.resolve": bugResolveHandler,
  "task.estimate": taskEstimateHandler,
  "task.assign": taskAssignHandler,
  "bug.assign": bugAssignHandler,
  "bug.confirm": bugConfirmHandler,
  "task.pause": taskPauseHandler,
  "task.restart": taskRestartHandler,
  "bug.create": bugCreateHandler,
  "task.create": taskCreateHandler,
  "task.batchCreate": taskBatchCreateHandler,
  "task.edit": taskEditHandler,
  "bug.edit": bugEditHandler,
  "task.activate": taskActivateHandler,
  "task.close": taskCloseHandler,
  "task.cancel": taskCancelHandler,
  "bug.close": bugCloseHandler,
  "bug.activate": bugActivateHandler,
  "file.upload": fileUploadHandler,
  "story.create": storyCreateHandler,
  "story.edit": storyEditHandler,
  "story.assign": storyAssignHandler,
  "story.activate": storyActivateHandler,
  "story.change": storyChangeHandler,
  "story.review": storyReviewHandler,
  "story.close": storyCloseHandler,
};

export function getWriteActionHandler<T extends WriteCommandInput>(
  action: T["action"],
): WriteActionHandler<T> {
  return HANDLER_REGISTRY[action as WriteAction] as unknown as WriteActionHandler<T>;
}
