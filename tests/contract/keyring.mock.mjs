import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const ALLOWED_SERVICES = new Set(["ztcli.session.v1", "ztcli.credential.v1"]);
const waitBuffer = new Int32Array(new SharedArrayBuffer(4));

function pauseMs(ms) {
  Atomics.wait(waitBuffer, 0, 0, ms);
}

function storePath() {
  return process.env.ZTCLI_MOCK_KEYRING_FILE || join(tmpdir(), "ztcli-mock-keyring.json");
}

function readStore() {
  const file = storePath();
  for (let i = 0; i < 6; i++) {
    if (!existsSync(file)) return {};
    try {
      const raw = readFileSync(file, "utf8");
      if (!raw.trim()) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch (error) {
      if (i === 5) throw error;
      pauseMs(15);
    }
  }
  return {};
}

function writeStore(data) {
  const file = storePath();
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
  try {
    for (let i = 0; i < 6; i++) {
      try {
        renameSync(tmp, file);
        return;
      } catch (error) {
        if (i === 5) throw error;
        pauseMs(15);
      }
    }
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw error;
  }
}

// 基于临时文件的持久化双服务凭据桩，供多子进程 E2E 共享会话与独立密码状态。
export class Entry {
  #service;
  #name;

  constructor(service, name, opts) {
    assert(ALLOWED_SERVICES.has(service), `未预期的模拟凭据服务: ${service}`);
    assert.match(name, /^https:\/\/zentao\.example\.invalid\|[^\s|=;]+$/);
    assert.equal(opts?.linux?.store, "secret-service");
    this.#service = service;
    this.#name = name;
  }

  getPassword() {
    const store = readStore();
    const value = store[this.#service]?.[this.#name];
    return typeof value === "string" ? value : null;
  }

  setPassword(value) {
    assert.equal(typeof value, "string");
    const parsed = JSON.parse(value);
    if (this.#service === "ztcli.session.v1") {
      assert(typeof parsed.sid === "string" && parsed.sid.length > 0);
      assert(!value.includes("example-only"));
    } else {
      assert(typeof parsed.password === "string" && parsed.password.length > 0);
    }
    const store = readStore();
    if (!store[this.#service] || typeof store[this.#service] !== "object") {
      store[this.#service] = {};
    }
    store[this.#service][this.#name] = value;
    writeStore(store);
  }

  deletePassword() {
    const store = readStore();
    if (!store[this.#service] || !Object.hasOwn(store[this.#service], this.#name)) {
      return false;
    }
    delete store[this.#service][this.#name];
    writeStore(store);
    return true;
  }
}
