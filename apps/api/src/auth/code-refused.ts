import { ApiError } from "../http/errors.ts";
import type { VerifyResult } from "./phone-check.ts";

/** A wrong, expired or missing code is a refusal on `field`; too many wrong codes are 429. */
export function codeRefused(r: Extract<VerifyResult, { ok: false }>, field: string): ApiError {
  if (r.reason === "locked")
    return new ApiError("TOO_MANY_ATTEMPTS", [], Math.max(1, Math.ceil(r.retryAfterMs / 1000)));
  // The contract puts the number on the field (FieldError.details), never at the top of the error.
  return new ApiError("RULE_REFUSED", [
    { name: field, reason: r.reason, details: { attempts_left: r.attemptsLeft } },
  ]);
}
