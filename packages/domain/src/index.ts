export * from "./actions.js";
export * from "./models.js";
export * from "./transitions.js";

// 错误分类由整个依赖图共享，避免协议层反向依赖终端层。
export const exitCodes = {
  INTERNAL_ERROR: 1,
  PROTOCOL_INTEGRITY_ERROR: 1,
  PROTOCOL_PARSE_ERROR: 1,
  INVALID_ARGUMENT: 2,
  EMPTY_INPUT: 2,
  VALIDATION_ERROR: 2,
  SKILL_TARGET_EXISTS: 2,
  CAPABILITY_UNSUPPORTED: 2,
  AUTH_REQUIRED: 3,
  SESSION_EXPIRED: 3,
  CONFIG_INVALID: 4,
  POLICY_DENIED: 4,
  SECURITY_CROSS_ORIGIN_REDIRECT: 4,
  FORBIDDEN: 4,
  NOT_FOUND: 5,
  STATE_CONFLICT: 6,
  NETWORK_ERROR: 7,
  RATE_LIMITED: 7,
  SERVER_ERROR: 7,
  WRITE_RESULT_UNKNOWN: 8,
} as const;

export type ErrorCode = keyof typeof exitCodes;

export class CliError extends Error {
  readonly exitCode: number;
  constructor(
    readonly code: ErrorCode,
    message: string = code,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.exitCode = exitCodes[code];
  }
}

export function checkId(value: unknown): number {
  if (
    (typeof value !== "string" && typeof value !== "number") ||
    !/^[1-9]\d{0,9}$/.test(String(value))
  ) {
    throw new CliError("INVALID_ARGUMENT", "单号必须是 1 至 10 位正整数");
  }
  return Number(value);
}
