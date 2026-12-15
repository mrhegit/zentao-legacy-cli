import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("../", import.meta.url));
const app = join(root, "apps/ztcli-read");
const entry = join(app, "dist/ztcli-read.mjs");
const binEntry = join(app, "bin/ztcli-read.mjs");
const externalRuntimeDeps = new Set(["@napi-rs/keyring", "turndown", "undici"]);
const commands = [
  "auth",
  "doctor",
  "my",
  "task",
  "story",
  "bug",
  "file",
  "draft",
  "probe",
  "skill",
];
const libraries = ["commander", "cheerio", "turndown", "undici", "zod", "@napi-rs/keyring"];
const packages = ["domain", "security", "protocol-read", "cli-shared"];
const runtimeModules = new Set([...libraries, ...packages.map((name) => `@ztcli/${name}`)]);
const blocked =
  /protocol-write|ztcli-write|effort-createForObject|task-start|task-finish|bug-resolve|action-comment|story-create|story-change|--apply|--if-match|postForm|multipart\/form-data/i;
const client = join(root, "packages/protocol-read/src/client.ts");
const childProcessAllowed = new Set([
  join(root, "packages/security/src/policy.ts"),
  join(root, "packages/protocol-read/src/cache.ts"),
  join(root, "apps/ztcli-read/src/local.ts"),
  join(root, "packages/cli-shared/src/git.ts"),
]);
const vmAllowed = new Set([join(root, "packages/cli-shared/src/git.ts")]);
let loginCount = 0;
let readCount = 0;

// 独立验证实际依赖声明和导入语法，禁止开发包、相对路径或动态导入绕过工作区边界。
for (const name of [...packages, "ztcli-read"]) {
  const dir = name === "ztcli-read" ? app : join(root, "packages", name);
  const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  assert.equal(manifest.name, dir === app ? "@mrhegit/ztcli-read" : `@ztcli/${name}`);
  const deps = {
    ...manifest.dependencies,
    ...manifest.peerDependencies,
    ...manifest.optionalDependencies,
  };
  assert.doesNotMatch(JSON.stringify(manifest), /protocol-write|ztcli-write/i);
  if (dir === app) {
    assert.deepEqual(manifest.bin, { "ztcli-read": "./bin/ztcli-read.mjs" });
    const allowedReadFiles = new Set([
      "bin/ztcli-read.mjs",
      "dist/ztcli-read.mjs",
      "skills/",
      "README.md",
      "LICENSE",
    ]);
    assert(Array.isArray(manifest.files), "apps/ztcli-read/package.json 必须声明 files 白名单");
    for (const requiredFile of ["bin/ztcli-read.mjs", "dist/ztcli-read.mjs", "skills/"]) {
      assert(manifest.files.includes(requiredFile), `发布包 files 缺少必需条目: ${requiredFile}`);
    }
    for (const item of manifest.files) {
      assert(allowedReadFiles.has(item), `发布包 files 包含未获允许条目: ${item}`);
    }
    for (const [dep, spec] of Object.entries(deps)) {
      assert(externalRuntimeDeps.has(dep), `发布包运行时依赖仅允许外置依赖白名单: ${dep}`);
      assert.match(spec, /^\^?\d+\.\d+\.\d+$/, "禁止通过包别名或外部地址替换依赖");
    }
    for (const [dep, spec] of Object.entries(manifest.devDependencies ?? {})) {
      assert(runtimeModules.has(dep), `只读构建依赖未获允许 ${dep}`);
      if (dep.startsWith("@ztcli/")) assert.equal(spec, "workspace:*");
      else assert.match(spec, /^\^?\d+\.\d+\.\d+$/, "禁止通过包别名或外部地址替换依赖");
    }
  } else {
    for (const [dep, spec] of Object.entries(deps)) {
      assert(runtimeModules.has(dep), `只读依赖未获允许 ${dep}`);
      if (dep.startsWith("@ztcli/")) assert.equal(spec, "workspace:*");
      else assert.match(spec, /^\^?\d+\.\d+\.\d+$/, "禁止通过包别名或外部地址替换依赖");
    }
  }
  const declaredDeps = dir === app ? { ...deps, ...(manifest.devDependencies ?? {}) } : deps;
  const src = join(dir, "src");
  for (const item of readdirSync(src, { recursive: true, withFileTypes: true })) {
    const file = join(item.parentPath, item.name);
    assert(!item.isSymbolicLink(), "源码目录不允许符号链接");
    if (item.isDirectory()) continue;
    assert(file.endsWith(".ts"), "只读源码仅允许 TypeScript");
    const text = readFileSync(file, "utf8");
    assert.doesNotMatch(text, blocked, file);
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    assert.equal(source.parseDiagnostics.length, 0, `源码语法错误 ${file}`);
    function visit(node) {
      let spec = node.moduleSpecifier;
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword)
        spec = node.arguments[0];
      if (spec) {
        assert(ts.isStringLiteral(spec), "禁止动态拼接模块名");
        const target = spec.text;
        if (target.startsWith(".")) {
          assert(resolve(src, item.parentPath, target).startsWith(src + sep), "相对路径越出包源码");
        } else if (target.startsWith("node:")) {
          if (target === "node:dns") {
            assert.equal(file, client, `仅允许 client.ts 导入 node:dns: ${file}`);
            assert(
              ts.isImportDeclaration(node) &&
                node.importClause?.getText().replaceAll(/\s/g, "") === "{lookup}",
              "client.ts 仅允许从 node:dns 导入 { lookup }",
            );
          } else {
            assert(
              !/^node:(?:https?|http2|net|dns|dgram|module|worker_threads|inspector)(?:\/|$)/.test(
                target,
              ),
              `禁止旁路传输或动态执行 ${target}`,
            );
          }
          if (target === "node:child_process")
            assert(
              childProcessAllowed.has(file),
              `只读包禁止非白名单文件导入 child_process: ${file}`,
            );
          if (target === "node:vm")
            assert(vmAllowed.has(file), `只读包禁止非白名单文件导入 vm: ${file}`);
          if (target === "node:tls")
            assert.equal(
              node.importClause?.getText().replaceAll(/\s/g, ""),
              "{DEFAULT_MIN_VERSION}",
            );
        } else {
          assert(Object.hasOwn(declaredDeps, target), `未声明依赖 ${target}`);
          if (target === "undici") {
            assert.equal(file, client);
            if (ts.isImportDeclaration(node)) {
              const clause = node.importClause;
              assert(clause, "undici 仅允许具名导入");
              if (clause.isTypeOnly) {
                assert.equal(clause.getText().replaceAll(/\s/g, ""), "type{Dispatcher}");
              } else {
                assert(
                  clause.namedBindings && ts.isNamedImports(clause.namedBindings),
                  "undici 仅允许具名导入 Agent / EnvHttpProxyAgent",
                );
                for (const el of clause.namedBindings.elements) {
                  const imported = (el.propertyName ?? el.name).text;
                  if (el.isTypeOnly) assert.equal(imported, "Dispatcher");
                  else assert(["Agent", "EnvHttpProxyAgent"].includes(imported));
                }
              }
            } else {
              assert(ts.isCallExpression(node) && ts.isAwaitExpression(node.parent));
              const assignment = ts.isVariableDeclaration(node.parent.parent)
                ? node.parent.parent
                : node.parent.parent?.parent;
              assert(ts.isVariableDeclaration(assignment));
              const binding = assignment.name.getText().replaceAll(/\s/g, "");
              assert(
                [
                  "{EnvHttpProxyAgent}",
                  "{Agent,EnvHttpProxyAgent}",
                  "{EnvHttpProxyAgent,Agent}",
                ].includes(binding),
                `client.ts 仅允许从 undici 解构 { Agent, EnvHttpProxyAgent }，收到: ${binding}`,
              );
            }
          }
        }
      }
      if (file === client && ts.isFunctionDeclaration(node) && node.name?.text === "transport") {
        function checkTransport(inner) {
          if (
            (ts.isPropertyAssignment(inner) || ts.isShorthandPropertyAssignment(inner)) &&
            inner.name.getText() === "method"
          ) {
            assert.fail("transport() 不得注入 HTTP method 字段");
          }
          ts.forEachChild(inner, checkTransport);
        }
        checkTransport(node);
      }
      if (
        ts.isElementAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "process"
      ) {
        assert.fail(`禁止对 process 进行动态索引访问: ${file}`);
      }
      if (ts.isIdentifier(node)) {
        assert(
          ![
            "require",
            "WebSocket",
            "XMLHttpRequest",
            "EventSource",
            "eval",
            "Function",
            "globalThis",
            "global",
            "window",
            "getBuiltinModule",
            "binding",
            "_linkedBinding",
          ].includes(node.text),
          `禁止旁路或动态求值调用 ${node.text}`,
        );
        if (node.text === "fetch") {
          const call = node.parent;
          assert(
            file === client && ts.isCallExpression(call) && call.expression === node,
            "禁止协议客户端以外的 fetch",
          );
          const [url, options] = call.arguments;
          assert.equal(call.arguments.length, 2);
          assert(ts.isObjectLiteralExpression(options));
          const [spread, method, body] = options.properties;
          assert(ts.isSpreadAssignment(spread) && spread.expression.getText() === "options");
          if (method.name?.getText() === "method") {
            assert.equal(options.properties.length, 3);
            assert(
              ts.isBinaryExpression(url) &&
                url.operatorToken.kind === ts.SyntaxKind.PlusToken &&
                url.left.getText() === "policy.allowed_host" &&
                ts.isStringLiteral(url.right) &&
                url.right.text === "/user-login.json",
              "登录仅可访问固定站点的认证接口",
            );
            assert(ts.isStringLiteral(method.initializer) && method.initializer.text === "POST");
            assert.equal(body.name?.getText(), "body");
            assert.equal(
              body.initializer
                .getText()
                .replaceAll(/\s/g, "")
                .replaceAll(/,(?=[})])/g, ""),
              "newURLSearchParams({account,password})",
            );
            loginCount++;
          } else {
            assert.equal(options.properties.length, 2);
            assert.equal(url.getText().replaceAll(/\s/g, ""), "origin+path");
            assert.equal(method.name?.getText(), "headers");
            readCount++;
          }
        }
      }
      if (ts.isStringLiteralLike(node)) {
        assert.doesNotMatch(node.text, blocked);
        assert(
          !["fetch", "getBuiltinModule", "binding", "_linkedBinding"].includes(node.text),
          `禁止动态索引敏感全局或内建加载接口 ${node.text}: ${file}`,
        );
        if (/^(?:POST|PUT|DELETE|PATCH)$/i.test(node.text))
          assert(
            file === client &&
              node.text === "POST" &&
              ts.isPropertyAssignment(node.parent) &&
              node.parent.name.getText() === "method",
            "禁止业务写方法",
          );
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
}
assert.equal(loginCount, 1, "登录路径必须唯一");
assert.equal(readCount, 1, "只读网络请求须经过同一入口");

// 除源码外还必须直接检查实际交付的 ESM 文件，禁止拆分后的漏扫或外置工作区依赖。
assert.deepEqual(
  readdirSync(join(app, "dist")).filter((n) => /\.[cm]?js$/.test(n)),
  ["ztcli-read.mjs"],
);
const bundle = readFileSync(entry, "utf8");
assert.doesNotMatch(bundle, blocked);
assert.doesNotMatch(bundle, /getBuiltinModule|_linkedBinding|node:https?|node:net/);
assert.doesNotMatch(bundle, /["']@ztcli\//);
assert.equal(bundle.match(/["']POST["']/g)?.length, 1, "产物必须仅保留登录请求");
assert.equal(bundle.match(/\/user-login\.json/g)?.length, 1);
const file = ts.createSourceFile(entry, bundle, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
assert.equal(file.parseDiagnostics.length, 0, "构建产物语法错误");
for (const stmt of file.statements) {
  if (
    (ts.isExportDeclaration(stmt) &&
      (stmt.moduleSpecifier ||
        !stmt.exportClause ||
        !ts.isNamedExports(stmt.exportClause) ||
        stmt.exportClause.elements.length)) ||
    ts.isExportAssignment(stmt) ||
    stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
  ) {
    assert.fail("命令入口不应向外导出可调用 API");
  }
}

// 校验独立 npm bin 入口仅转发至单一已扫描产物，且使用 LF 换行兼容跨平台 shebang。
const binText = readFileSync(binEntry, "utf8");
assert(!binText.includes("\r"), "bin/ztcli-read.mjs 必须使用 LF 换行");
assert.equal(
  binText,
  '#!/usr/bin/env node\nimport "../dist/ztcli-read.mjs";\n',
  "bin/ztcli-read.mjs 仅允许转发至 dist/ztcli-read.mjs",
);
assert.doesNotMatch(binText, blocked);

// 仅启动帮助命令，隔离真实用户配置与凭据环境。
const home = mkdtempSync(join(tmpdir(), "ztcli-isolation-"));
try {
  for (const targetEntry of [entry, binEntry]) {
    const help = spawnSync(process.execPath, [targetEntry, "--help"], {
      cwd: home,
      windowsHide: true,
      encoding: "utf8",
      timeout: 10000,
      env: {
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: home,
        TEMP: home,
        TMP: home,
        SystemRoot: process.env.SystemRoot,
      },
    });
    assert.equal(help.status, 0, help.error?.message ?? help.stderr);
    const names = Array.from(
      help.stdout.matchAll(/^ {2}([a-z][a-z0-9-]*)\s/gm),
      (match) => match[1],
    );
    assert.deepEqual(names.sort(), commands.sort(), "顶级子命令必须严格匹配十项白名单");
    assert.deepEqual(readdirSync(home), [], "帮助命令不得写入任何配置");
  }
} finally {
  rmSync(home, { recursive: true, force: true });
}

console.log("只读隔离验证通过，依赖与源码合规，单一 ESM 无写入标识，10 项命令符合白名单。");
