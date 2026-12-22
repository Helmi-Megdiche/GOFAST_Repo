import { CODE_RESEND_DELAY_MS } from "@fastgo/domain";
import { asErrorBody } from "./errors";

/** The answers every code route shares (phone checks, e-mail checks). */

/** 429: one wait. Retry-After in seconds; missing or unreadable gives the resend delay (RV-07). */
export function waitAfter(response: Response, now: () => number) {
  const seconds = Number(response.headers.get("retry-after"));
  const ms = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : CODE_RESEND_DELAY_MS;
  return { status: "wait", retryAt: new Date(now() + ms).toISOString() } as const;
}

/** The first field error of an answer: the reason the client maps to its own text. */
export function firstField(value: unknown) {
  return asErrorBody(value)?.error.fields?.[0] ?? null;
}

/** The refusal of a typed code (429 locked, 422 wrong, expired, noCode), or null for anything else. */
export function codeRefusal(response: Response, error: unknown, now: () => number) {
  if (response.status === 429) {
    return { status: "locked", retryAt: waitAfter(response, now).retryAt } as const;
  }
  if (response.status !== 422) return null;
  const field = firstField(error);
  if (field?.reason === "wrong") {
    return { status: "wrong", attemptsLeft: field.details?.attempts_left ?? 0 } as const;
  }
  if (field?.reason === "expired") return { status: "expired" } as const;
  if (field?.reason === "noCode") return { status: "noCode" } as const;
  return null;
}
