import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "./api";
import {
  creditNotePdfHref,
  invoicePdfHref,
  receiptHref,
  canExportInvoices,
  canPropose,
  canSeeInvoices,
  canSeeInvoiceTotals,
  canSeePayments,
  canResend,
  createRefund,
  stepCreditNote,
  creditStep,
  fetchInvoiceRefunds,
  isPayableDate,
  needsProof,
  parseAmount,
  proofProblem,
  elFatooraSending,
  refusalOf,
  transportMillimes,
  type InvoiceLine,
} from "./invoices";
import { todayTunis } from "./dates";

const note = (
  status: "proposed" | "approved" | "issued",
  proposedBy = "p1",
  approvedBy: string | null = null,
) => ({
  status,
  proposed_by: proposedBy,
  approved_by: approvedBy,
});

describe("who sees what (DR22 to DR26)", () => {
  it("DR25: invoices for management, operations, customer service, accountant and admin only", () => {
    expect(
      (["management", "operations", "customer_service", "accountant", "admin"] as const).map(
        canSeeInvoices,
      ),
    ).toEqual([true, true, true, true, true]);
    expect((["agent", "logistics", "cashier"] as const).map(canSeeInvoices)).toEqual([
      false,
      false,
      false,
    ]);
  });
  it("DR02 RA17: the totals for four of the five readers, not customer service", () => {
    expect(
      (["management", "operations", "accountant", "admin"] as const).map(canSeeInvoiceTotals),
    ).toEqual([true, true, true, true]);
    expect(
      (["customer_service", "agent", "logistics", "cashier"] as const).map(canSeeInvoiceTotals),
    ).toEqual([false, false, false, false]);
  });
  it("DR26: payments for the accountant only", () => {
    expect(canSeePayments("accountant")).toBe(true);
    for (const role of [
      "management",
      "operations",
      "customer_service",
      "admin",
      "agent",
      "logistics",
      "cashier",
    ] as const)
      expect(canSeePayments(role)).toBe(false);
  });
  it("DR22: only customer service proposes", () => {
    expect(canPropose("customer_service")).toBe(true);
    expect(canPropose("operations")).toBe(false);
    expect(canPropose("accountant")).toBe(false);
  });
});

describe("creditStep (R803, CC1)", () => {
  it("operations approves a proposed note, never its own", () => {
    expect(creditStep("operations", note("proposed"), "o1")).toBe("approve");
    expect(creditStep("operations", note("proposed", "o1"), "o1")).toBeNull();
  });
  it("the accountant issues an approved note, never one they proposed or approved", () => {
    expect(creditStep("accountant", note("approved", "p1", "o1"), "a1")).toBe("issue");
    expect(creditStep("accountant", note("approved", "a1", "o1"), "a1")).toBeNull();
    expect(creditStep("accountant", note("approved", "p1", "a1"), "a1")).toBeNull();
  });
  it("no step on the wrong state or for the wrong role", () => {
    expect(creditStep("accountant", note("proposed"), "a1")).toBeNull();
    expect(creditStep("operations", note("approved", "p1", "x"), "o1")).toBeNull();
    expect(creditStep("operations", note("issued", "p1", "x"), "o1")).toBeNull();
    expect(creditStep("customer_service", note("proposed"), "c1")).toBeNull();
    expect(creditStep("management", note("proposed"), "m1")).toBeNull();
  });
});

describe("refusalOf", () => {
  const body = (code: string, ...reasons: string[]) => ({
    error: { code, fields: reasons.map((reason) => ({ name: "x", reason })) },
  });
  it("names the refusals of the contract", () => {
    expect(refusalOf(403, body("SAME_ACTOR", "proposedBySelf"))).toBe("sameActor");
    expect(refusalOf(403, body("ACCESS_DENIED"))).toBe("forbidden");
    expect(refusalOf(404, undefined)).toBe("notFound");
    expect(refusalOf(409, body("KEY_REUSED"))).toBe("keyReused");
    expect(refusalOf(409, body("STATE_CONFLICT", "proofExists"))).toBe("proofExists");
    expect(refusalOf(409, body("STATE_CONFLICT", "notProposed"))).toBe("stale");
    expect(refusalOf(409, body("STATE_CONFLICT", "busy"))).toBe("busy");
    expect(refusalOf(422, body("RULE_REFUSED", "exceedsInvoice"))).toBe("exceedsInvoice");
    expect(refusalOf(422, body("RULE_REFUSED", "exceedsDue"))).toBe("exceedsDue");
    expect(refusalOf(422, body("RULE_REFUSED", "futureDate"))).toBe("futureDate");
    expect(refusalOf(422, body("RULE_REFUSED", "monthClosed"))).toBe("monthClosed");
    expect(refusalOf(422, body("RULE_REFUSED", "cashSessionPayment"))).toBe("cashSessionPayment");
    expect(refusalOf(422, body("RULE_REFUSED", "infected"))).toBe("infected");
    expect(refusalOf(400, body("VALIDATION_FAILED", "tooLarge"))).toBe("tooLarge");
    expect(refusalOf(400, body("VALIDATION_FAILED", "invalidType"))).toBe("invalidType");
    expect(refusalOf(400, body("VALIDATION_FAILED", "required"))).toBe("required");
    expect(refusalOf(422, body("RULE_REFUSED", "creditNoteNotFound"))).toBe("creditNoteNotFound");
    expect(refusalOf(422, body("RULE_REFUSED", "exceedsRefundable"))).toBe("exceedsRefundable");
    expect(refusalOf(503, body("PROVIDER_UNAVAILABLE"))).toBe("serviceDown");
    expect(refusalOf(400, body("VALIDATION_FAILED"))).toBe("invalid");
    expect(refusalOf(500, body("INTERNAL_ERROR"))).toBeNull();
  });
});

describe("T59 FIN-05: a 503 says its cause", () => {
  it.each([
    ["scanUnavailable", "scanDown"],
    ["storeUnavailable", "storeDown"],
    ["storageFull", "storageFull"],
  ] as const)("T59 FIN-05: reason %s is %s", (reason, said) => {
    const answer = { error: { code: "PROVIDER_UNAVAILABLE", fields: [{ name: "file", reason }] } };
    expect(refusalOf(503, answer)).toBe(said);
  });

  it("T59 FIN-05: a 503 with no reason, or no JSON body, says nothing of the scan", () => {
    for (const answer of ["", undefined, {}, { error: { fields: [] } }])
      expect(refusalOf(503, answer)).toBe("serviceDown");
  });
});

describe("forms", () => {
  it("parseAmount: TND to millimes with the shared parser, at least 1", () => {
    expect(parseAmount("48,500", "fr")).toEqual({ ok: true, millimes: 48500 });
    expect(parseAmount("1 638,000", "fr")).toEqual({ ok: true, millimes: 1638000 });
    expect(parseAmount("48.5", "en")).toEqual({ ok: true, millimes: 48500 });
    expect(parseAmount("0", "fr")).toEqual({ ok: false });
    expect(parseAmount("", "fr")).toEqual({ ok: false });
    expect(parseAmount("abc", "fr")).toEqual({ ok: false });
    expect(parseAmount("-5", "fr")).toEqual({ ok: false });
  });
  it("proofProblem: pdf, jpeg, png, 5 MB at most", () => {
    expect(proofProblem({ type: "application/pdf", size: 5 * 1024 * 1024 })).toBeNull();
    expect(proofProblem({ type: "image/png", size: 5 * 1024 * 1024 + 1 })).toBe("tooLarge");
    expect(proofProblem({ type: "image/webp", size: 10 })).toBe("invalidType");
    expect(proofProblem({ type: "", size: 10 })).toBe("invalidType");
  });
  it("isPayableDate: a real date, not after today in Tunis", () => {
    expect(isPayableDate("2026-12-21", "2026-12-21")).toBe(true);
    expect(isPayableDate("2026-12-22", "2026-12-21")).toBe(false);
    expect(isPayableDate("2026-02-30", "2026-12-21")).toBe(false);
    expect(isPayableDate("", "2026-12-21")).toBe(false);
  });
  it("todayTunis: the calendar day in Africa/Tunis, not in UTC", () => {
    expect(todayTunis(new Date("2026-12-21T23:30:00Z"))).toBe("2026-12-22"); // UTC+1
    expect(todayTunis(new Date("2026-12-21T12:00:00Z"))).toBe("2026-12-21");
  });
  it("needsProof: a manual payment with no proof (a canceled one included)", () => {
    expect(needsProof({ source: "manual", proof: null })).toBe(true);
    expect(needsProof({ source: "cashSession", proof: null })).toBe(false);
    expect(
      needsProof({
        source: "manual",
        proof: {
          content_type: "image/png",
          size_bytes: 1,
          uploaded_at: "2026-12-01T00:00:00Z",
          uploaded_by: { id: "a", name: "x" },
        },
      }),
    ).toBe(false);
  });
});

describe("ESP-05 the PDF addresses (INV7), same origin, in the person's language", () => {
  it("ESP-05 DR25 an invoice and a credit note", () => {
    expect(invoicePdfHref("i1", "fr")).toBe("/v1/invoices/i1/pdf?lang=fr");
    expect(creditNotePdfHref("n1", "ar")).toBe("/v1/credit-notes/n1/pdf?lang=ar");
  });
  it("ESP-05 DR26 the receipt of an invoice's payments", () => {
    expect(receiptHref("i1", "en")).toBe("/v1/invoices/i1/receipt?lang=en");
  });
});

describe("FIN-07 DR25 RA17 export", () => {
  it("is the accountant only (G on DR25)", () => {
    expect(canExportInvoices("accountant")).toBe(true);
    for (const role of ["management", "operations", "customer_service", "admin"] as const)
      expect(canExportInvoices(role)).toBe(false);
  });
});

describe("R606 R608 DR26 refunds", () => {
  const body = {
    credit_note_id: "cn",
    amount_millimes: 3000,
    method: "transfer",
    reference: "VIR-1",
    refunded_on: "2026-12-01",
  } as const;
  const client = (name: "GET" | "POST", result: unknown) => {
    const call = vi.fn(async () => result);
    return { call, client: { [name]: call } as unknown as ApiClient };
  };

  it("reads the refunds of an invoice, and names a forbidden or a cut read", async () => {
    const item = { refundable: [], items: [] };
    const ok = client("GET", { data: item, response: new Response(null, { status: 200 }) });
    expect(await fetchInvoiceRefunds(ok.client, "i1")).toEqual({ status: "ok", item });
    expect(ok.call).toHaveBeenCalledWith("/v1/invoices/{id}/refunds", {
      params: { path: { id: "i1" } },
    });
    const no = client("GET", { response: new Response(null, { status: 403 }) });
    expect((await fetchInvoiceRefunds(no.client, "i1")).status).toBe("forbidden");
    const cut = { GET: vi.fn().mockRejectedValue(new TypeError("cut")) } as unknown as ApiClient;
    expect((await fetchInvoiceRefunds(cut, "i1")).status).toBe("unavailable");
  });

  it("R202 sends the key with the refund, and names the refusal or the cut", async () => {
    const no = client("POST", {
      error: { error: { code: "RULE_REFUSED", fields: [{ reason: "exceedsRefundable" }] } },
      response: new Response(null, { status: 422 }),
    });
    expect(await createRefund(no.client, body, "k1")).toEqual({
      status: "refused",
      refusal: "exceedsRefundable",
    });
    expect(no.call).toHaveBeenCalledWith("/v1/refunds", {
      params: { header: { "Idempotency-Key": "k1" } },
      body,
    });
    const cut = { POST: vi.fn().mockRejectedValue(new TypeError("cut")) } as unknown as ApiClient;
    expect((await createRefund(cut, body, "k1")).status).toBe("unavailable");
  });
});

describe("FIN-03 R604 resend of a refused credit note", () => {
  const sent = (status: "rejected" | "queued" | "accepted" | "notSent") => ({
    el_fatoora: { status, ttn_reference: null, qr_payload: null, accepted_at: null },
  });
  it("is offered to the accountant only, on a refused one only", () => {
    expect(canResend("accountant", sent("rejected"))).toBe(true);
    for (const status of ["queued", "accepted", "notSent"] as const)
      expect(canResend("accountant", sent(status))).toBe(false);
    expect(canResend("accountant", { el_fatoora: null })).toBe(false);
    for (const role of ["management", "operations", "customer_service"] as const)
      expect(canResend(role, sent("rejected"))).toBe(false);
  });
  it("R202 posts to /resend with the key, and names a moved state or a cut", async () => {
    const post = vi.fn(async () => ({
      error: { error: { code: "STATE_CONFLICT", fields: [{ reason: "notRejected" }] } },
      response: new Response(null, { status: 409 }),
    }));
    const client = { POST: post } as unknown as ApiClient;
    expect(await stepCreditNote(client, "resend", "n1", "k1")).toEqual({
      status: "refused",
      refusal: "stale",
    });
    expect(post).toHaveBeenCalledWith("/v1/credit-notes/{id}/resend", {
      params: { path: { id: "n1" }, header: { "Idempotency-Key": "k1" } },
    });
    const cut = { POST: vi.fn().mockRejectedValue(new TypeError("cut")) } as unknown as ApiClient;
    expect((await stepCreditNote(cut, "resend", "n1", "k1")).status).toBe("unavailable");
  });
});

describe("ZB5 FIN-03 R604 elFatooraSending", () => {
  const next = "2026-12-12T08:30:00Z";
  const facts = { attempts: 3, next_attempt_at: next, reject_code: null };
  const nothing = { attempts: null, none: false, nextAttemptAt: null, rejectCode: null };
  it("gives nothing when not sent, or when the API says nothing", () => {
    expect(elFatooraSending("notSent", facts)).toEqual(nothing);
    expect(elFatooraSending("queued", null)).toEqual(nothing);
    expect(elFatooraSending("queued", undefined)).toEqual(nothing);
  });
  it("gives the tries and the next one, or says there was no try", () => {
    expect(elFatooraSending("queued", facts)).toEqual({
      ...nothing,
      attempts: 3,
      nextAttemptAt: next,
    });
    expect(elFatooraSending("queued", { ...facts, attempts: 0, next_attempt_at: null })).toEqual({
      ...nothing,
      none: true,
    });
  });
  it("gives TTN's code only when rejected", () => {
    const sending = { attempts: 1, next_attempt_at: null, reject_code: "TTN-E042" };
    expect(elFatooraSending("rejected", sending).rejectCode).toBe("TTN-E042");
    expect(elFatooraSending("accepted", sending).rejectCode).toBeNull();
  });
});

describe("R207 CMD-10 transportMillimes", () => {
  const line = (over: Partial<InvoiceLine>) => ({ net_millimes: 12000, ...over }) as InvoiceLine;

  it("is the line before the discount, without the surcharges shown apart", () => {
    const surcharges = [
      { code: "night" as const, millimes: 1000 },
      { code: "rain" as const, millimes: 800 },
    ];
    expect(transportMillimes(line({ discount_millimes: 1500, surcharges }))).toBe(11700);
    expect(transportMillimes(line({ discount_millimes: null }))).toBe(12000);
  });
});
