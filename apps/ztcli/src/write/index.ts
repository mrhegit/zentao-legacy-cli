import { registerBugWriteCommands } from "./commands/bug.js";
import { registerCommentCommand } from "./commands/comment.js";
import { registerEffortCommands } from "./commands/effort.js";
import { registerFileWriteCommands } from "./commands/file.js";
import { registerStoryWriteCommands } from "./commands/story.js";
import { registerTaskWriteCommands } from "./commands/task.js";
import type { WriteRegisterContext } from "./types.js";

export { renderWriteText } from "./render.js";
export type { WriteInputBuilder, WriteMeta } from "./types.js";

export function registerWriteCommands(ctx: WriteRegisterContext): void {
  registerTaskWriteCommands(ctx.groups.task, ctx.runWrite);
  registerBugWriteCommands(ctx.groups.bug, ctx.runWrite);
  registerStoryWriteCommands(ctx.groups.story, ctx.runWrite);
  registerFileWriteCommands(ctx.groups.file, ctx.runWrite);
  registerCommentCommand(ctx.program, ctx.runWrite);
  registerEffortCommands(ctx.program, ctx.runWrite);
}
