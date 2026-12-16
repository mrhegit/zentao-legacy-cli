import type { Detail, WriteAction } from "@ztcli/domain";
import type { FormCsrfToken, FormProbe, Reader } from "@ztcli/protocol-read";
import type { Config } from "@ztcli/security";
import type { PrepareAttachmentsResult } from "./attachments.js";
import type { WritePayloadMap } from "./transport.js";
import type { BatchSummaryItem, FieldDiff, WriteCommandInput } from "./types.js";

export type HandlerPrepareContext = {
  config: Config;
  account: string;
  reader: Reader;
  workspaceDir?: string | undefined;
  markdownImages?: Map<string, string> | undefined;
};

export type PreparedActionPlan = {
  entityId: number | null;
  title: string;
  detail?: Detail | undefined;
  parentDetail?: Detail | undefined;
  containerId?: number | undefined;
  formProbe: FormProbe;
  csrfTokens: FormCsrfToken[];
  refererPath: string;
  endpoint: string;
  payload: WritePayloadMap;
  warnings: string[];
  fieldDiffs?: FieldDiff[] | undefined;
  inferredFields?: Record<string, string> | undefined;
  batchSummary?: BatchSummaryItem[] | undefined;
  attachments: PrepareAttachmentsResult;
  forceMultipart?: boolean | undefined;
  fileFieldName?: string | undefined;
};

export type WriteActionHandler<TInput extends WriteCommandInput = WriteCommandInput> = {
  action: TInput["action"];
  validateInput(input: TInput): void;
  prepare(input: TInput, ctx: HandlerPrepareContext): Promise<PreparedActionPlan>;
};

export type HandlerRegistry = {
  [A in WriteAction]: WriteActionHandler<Extract<WriteCommandInput, { action: A }>>;
};
