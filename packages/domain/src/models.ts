export type EntityKind = "task" | "story" | "bug";
export type UserRef = { account: string; realname: string };
export type EntityRef = { id: number; name: string };

export type ChildTask = {
  id: number;
  name: string;
  status: string;
  assigned_to: UserRef | null;
  consumed: number;
  left: number;
};

export type Summary = {
  id: number;
  title: string;
  status: string;
  type: string;
  priority: number | null;
  severity: number | null;
  project: EntityRef | null;
  product: EntityRef | null;
  module: EntityRef | null;
  assigned_to: UserRef | null;
  opened_by: UserRef | null;
  opened_date: string | null;
  last_edited_date: string | null;
  deadline: string | null;
  estimate: number;
  consumed: number;
  left: number;
  story_id: number | null;
  story_version: number | null;
  task_id: number | null;
  version: number | null;
  deleted: boolean;
  confirmed?: boolean;
  parent_id?: number | null;
  mode?: string | null;
  opened_build?: string[];
  resolution?: string | null;
  resolved_build?: string | null;
  activated_count?: number;
  execution_id?: number | null;
  est_started?: string | null;
  real_started?: string | null;
  from_bug?: number | null;
  stage?: string | null;
  plan?: EntityRef | null;
  branch?: number | null;
  source?: string | null;
};

export type HistoryEntry = {
  id: number;
  actor: UserRef | null;
  action: string;
  date: string | null;
  comment: string;
  changes: { field: string; old: string; new: string; diff: string }[];
};

export type Detail = Summary & {
  description: string;
  spec: string;
  verify: string;
  steps: string;
  children?: ChildTask[];
  story?: Story | null;
  mailto?: string[];
  duplicate_bug?: number | null;
  os?: string | null;
  browser?: string | null;
  history: HistoryEntry[];
  files: { id: number; title: string; extension: string; size: number }[];
  efforts: {
    id: number;
    account: UserRef | null;
    date: string | null;
    work: string;
    consumed: number;
    left: number;
  }[];
};

export type Story = Detail;
export type Task = Detail & {
  children?: ChildTask[];
};
export type Bug = Detail & {
  story_id: number | null;
  task_id: number | null;
  story?: Story | null;
};

export function storyVersionDrift(item: Detail, story: Detail | null): boolean | null {
  if (
    !story ||
    item.story_id !== story.id ||
    item.story_version === null ||
    story.version === null
  ) {
    return null;
  }
  return item.story_version !== story.version;
}
