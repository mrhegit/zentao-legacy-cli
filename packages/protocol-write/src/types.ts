import type { EntityKind, WriteAction } from "@ztcli/domain";
import type { WriteAttachmentInput } from "./attachments.js";
import type { WritePayloadMap } from "./transport.js";

export type { WriteAction, WriteAttachmentInput, WritePayloadMap };

export type RichTextMode = "append" | "replace";
export type BodyFormat = "plain" | "md";

export type WriteAttachmentMeta = {
  name: string;
  mime: string;
  bytes: number;
};

export type FieldDiff = {
  field: string;
  before: unknown;
  after: unknown;
  risk_note?: string;
};

export type BatchSummaryItem = {
  index: number;
  title: string;
  type: string;
  estimate: number;
  assigned_to: string;
};

export type CommentWriteInput = {
  action: "comment";
  entity_type: EntityKind;
  entity_id: number;
  comment: string;
  mailto?: string[] | undefined;
};

export type TaskStartWriteInput = {
  action: "task.start";
  entity_type: "task";
  entity_id: number;
  consumed?: number | undefined;
  left: number;
  real_started?: string | undefined;
  comment?: string | undefined;
};

export type EffortAddWriteInput = {
  action: "effort.add";
  entity_type: "task" | "bug";
  entity_id: number;
  hours: number;
  left?: number | undefined;
  date: string;
  work: string;
};

export type TaskEstimateWriteInput = {
  action: "task.estimate";
  entity_type: "task";
  entity_id: number;
  hours: number;
  left: number;
  date: string;
  work: string;
};

export type TaskFinishWriteInput = {
  action: "task.finish";
  entity_type: "task";
  entity_id: number;
  current_consumed: number;
  assigned_to?: string | undefined;
  mailto?: string[] | undefined;
  comment?: string | undefined;
  attachments?: WriteAttachmentInput[] | undefined;
};

export type BugResolveWriteInput = {
  action: "bug.resolve";
  entity_type: "bug";
  entity_id: number;
  resolution: string;
  resolved_build?: string | undefined;
  duplicate_bug?: number | undefined;
  assigned_to?: string | undefined;
  mailto?: string[] | undefined;
  comment?: string | undefined;
  attachments?: WriteAttachmentInput[] | undefined;
};

export type TaskAssignWriteInput = {
  action: "task.assign";
  entity_type: "task";
  entity_id: number;
  assigned_to: string;
  left?: number | undefined;
  mailto?: string[] | undefined;
  comment?: string | undefined;
};

export type BugAssignWriteInput = {
  action: "bug.assign";
  entity_type: "bug";
  entity_id: number;
  assigned_to: string;
  mailto?: string[] | undefined;
  comment?: string | undefined;
};

export type BugConfirmWriteInput = {
  action: "bug.confirm";
  entity_type: "bug";
  entity_id: number;
  assigned_to?: string | undefined;
  type?: string | undefined;
  pri?: number | undefined;
  deadline?: string | undefined;
  mailto?: string[] | undefined;
  comment?: string | undefined;
};

export type TaskPauseWriteInput = {
  action: "task.pause";
  entity_type: "task";
  entity_id: number;
  comment?: string | undefined;
};

export type TaskRestartWriteInput = {
  action: "task.restart";
  entity_type: "task";
  entity_id: number;
  consumed?: number | undefined;
  left?: number | undefined;
  real_started?: string | undefined;
  comment?: string | undefined;
};

export type BugCreateWriteInput = {
  action: "bug.create";
  image_source_file?: string | undefined;
  entity_type: "bug";
  product_id?: number | undefined;
  fallback_product_id?: number | undefined;
  project_id?: number | undefined;
  module_id?: number | undefined;
  branch?: number | undefined;
  story_id?: number | undefined;
  task_id?: number | undefined;
  from_task?: number | undefined;
  title: string;
  opened_build?: string[] | undefined;
  steps?: string | undefined;
  body_format?: BodyFormat | undefined;
  severity?: number | undefined;
  pri?: number | undefined;
  type?: string | undefined;
  assigned_to?: string | undefined;
  deadline?: string | undefined;
  os?: string | undefined;
  browser?: string | undefined;
  keywords?: string | undefined;
  mailto?: string[] | undefined;
  attachments?: WriteAttachmentInput[] | undefined;
};

export type TaskCreateWriteInput = {
  action: "task.create";
  image_source_file?: string | undefined;
  entity_type: "task";
  project_id?: number | undefined;
  fallback_project_id?: number | undefined;
  story_id?: number | undefined;
  module_id?: number | undefined;
  from_bug?: number | undefined;
  name: string;
  type?: string | undefined;
  assigned_to?: string | undefined;
  pri?: number | undefined;
  estimate?: number | undefined;
  est_started?: string | undefined;
  deadline?: string | undefined;
  desc?: string | undefined;
  body_format?: BodyFormat | undefined;
  mailto?: string[] | undefined;
  attachments?: WriteAttachmentInput[] | undefined;
};

export type TaskBatchCreateItem = {
  name: string;
  type?: string | undefined;
  assigned_to?: string | undefined;
  estimate?: number | undefined;
  pri?: number | undefined;
  est_started?: string | undefined;
  deadline?: string | undefined;
  desc?: string | undefined;
  module_id?: number | undefined;
  story_id?: number | undefined;
};

export type TaskBatchCreateWriteInput = {
  action: "task.batchCreate";
  entity_type: "task";
  project_id?: number | undefined;
  parent_id?: number | undefined;
  story_id?: number | undefined;
  module_id?: number | undefined;
  items: TaskBatchCreateItem[];
};

export type TaskEditWriteInput = {
  action: "task.edit";
  image_source_file?: string | undefined;
  entity_type: "task";
  entity_id: number;
  name?: string | undefined;
  desc?: string | undefined;
  desc_mode?: RichTextMode | undefined;
  body_format?: BodyFormat | undefined;
  type?: string | undefined;
  pri?: number | undefined;
  estimate?: number | undefined;
  consumed?: number | undefined;
  left?: number | undefined;
  est_started?: string | undefined;
  real_started?: string | undefined;
  deadline?: string | undefined;
  module_id?: number | undefined;
  story_id?: number | undefined;
  assigned_to?: string | undefined;
  mailto?: string[] | undefined;
  comment?: string | undefined;
  attachments?: WriteAttachmentInput[] | undefined;
  extra_fields?: Record<string, unknown> | undefined;
};

export type BugEditWriteInput = {
  action: "bug.edit";
  image_source_file?: string | undefined;
  entity_type: "bug";
  entity_id: number;
  title?: string | undefined;
  steps?: string | undefined;
  steps_mode?: RichTextMode | undefined;
  body_format?: BodyFormat | undefined;
  severity?: number | undefined;
  pri?: number | undefined;
  type?: string | undefined;
  module_id?: number | undefined;
  project_id?: number | undefined;
  story_id?: number | undefined;
  task_id?: number | undefined;
  opened_build?: string[] | undefined;
  assigned_to?: string | undefined;
  deadline?: string | undefined;
  os?: string | undefined;
  browser?: string | undefined;
  keywords?: string | undefined;
  mailto?: string[] | undefined;
  comment?: string | undefined;
  attachments?: WriteAttachmentInput[] | undefined;
  extra_fields?: Record<string, unknown> | undefined;
};

export type TaskActivateWriteInput = {
  action: "task.activate";
  entity_type: "task";
  entity_id: number;
  left?: number | undefined;
  assigned_to?: string | undefined;
  comment: string;
};

export type TaskCloseWriteInput = {
  action: "task.close";
  entity_type: "task";
  entity_id: number;
  comment?: string | undefined;
};

export type TaskCancelWriteInput = {
  action: "task.cancel";
  entity_type: "task";
  entity_id: number;
  comment: string;
};

export type BugCloseWriteInput = {
  action: "bug.close";
  entity_type: "bug";
  entity_id: number;
  comment?: string | undefined;
};

export type BugActivateWriteInput = {
  action: "bug.activate";
  entity_type: "bug";
  entity_id: number;
  assigned_to?: string | undefined;
  opened_build?: string[] | undefined;
  comment: string;
  attachments?: WriteAttachmentInput[] | undefined;
};

export type FileUploadWriteInput = {
  action: "file.upload";
  entity_type: "task" | "bug";
  entity_id: number;
  files: WriteAttachmentInput[];
  comment?: string | undefined;
};

export type StoryCreateWriteInput = {
  action: "story.create";
  image_source_file?: string | undefined;
  entity_type: "story";
  product_id: number;
  branch?: number | undefined;
  module_id?: number | undefined;
  plan?: string | undefined;
  source?: string | undefined;
  source_note?: string | undefined;
  title: string;
  spec: string;
  verify?: string | undefined;
  assigned_to?: string | undefined;
  pri?: number | undefined;
  estimate?: number | undefined;
  keywords?: string | undefined;
  mailto?: string[] | undefined;
  need_not_review?: boolean | undefined;
  attachments?: WriteAttachmentInput[] | undefined;
};

export type StoryEditWriteInput = {
  action: "story.edit";
  entity_type: "story";
  entity_id: number;
  module_id?: number | undefined;
  plan?: number | undefined;
  source?: string | undefined;
  source_note?: string | undefined;
  pri?: number | undefined;
  estimate?: number | undefined;
  keywords?: string | undefined;
  comment?: string | undefined;
};

export type StoryAssignWriteInput = {
  action: "story.assign";
  entity_type: "story";
  entity_id: number;
  assigned_to: string;
  comment?: string | undefined;
};

export type StoryActivateWriteInput = {
  action: "story.activate";
  entity_type: "story";
  entity_id: number;
  assigned_to?: string | undefined;
  status?: string | undefined;
  comment?: string | undefined;
};

export type StoryChangeWriteInput = {
  action: "story.change";
  image_source_file?: string | undefined;
  entity_type: "story";
  entity_id: number;
  title?: string | undefined;
  spec?: string | undefined;
  spec_mode?: RichTextMode | undefined;
  verify?: string | undefined;
  verify_mode?: RichTextMode | undefined;
  assigned_to?: string | undefined;
  comment?: string | undefined;
  need_not_review?: boolean | undefined;
  attachments?: WriteAttachmentInput[] | undefined;
};

export type StoryReviewWriteInput = {
  action: "story.review";
  entity_type: "story";
  entity_id: number;
  result: "pass" | "revert" | "clarify" | "reject";
  closed_reason?: string | undefined;
  duplicate_story?: number | undefined;
  assigned_to?: string | undefined;
  reviewed_by?: string[] | undefined;
  reviewed_date?: string | undefined;
  comment?: string | undefined;
};

export type StoryCloseWriteInput = {
  action: "story.close";
  entity_type: "story";
  entity_id: number;
  closed_reason: string;
  duplicate_story?: number | undefined;
  comment?: string | undefined;
};

export type WriteCommandInput =
  | CommentWriteInput
  | TaskStartWriteInput
  | EffortAddWriteInput
  | TaskEstimateWriteInput
  | TaskFinishWriteInput
  | BugResolveWriteInput
  | TaskAssignWriteInput
  | BugAssignWriteInput
  | BugConfirmWriteInput
  | TaskPauseWriteInput
  | TaskRestartWriteInput
  | BugCreateWriteInput
  | TaskCreateWriteInput
  | TaskBatchCreateWriteInput
  | TaskEditWriteInput
  | BugEditWriteInput
  | TaskActivateWriteInput
  | TaskCloseWriteInput
  | TaskCancelWriteInput
  | BugCloseWriteInput
  | BugActivateWriteInput
  | FileUploadWriteInput
  | StoryCreateWriteInput
  | StoryEditWriteInput
  | StoryAssignWriteInput
  | StoryActivateWriteInput
  | StoryChangeWriteInput
  | StoryReviewWriteInput
  | StoryCloseWriteInput;

export type ExecuteWriteOptions = {
  dryRun?: boolean | undefined;
  workspaceDir?: string | undefined;
};

export type WriteResult = {
  dry_run: boolean;
  action: WriteAction;
  entity_type: EntityKind;
  entity_id: number | null;
  title: string;
  endpoint: string;
  http_status: number | null;
  warnings: string[];
  payload?: WritePayloadMap;
  field_diffs?: FieldDiff[];
  inferred_fields?: Record<string, string>;
  attachments?: WriteAttachmentMeta[];
  batch_summary?: BatchSummaryItem[];
  created_id?: number;
  created_ids?: number[];
  uploaded_url?: string;
  inline_images?: WriteAttachmentMeta[];
};
