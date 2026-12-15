import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { homedir, tmpdir } from "node:os";
import { PassThrough } from "node:stream";

// 只在子进程运行。确认配置和临时文件都落在测试目录，网络只能去本轮的本地端口。
assert.equal(homedir(), process.cwd());
assert.equal(tmpdir(), process.cwd());
const port = Number(process.env.MOCK_PORT);
assert(Number.isInteger(port) && port > 0 && port < 65536);
const expectedPassword = process.env.MOCK_PASSWORD ?? "example-only";
const original = globalThis.fetch;
globalThis.fetch = async (input, opts) => {
  const url = new URL(input);
  assert.equal(url.origin, "https://zentao.example.invalid");
  assert.equal(opts.redirect, "manual");
  assert(!url.searchParams.has("zentaosid"));
  if (opts.method === "POST") {
    assert.equal(url.pathname, "/user-login.json");
    assert.equal(opts.body.get("account"), "demo");
    assert.equal(opts.body.get("password"), expectedPassword);
  } else {
    assert.equal(opts.method ?? "GET", "GET");
    assert.match(opts.headers.Cookie, /^zentaosid=[!#$%&'()*+\-./0-9:<=>?@A-Z[\]^_`a-z{|}~]+$/);
  }
  const { dispatcher, ...local } = opts;
  assert(dispatcher && typeof dispatcher.dispatch === "function");
  return original(`http://127.0.0.1:${port}${url.pathname}${url.search}`, local);
};

// 通过测试进程的 ESM 加载器替换整个原生模块。发行包内没有测试凭据入口。
registerHooks({
  resolve(name, context, next) {
    if (name === "@napi-rs/keyring")
      return { shortCircuit: true, url: new URL("./keyring.mock.mjs", import.meta.url).href };
    return next(name, context);
  },
});
if (process.platform === "win32") {
  const exec = childProcess.execFileSync;
  childProcess.execFileSync = (file, ...args) => {
    if (file.endsWith("powershell.exe") && args[0].at(-1).includes("ZTCLI_ACL_FILE")) {
      assert(args[1].env.ZTCLI_ACL_FILE.startsWith(process.cwd()));
      return Buffer.alloc(0);
    }
    return exec(file, ...args);
  };
  syncBuiltinESMExports();
}
if (process.env.MOCK_TTY === "1") {
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => input;
  Object.defineProperty(process, "stdin", { value: input });
  process.stderr.isTTY = true;
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, ...args) => {
    if (String(chunk).includes("账号 ")) setImmediate(() => input.write("demo\r"));
    if (String(chunk).includes("密码（不回显）"))
      setImmediate(() => input.write(`${expectedPassword}\r`));
    return write(chunk, ...args);
  };
}
