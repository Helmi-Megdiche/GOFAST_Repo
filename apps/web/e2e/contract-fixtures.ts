import type { ErrorBody, ErrorCode, components } from "@fastgo/contract";

/**
 * Small builders for fake `/v1` answers that the contract allows (#183 change 2). Fake values only.
 */

/** A fake, stable UUID v4 (`format: uuid` in the contract). */
export const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** The code each error status carries: the contract pins one code per status (409 has two). */
const CODE_BY_STATUS: Record<number, ErrorCode> = {
  400: "VALIDATION_FAILED",
  401: "AUTH_REQUIRED",
  403: "ACCESS_DENIED",
  404: "NOT_FOUND",
  409: "STATE_CONFLICT",
  410: "QUOTE_EXPIRED",
  422: "RULE_REFUSED",
  429: "TOO_MANY_ATTEMPTS",
  500: "INTERNAL_ERROR",
  503: "PROVIDER_UNAVAILABLE",
};

type Field = components["schemas"]["ErrorInfo"]["fields"][number];

/** The error body the API sends for `status`. 409 is STATE_CONFLICT unless `code` says KEY_REUSED. */
export function apiError(
  status: number,
  fields: Field[] = [],
  code: ErrorCode = CODE_BY_STATUS[status] ?? "INTERNAL_ERROR",
): ErrorBody {
  return { error: { code, message: "Fake error.", fields, trace_id: `tr-${status}` } };
}

export const NOTIFICATIONS: components["schemas"]["NotificationPrefs"] = {
  sms: true,
  email: false,
  offers: false,
};

/** GET /v1/orders/{id}/chat with nothing to show (ESP-07): C03 reads it on every order. */
export const CLOSED_CHAT: components["schemas"]["OrderChat"] = {
  state: "closed",
  driver_first_name: null,
  unread: 0,
  messages: [],
};
