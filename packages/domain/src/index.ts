export * from "./actions.js";
export * from "./models.js";
export * from "./transitions.js";

// 错误分类由整个只读依赖图共享，避免协议层反向依赖终端层。
export const exitCodes = {
  INTERNAL_ERROR: 1,
  PROTOCOL_INTEGRITY_ERROR: 1,
  PROTOCOL_PARSE_ERROR: 1,
  INVALID_ARGUMENT: 2,
  EMPTY_INPUT: 2,
  VALIDATION_ERROR: 2,
  IF_MATCH_REQUIRED: 2,
  CONFIG_FORBIDDEN_KEY: 2,
  SKILL_TARGET_EXISTS: 2,
  UNKNOWN_REQUIRED_CUSTOM_FIELD: 2,
  AUTH_REQUIRED: 3,
  SESSION_EXPIRED: 3,
  POLICY_INVALID: 4,
  POLICY_DENIED: 4,
  DLP_BLOCKED: 4,
  SECURITY_CROSS_ORIGIN_REDIRECT: 4,
  GITIGNORE_MISSING: 4,
  FORBIDDEN: 4,
  NOT_FOUND: 5,
  STATE_CONFLICT: 6,
  IF_MATCH_MISMATCH: 6,
  PLAN_EXPIRED: 6,
  NETWORK_ERROR: 7,
  RATE_LIMITED: 7,
  CIRCUIT_OPEN: 7,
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
