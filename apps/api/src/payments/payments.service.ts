import type { components } from "@fastgo/contract";
import { isStorableTimestamp } from "@fastgo/domain";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";

// INV3 (FIN-05, R608, DR26): the offline payments of the accountant. The rules (who may, how much is due, the date, the settle of the invoice) are the
// database's (migration 0067, definers under the invoice writer role); this service checks what the body alone can say, in the order of the contract:
// a reference or a reason blank after trimming is a 400 `required` before any write, a date the database cannot read is a 400 `invalid` (RV-22).
// The clock is the API's (RV-08): it gives the instant of the payment and "today" in Africa/Tunis for the future-date rule.

export type PaymentOut = components["schemas"]["Payment"];
export type PaymentListOut = components["schemas"]["PaymentList"];
export type PaymentCreateIn = components["schemas"]["PaymentCreateRequest"];
export type PaymentCancelIn = components["schemas"]["PaymentCancelRequest"];
export type PaymentStatusOut = components["schemas"]["PaymentStatus"];
export type PaymentMethodReadOut = components["schemas"]["PaymentMethodRead"];

export type PaymentListQuery = {
  invoiceId?: string;
  customerId?: string;
  /** BO-10: a company id, or a private customer's account id. */
  customerRecordId?: string;
  status?: PaymentStatusOut;
  method?: PaymentMethodReadOut;
  /** Days in Africa/Tunis, `YYYY-MM-DD`. */
  from?: string;
  to?: string;
  cursor?: string;
  limit: number;
};

/** What the definer receives: the reference is trimmed, the instant is the API clock. */
export type PaymentEntry = {
  invoiceId: string;
  amountMillimes: number;
  method: PaymentCreateIn["method"];
  reference: string;
  paidOn: string;
  at: Date;
  /** R202: the scope of the keyed call (`scopeOf`), kept with the row; null without a key. */
  scope: string | null;
};

export interface PaymentsPort {
  create(actor: Actor, entry: PaymentEntry): Promise<PaymentOut>;
  /** null when the payment does not exist. */
  cancel(actor: Actor, id: string, reason: string, at: Date): Promise<PaymentOut | null>;
  /** `"badCursor"` when the cursor is not one this port gave. */
  list(actor: Actor, q: PaymentListQuery): Promise<PaymentListOut | "badCursor">;
}

const invalid = (name: string): ApiError =>
  new ApiError("VALIDATION_FAILED", [{ name, reason: "invalid" }]);

export class PaymentsService {
  private readonly now: () => Date;
  constructor(private readonly d: { port: PaymentsPort; now?: () => Date }) {
    this.now = d.now ?? (() => new Date());
  }

  async create(
    actor: Actor,
    body: PaymentCreateIn,
    scope: string | null = null,
  ): Promise<PaymentOut> {
    const reference = body.reference.trim();
    if (reference === "")
      throw new ApiError("VALIDATION_FAILED", [{ name: "reference", reason: "required" }]);
    if (!Number.isSafeInteger(body.amount_millimes) || body.amount_millimes < 1)
      throw invalid("amount_millimes");
    if (!isStorableTimestamp(`${body.paid_on}T00:00:00Z`)) throw invalid("paid_on");
    return this.d.port.create(actor, {
      invoiceId: body.invoice_id,
      amountMillimes: body.amount_millimes,
      method: body.method,
      reference,
      paidOn: body.paid_on,
      at: this.now(),
      scope,
    });
  }

  async cancel(actor: Actor, id: string, body: PaymentCancelIn): Promise<PaymentOut> {
    const reason = body.reason.trim();
    if (reason === "")
      throw new ApiError("VALIDATION_FAILED", [{ name: "reason", reason: "required" }]);
    const payment = await this.d.port.cancel(actor, id, reason, this.now());
    if (!payment) throw new ApiError("NOT_FOUND");
    return payment;
  }

  async list(actor: Actor, q: PaymentListQuery): Promise<PaymentListOut> {
    const bad = (["from", "to"] as const).filter(
      (k) => q[k] !== undefined && !isStorableTimestamp(`${q[k]}T00:00:00Z`),
    );
    if (bad.length > 0)
      throw new ApiError(
        "VALIDATION_FAILED",
        bad.map((name) => ({ name, reason: "invalid" })),
      );
    const page = await this.d.port.list(actor, q);
    if (page === "badCursor")
      throw new ApiError("VALIDATION_FAILED", [{ name: "cursor", reason: "invalid" }]);
    return page;
  }
}
