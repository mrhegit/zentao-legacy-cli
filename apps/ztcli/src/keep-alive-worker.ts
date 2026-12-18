#!/usr/bin/env node
import { failure, metadata } from "@ztcli/cli-shared";
import { CliError } from "@ztcli/domain";
import { runKeepAlive } from "./keep-alive.js";

const rawArgs = process.argv.slice(2);
const [generation, mode] = rawArgs[0] === "--keep-alive-worker" ? rawArgs.slice(1) : rawArgs;

if (!generation) {
  const { exit, envelope } = failure(
    metadata("ztcli", "read"),
    new CliError("INVALID_ARGUMENT", "缺少保活进程标识"),
  );
  process.exitCode = exit;
  process.stdout.write(`${JSON.stringify(envelope)}\n`);
} else {
  try {
    await runKeepAlive(generation, mode === "start");
  } catch {
    process.exitCode = 1;
  }
}
