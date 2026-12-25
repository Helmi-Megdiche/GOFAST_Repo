import type { components } from "@fastgo/contract";

export type ErrorCode = components["schemas"]["ErrorCode"];
export type FieldError = components["schemas"]["FieldError"];

export const STATUS_OF: Record<ErrorCode, number> = {
  VALIDATION_FAILED: 400,
  AUTH_REQUIRED: 401,
  ACCESS_DENIED: 403,
  SAME_ACTOR: 403,
  NOT_FOUND: 404,
  STATE_CONFLICT: 409,
  KEY_REUSED: 409,
  QUOTE_EXPIRED: 410,
  RULE_REFUSED: 422,
  TOO_MANY_ATTEMPTS: 429,
  PROVIDER_UNAVAILABLE: 503,
  INTERNAL_ERROR: 500,
};

/**
 * #139 and #193: the one 409 any write may answer (openapi.yaml, info): the request could not be done now (a database lock
 * not given in time, a deadlock, or a call with the same Idempotency-Key still running); ask again with the same key.
 */
export const BUSY_FIELDS: readonly FieldError[] = Object.freeze([
  Object.freeze({ name: "request", reason: "busy" }),
]);

/**
 * GH-438 (R202): the first call of this Idempotency-Key wrote something and its answer could not be kept. Nothing is done again:
 * the caller reads the list or the item before it sends with a new key.
 */
export const ANSWER_LOST_FIELDS: readonly FieldError[] = Object.freeze([
  Object.freeze({ name: "request", reason: "answerLost" }),
]);

/** Thrown by handlers and guards; the filter turns it into the contract's error body. */
export class ApiError extends Error {
  readonly status: number;
  constructor(
    readonly code: ErrorCode,
    readonly fields: readonly FieldError[] = [],
    readonly retryAfterSeconds?: number,
  ) {
    super(code);
    this.status = STATUS_OF[code];
  }
}
