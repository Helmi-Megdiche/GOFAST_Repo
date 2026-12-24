import { describe, expect, it, vi } from "vitest";
import type { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import {
  PaymentsService,
  type PaymentListOut,
  type PaymentOut,
  type PaymentsPort,
} from "./payments.service.ts";
import { paymentErrorOf } from "./payments.repo.ts";

// INV3: the service's own decisions. The rules (the accountant, the amount due, the date, the settle) are the database's (payments-db.int.test.ts,
// payments.int.test.ts).
const actor: Actor = { accountId: "a", userId: "u", role: "accountant" };
const AT = new Date("2026-12-10T09:00:00.000Z");
const empty: PaymentListOut = { items: [], next_cursor: null };
const body = {
  invoice_id: "00000000-0000-4000-8000-000000000001",
  amount_millimes: 5000,
  method: "transfer" as const,
  reference: "  VIR-1 ",
  paid_on: "2026-12-09",
};
const make = (port: Partial<PaymentsPort> = {}) => {
  const create = vi.fn(async () => ({ id: "p" }) as PaymentOut);
  const cancel = vi.fn(async () => ({ id: "p" }) as PaymentOut | null);
  const list = vi.fn(async () => empty as PaymentListOut | "badCursor");
  return {
    create,
    cancel,
    list,
    service: new PaymentsService({ port: { create, cancel, list, ...port }, now: () => AT }),
  };
};

describe("INV3 R608: the payments service", () => {
  it("R608 RV-08: the reference is trimmed and the instant is the API clock", async () => {
    const { service, create } = make();
    await service.create(actor, body);
    expect(create).toHaveBeenCalledWith(actor, {
      invoiceId: body.invoice_id,
      amountMillimes: 5000,
      method: "transfer",
      reference: "VIR-1",
      paidOn: "2026-12-09",
      at: AT,
      scope: null,
    });
  });

  it("R608 a reference blank after trimming is 400 required before any write; so is a blank reason", async () => {
    const { service, create, cancel } = make();
    await expect(service.create(actor, { ...body, reference: "   " })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      fields: [{ name: "reference", reason: "required" }],
    });
    await expect(service.cancel(actor, "x", { reason: " \t " })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      fields: [{ name: "reason", reason: "required" }],
    });
    expect(create).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
  });

  it("RV-22: a date the database cannot read is a 400 naming the field", async () => {
    const { service } = make();
    await expect(service.create(actor, { ...body, paid_on: "0000-01-01" })).rejects.toMatchObject({
      fields: [{ name: "paid_on", reason: "invalid" }],
    });
    await expect(service.list(actor, { from: "0000-01-01", limit: 20 })).rejects.toMatchObject({
      fields: [{ name: "from", reason: "invalid" }],
    });
  });

  it("R608 an unknown payment is 404; the reason is trimmed and the clock is the API's", async () => {
    const { service, cancel } = make({ cancel: async () => null });
    await expect(service.cancel(actor, "x", { reason: "a" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    const ok = make();
    await ok.service.cancel(actor, "p1", { reason: "  bounced " });
    expect(ok.cancel).toHaveBeenCalledWith(actor, "p1", "bounced", AT);
    void cancel;
  });

  it("a cursor the port refuses is a 400 naming the cursor", async () => {
    const { service } = make({ list: async () => "badCursor" });
    await expect(service.list(actor, { cursor: "zz", limit: 20 })).rejects.toMatchObject({
      fields: [{ name: "cursor", reason: "invalid" }],
    });
  });
});

describe("INV3 R608: what the definers raise, as the API's errors", () => {
  const pgError = (code: string, hint?: string) => ({ code, hint });
  it("R608 GH-358 only the hint `invalid` is an invalid amount; another or missing 22023 hint is not mapped (500)", () => {
    expect(paymentErrorOf(pgError("22023", "invalid"), "reference")?.fields).toEqual([
      { name: "amount_millimes", reason: "invalid" },
    ]);
    expect(paymentErrorOf(pgError("22023", "somethingNew"), "reference")).toBeUndefined();
    expect(paymentErrorOf(pgError("22023"), "reason")).toBeUndefined();
  });

  it("GES-05 a day in a closed month is 422 on paid_on", () => {
    expect(paymentErrorOf(pgError("22023", "monthClosed"), "reference")).toMatchObject({
      code: "RULE_REFUSED",
      fields: [{ name: "paid_on", reason: "monthClosed" }],
    });
  });

  it("maps the hints of 22023 to the contract's 422 and 400, 40001 to 409, 42501 to 403", () => {
    const of = (code: string, hint?: string) =>
      paymentErrorOf(pgError(code, hint), "reference") as ApiError;
    expect([of("22023", "invoiceNotFound").code, of("22023", "invoiceNotFound").fields]).toEqual([
      "RULE_REFUSED",
      [{ name: "invoice_id", reason: "invoiceNotFound" }],
    ]);
    expect(of("22023", "exceedsDue").fields).toEqual([
      { name: "amount_millimes", reason: "exceedsDue" },
    ]);
    expect(of("22023", "futureDate").fields).toEqual([{ name: "paid_on", reason: "futureDate" }]);
    expect(of("22023", "required")).toMatchObject({
      code: "VALIDATION_FAILED",
      fields: [{ name: "reference", reason: "required" }],
    });
    expect(of("40001", "alreadyCanceled")).toMatchObject({
      code: "STATE_CONFLICT",
      fields: [{ name: "status", reason: "alreadyCanceled" }],
    });
    expect(of("42501").code).toBe("ACCESS_DENIED");
    expect(paymentErrorOf(pgError("XX000"), "reason")).toBeUndefined();
  });
});
