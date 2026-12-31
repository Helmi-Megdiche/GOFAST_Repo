import type { ErrorBody } from "@fastgo/contract";

/** Thrown when the request or its answer was lost (cut, timeout): the order may exist. */
export class NetworkError extends Error {
  constructor() {
    super("network");
    this.name = "NetworkError";
  }
}

/**
 * GH-143: the answer came after the person who asked signed out. The server may have done the work;
 * here it is a lost answer, and nobody else sees it.
 */
export class PersonLeftError extends NetworkError {
  constructor() {
    super();
    this.name = "PersonLeftError";
  }
}

/** 401: the session is gone. The caller redirects to sign-in (see unauthorized.ts). */
export class AuthRequiredError extends Error {
  constructor() {
    super("auth");
    this.name = "AuthRequiredError";
  }
}

/**
 * Any answer the UI has no message for. Carries the trace id for the error screen or the log, never
 * the server text.
 */
export class ServerError extends Error {
  constructor(
    readonly traceId: string | null,
    readonly reason: "server" | "tooManyAttempts" = "server",
  ) {
    super(reason);
    this.name = "ServerError";
  }
}

export type OrderFailure =
  | {
      kind: "refused";
      error:
        | "idempotencyConflict"
        | "quoteExpired"
        | "promoInvalid"
        | "outOfZone"
        | "phoneNotVerified"
        | "paymentNotAllowed"
        | "contractLimit"
        | "codNeedsContract"
        | "tooManyUnconfirmed"
        | "tooManyToRecipient"
        | "invoiceOverdue"
        | "creditLimitExceeded"
        | "freightPayerNotAccepted"
        | "returnFeeDue"
        | "slotPast"
        | "accountSuspended"
        | "orderInvalid"
        | "accountNotAllowed"
        | "accountExists";
    }
  | { kind: "signIn" }
  | { kind: "tooManyAttempts" }
  | { kind: "server"; traceId: string | null };

export function asErrorBody(value: unknown): ErrorBody | null {
  if (typeof value !== "object" || value === null) return null;
  const error = (value as { error?: unknown }).error;
  if (typeof error !== "object" || error === null) return null;
  return typeof (error as { code?: unknown }).code === "string" ? (value as ErrorBody) : null;
}

/** The trace id of an error answer, for the error screen or the log. Never the server text. */
export function traceIdOf(value: unknown): string | null {
  return asErrorBody(value)?.error.trace_id ?? null;
}

/** The form inputs a 400 points at (names only, never the server text), in order, no duplicates. */
export function fieldNamesOf(value: unknown): string[] {
  const fields = asErrorBody(value)?.error.fields ?? [];
  return [...new Set(fields.map((field) => field.name))];
}

type Refusal = Extract<OrderFailure, { kind: "refused" }>["error"];

/** The 422 reasons of POST /v1/orders. A reason about the price asks for a new quote. */
const RULE_REASONS: Record<string, Refusal> = {
  outOfZone: "outOfZone",
  phoneRequired: "phoneNotVerified",
  quoteChanged: "quoteExpired",
  addressMismatch: "quoteExpired",
  priceUnavailable: "quoteExpired",
  contractRequired: "paymentNotAllowed",
  invoiceOverdue: "invoiceOverdue",
  creditLimitExceeded: "creditLimitExceeded",
  freightPayerRequired: "freightPayerNotAccepted",
  returnFeeDue: "returnFeeDue",
  slotInvalid: "slotPast",
  accountSuspended: "accountSuspended",
  promoInvalid: "promoInvalid",
  tooManyUnconfirmed: "tooManyUnconfirmed",
  tooManyToRecipient: "tooManyToRecipient",
};

/** R104: what needs the contract depends on the field; any other one is the payment on account. */
const NEEDS_CONTRACT: Record<string, Refusal> = {
  account: "contractLimit",
  "parcel.cod_millimes": "codNeedsContract",
};

const refused = (error: Refusal): OrderFailure => ({ kind: "refused", error });

/**
 * ErrorBody of POST /v1/orders to the UI errors. Server text is never shown. "refused" means no
 * order exists; "server" and "tooManyAttempts" may hide one, so the same key and bytes are kept.
 */
export function mapOrderFailure(status: number, value: unknown): OrderFailure {
  const body = asErrorBody(value);
  const traceId = traceIdOf(value);
  const code = body?.error.code;
  if (status === 401 || code === "AUTH_REQUIRED") return { kind: "signIn" };
  if (status === 429 || code === "TOO_MANY_ATTEMPTS") return { kind: "tooManyAttempts" };
  if (code === "KEY_REUSED") return refused("idempotencyConflict");
  // 404: the quote is unknown (purged), 410: it expired. Both are priced again (R205).
  if (code === "NOT_FOUND" || code === "QUOTE_EXPIRED") return refused("quoteExpired");
  if (code === "VALIDATION_FAILED") return refused("orderInvalid");
  if (code === "ACCESS_DENIED") return refused("accountNotAllowed");
  if (code === "RULE_REFUSED") {
    for (const field of body?.error.fields ?? []) {
      // The server no longer takes this proof (used, expired or for another phone): a new code.
      if (field.name === "phone_check_id" && field.reason === "invalid") {
        return refused("phoneNotVerified");
      }
      // CMD-03: only of the sender's phone.
      if (field.name === "sender.phone" && field.reason === "accountExists") {
        return refused("accountExists");
      }
      const contract = field.reason === "contractRequired" ? NEEDS_CONTRACT[field.name] : undefined;
      const mapped = contract ?? RULE_REASONS[field.reason];
      if (mapped) return refused(mapped);
    }
    return refused("orderInvalid");
  }
  return { kind: "server", traceId };
}
