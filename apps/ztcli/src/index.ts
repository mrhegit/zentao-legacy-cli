#!/usr/bin/env node

declare const __ZTCLI_VERSION__: string | undefined;

async function resolveCliVersion(): Promise<string> {
  if (typeof __ZTCLI_VERSION__ === "string") {
    return __ZTCLI_VERSION__;
  }
  const { readFileSync } = await import("node:fs");
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    version: string;
  };
  return pkg.version;
}

const args = process.argv.slice(2);

if (args.length === 1 && (args[0] === "--version" || args[0] === "-V")) {
  process.stdout.write(`${await resolveCliVersion()}\n`);
} else if (args[0] === "--keep-alive-worker") {
  if (!args[1]) {
    const [{ failure, metadata }, { CliError }] = await Promise.all([
      import("@ztcli/cli-shared"),
      import("@ztcli/domain"),
    ]);
    const { exit, envelope } = failure(
      metadata("ztcli", "read"),
      new CliError("INVALID_ARGUMENT", "缺少保活进程标识"),
    );
    process.exitCode = exit;
    process.stdout.write(`${JSON.stringify(envelope)}\n`);
  } else {
    try {
      const { runKeepAlive } = await import("./keep-alive.js");
      await runKeepAlive(args[1], args[2] === "start");
    } catch {
      process.exitCode = 1;
    }
  }
} else {
  const { runCli } = await import("./cli.js");
  await runCli(process.argv);
}
