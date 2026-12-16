import type { Meta } from "@ztcli/cli-shared";
import type { WriteCommandInput } from "@ztcli/protocol-write";
import type { Command } from "commander";

export type WriteMeta = Meta<"write" | "dry-run">;

export type WriteCommandGroups = {
  task: Command;
  bug: Command;
  story: Command;
  file: Command;
};

export type WriteInputBuilder = (meta: WriteMeta) => Promise<WriteCommandInput> | WriteCommandInput;

export type WriteRunner = (
  metaCommand: string,
  buildInput: WriteInputBuilder,
  opts: Record<string, unknown>,
  ids?: string[],
) => Promise<void> | void;

export type WriteRegisterContext = {
  program: Command;
  groups: WriteCommandGroups;
  runWrite: WriteRunner;
};
