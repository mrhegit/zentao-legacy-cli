import { runInNewContext } from "node:vm";
import { CliError } from "@ztcli/domain";
import type { Policy } from "@ztcli/security";

export type DlpScanResult = { passed: true } | { passed: false; rules: string[] };

const ZERO_WIDTH_PATTERN =
  /[\u034f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\u{e0000}-\u{e007f}]/gu;

const BUILTIN_RULES: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  // 云厂商与开发平台密钥
  { name: "cloud_aws_key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: "cloud_aliyun_key", pattern: /\bLTAI[a-zA-Z0-9]{12,20}\b/ },
  { name: "cloud_tencent_key", pattern: /\bAKID[a-zA-Z0-9]{32}\b/ },
  {
    name: "platform_github_token",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9_]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/,
  },
  {
    name: "platform_ai_key",
    pattern: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/,
  },
  {
    name: "im_webhook_token",
    pattern:
      /https?:\/\/(?:open\.(?:feishu\.cn|larksuite\.com)\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9-]{16,}|oapi\.dingtalk\.com\/robot\/send\?[^\s]*access_token=[A-Za-z0-9]{16,}|qyapi\.weixin\.qq\.com\/cgi-bin\/webhook\/send\?[^\s]*key=[A-Za-z0-9-]{16,})/i,
  },
  // 会话、令牌与私钥
  { name: "auth_bearer_token", pattern: /\bBearer\s+\S+/i },
  {
    name: "auth_jwt",
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  },
  { name: "auth_zentaosid", pattern: /\bzentaosid\s*=\s*[A-Za-z0-9_-]{12,}\b/i },
  {
    name: "private_key_block",
    pattern: /-----BEGIN\s+[A-Z0-9 ]*PRIVATE KEY-----/,
  },
  // URL 内嵌凭据、查询串密钥与行内 JSON/KV 敏感值
  {
    name: "http_url_credentials",
    pattern: /https?:\/\/[^\s:@/]+:[^\s@/]+@/i,
  },
  {
    name: "url_query_secret",
    pattern: /[?&](?:api_?key|access_?token|token|secret|password|sig)=[^\s&#]{8,}/i,
  },
  {
    name: "inline_secret_kv",
    pattern:
      /(?:"?password"?|"?secret"?|"?api_?key"?|"?access_?token"?)\s*[:=]\s*["']?[^\s"',}]{8,}/i,
  },
  // 数据库与中间件连接串
  {
    name: "db_connection_string",
    pattern:
      /\b(?:mysql|postgres(?:ql)?|mongodb(?:\+srv)?|rediss?|amqps?):\/\/[^\s:@/]+:[^\s@/]+@[^\s/]+/i,
  },
];

// 逐行匹配 .env 风格行首敏感键值对，避免多行回溯。
const ENV_SECRET_LINE =
  /^[ \t]*(?:export[ \t]+)?[A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|PWD|API_KEY|APIKEY|PRIVATE_KEY|ACCESS_KEY|AUTH_KEY|CLIENT_SECRET|DB_PASS|DATABASE_URL|REDIS_URL|MONGO_URL|DSN|SESSION_KEY|COOKIE|CREDENTIAL)[A-Z0-9_]*[ \t]*=[ \t]*["']?[^\s"'#]{6,}["']?/i;

const HEX40_PATTERN = /^[0-9a-f]{40}$/i;
const URL_PATTERN = /^https?:\/\/\S+$/i;
const PATH_LIKE_PATTERN = /^\/(?:[\w.-]+\/)+[\w.-]*$/;

function normalizeForScan(text: string): string {
  return text.replace(ZERO_WIDTH_PATTERN, "").replace(/\p{Variation_Selector}/gu, "");
}

function shannonEntropy(input: string): number {
  if (input.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const ch of input) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  const len = input.length;
  for (const count of counts.values()) {
    const p = count / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function trimTokenDelimiters(raw: string): string {
  return raw.replace(/^[\s"'`([<{,;]+|[\s"'`)\]}>.,;!?]+$/g, "");
}

function hasHighEntropyToken(text: string, threshold: number): boolean {
  const tokens = text.split(/\s+/);
  let previous = "";
  for (const raw of tokens) {
    const cleaned = trimTokenDelimiters(raw);
    if (cleaned.length >= 24) {
      const isUrl = URL_PATTERN.test(cleaned) || PATH_LIKE_PATTERN.test(cleaned);
      const isCommitHash =
        (previous.toLowerCase() === "commit" && HEX40_PATTERN.test(cleaned)) ||
        /^commit:[0-9a-f]{40}$/i.test(cleaned);
      if (
        !isUrl &&
        !isCommitHash &&
        /[A-Z]/.test(cleaned) &&
        /[a-z]/.test(cleaned) &&
        /[0-9]/.test(cleaned) &&
        shannonEntropy(cleaned) >= threshold
      ) {
        return true;
      }
    }
    previous = cleaned;
  }
  return false;
}

// 统计所有 Markdown 围栏代码块（``` 或 ~~~）的总字节数；未闭合围栏统计至段尾以防绕过。
function measureCodeBlockBytes(texts: string[]): number {
  let totalBytes = 0;
  for (const text of texts) {
    const lines = text.split(/\r?\n/);
    let fenceChar: "`" | "~" | null = null;
    let fenceLen = 0;
    for (const line of lines) {
      const trimmed = line.trimStart();
      if (fenceChar === null) {
        const openMatch = /^(`{3,}|~{3,})/.exec(trimmed);
        if (openMatch) {
          const marker = openMatch[1];
          fenceChar = marker[0] as "`" | "~";
          fenceLen = marker.length;
          totalBytes += Buffer.byteLength(line, "utf8");
        }
      } else {
        totalBytes += Buffer.byteLength(line, "utf8");
        const closePattern = fenceChar === "`" ? /^`{3,}\s*$/ : /^~{3,}\s*$/;
        if (closePattern.test(trimmed) && trimmed.trim().length >= fenceLen) {
          fenceChar = null;
          fenceLen = 0;
        }
      }
    }
  }
  return totalBytes;
}

function readQuantifierLength(
  pattern: string,
  index: number,
): { length: number; repeats: boolean } {
  const ch = pattern[index];
  if (ch === "+" || ch === "*") {
    const lazy = pattern[index + 1] === "?" ? 1 : 0;
    return { length: 1 + lazy, repeats: true };
  }
  if (ch === "?") {
    const lazy = pattern[index + 1] === "?" ? 1 : 0;
    return { length: 1 + lazy, repeats: false };
  }
  if (ch === "{") {
    const match = /^\{(\d+)(?:,(\d*))?\}\??/.exec(pattern.slice(index));
    if (match) {
      const min = Number(match[1]);
      const maxStr = match[2];
      const repeats = maxStr === undefined ? min > 1 : maxStr === "" || Number(maxStr) > 1;
      return { length: match[0].length, repeats };
    }
  }
  return { length: 0, repeats: false };
}

// 使用分组栈在 O(N) 时间内拦截任意深度的嵌套重复量词（如 ((a)+)+、(a+)*）与反向引用，防止 ReDoS。
function isCustomPatternStructurallySafe(pattern: string): boolean {
  if (pattern.length === 0 || pattern.length > 256) return false;
  if (/\\[1-9]/.test(pattern)) return false;

  const groupStack: Array<{ hasRepeat: boolean }> = [];
  let inCharClass = false;

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (inCharClass) {
      if (ch === "]") inCharClass = false;
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      continue;
    }
    if (ch === "(") {
      groupStack.push({ hasRepeat: false });
      continue;
    }
    if (ch === ")") {
      const closed = groupStack.pop();
      if (!closed) return false;
      const quant = readQuantifierLength(pattern, i + 1);
      if (quant.length > 0) {
        if (closed.hasRepeat && quant.repeats) return false;
        if (quant.repeats && groupStack.length > 0) {
          const parent = groupStack.at(-1);
          if (parent) parent.hasRepeat = true;
        }
        i += quant.length;
      } else if (closed.hasRepeat && groupStack.length > 0) {
        const parent = groupStack.at(-1);
        if (parent) parent.hasRepeat = true;
      }
      continue;
    }
    const quant = readQuantifierLength(pattern, i);
    if (quant.length > 0) {
      if (quant.repeats && groupStack.length > 0) {
        const current = groupStack.at(-1);
        if (current) current.hasRepeat = true;
      }
      i += quant.length - 1;
    }
  }
  return !inCharClass && groupStack.length === 0;
}

// 在独立沙箱上下文中以固定超时执行自定义正则，彻底隔离 ReDoS 风险。
function testCustomPatternSafe(pattern: string, text: string): "matched" | "unmatched" | "unsafe" {
  if (!isCustomPatternStructurallySafe(pattern)) return "unsafe";
  try {
    const matched = runInNewContext(
      "new RegExp(pattern, 'u').test(input)",
      { pattern, input: text },
      { timeout: 100 },
    );
    return matched === true ? "matched" : "unmatched";
  } catch {
    return "unsafe";
  }
}

export function scanOutboundDlp(policy: Policy, texts: string[]): DlpScanResult {
  const rules = new Set<string>();
  let totalBytes = 0;

  for (const text of texts) {
    totalBytes += Buffer.byteLength(text, "utf8");
    const normalized = normalizeForScan(text);

    for (const rule of BUILTIN_RULES) {
      if (rule.pattern.test(normalized)) {
        rules.add(rule.name);
      }
    }

    for (const line of normalized.split(/\r?\n/)) {
      if (ENV_SECRET_LINE.test(line)) {
        rules.add("env_secret_kv");
        break;
      }
    }

    if (hasHighEntropyToken(normalized, policy.dlp.entropy_threshold)) {
      rules.add("high_entropy_secret");
    }

    for (let i = 0; i < policy.dlp.custom_blocked_patterns.length; i++) {
      const pattern = policy.dlp.custom_blocked_patterns[i];
      if (!pattern) continue;
      const verdict = testCustomPatternSafe(pattern, normalized);
      if (verdict === "matched") {
        rules.add(`custom_pattern_${i}`);
      } else if (verdict === "unsafe") {
        // 策略中自定义正则异常或存在 ReDoS 风险时按 Fail-Closed 阻断
        rules.add(`custom_pattern_unsafe_${i}`);
      }
    }
  }

  if (totalBytes > policy.dlp.max_text_bytes) {
    rules.add("max_text_bytes_exceeded");
  }

  const codeBlockBytes = measureCodeBlockBytes(texts);
  if (codeBlockBytes > policy.dlp.max_code_block_bytes) {
    rules.add("max_code_block_bytes_exceeded");
  }

  if (rules.size > 0) {
    return { passed: false, rules: [...rules] };
  }
  return { passed: true };
}

export function assertOutboundDlp(policy: Policy, texts: string[]): void {
  const result = scanOutboundDlp(policy, texts);
  if (!result.passed) {
    throw new CliError("DLP_BLOCKED", "出站文本命中敏感信息防泄露规则，已阻止提交", {
      rules: result.rules,
    });
  }
}
