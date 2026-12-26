import { beforeEach, describe, expect, it, vi } from "vitest";
import type { components } from "@fastgo/contract";
import { useMemoryStorage } from "../storage";
import type { Session } from "../data/session";
import { createApiClaims } from "./claims";
import { createApiClient } from "./client";
import { AuthRequiredError, NetworkError, ServerError } from "./errors";
import { createApiInvoices } from "./invoices";

/** XC13 (APP-06, ESP-05): the customer's invoices on the real API. Fake fetch, no network. Fake data only. */

type Summary = components["schemas"]["InvoiceSummary"];
type Detail = components["schemas"]["InvoiceDetail"];
type Note = components["schemas"]["InvoiceCreditNote"];
type Line = components["schemas"]["InvoiceLine"];

const SESSION = { accountId: "acc-1", userId: "usr-1", kind: "individual" } as unknown as Session;
const ID = "0b6f7f0e-1111-4222-8333-000000000001";
const NOTE_ID = "0b6f7f0e-1111-4222-8333-0000000000a1";
const NUMBER = "FAC-2026-0000001";
const AV = "AV-2026-0000001";
const CODE = "FG-7K4M-2QXP";

const json = (status: number, data: unknown) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const fault = (code: string) => ({ error: { code, message: "x", fields: [], trace_id: "tr-9" } });

const note = (over: Partial<Note> = {}): Note => ({
  id: NOTE_ID,
  number: AV,
  issued_at: "2026-12-10T09:00:00.000Z",
  total_millimes: 2000,
  ...over,
});
const summary = (over: Partial<Summary> = {}): Summary => ({
  id: ID,
  number: NUMBER,
  issued_at: "2026-12-05T09:00:00.000Z",
  customer_id: ID,
  net_millimes: 12000,
  vat_millimes: null,
  stamp_millimes: null,
  total_millimes: 12000,
  due_millimes: 12000,
  status: "unpaid",
  credit_notes: [],
  ...over,
});
const line = (over: Partial<Line> = {}): Line => ({
  order_id: ID,
  tracking_number: CODE,
  kind: "freight",
  parcel_index: null,
  service: "express",
  net_millimes: 12000,
  discount_millimes: null,
  vat_rate: null,
  ...over,
});
const detail = (over: Partial<Detail> = {}): Detail => ({
  id: ID,
  number: NUMBER,
  issued_at: "2026-12-05T09:00:00.000Z",
  customer_id: ID,
  net_millimes: 12000,
  vat_millimes: null,
  stamp_millimes: null,
  total_millimes: 12000,
  due_millimes: 12000,
  status: "unpaid",
  credit_notes: [],
  buyer: { name: "Nour Test", address: null, tax_number: null },
  lines: [line()],
  ...over,
});
const page = (items: Summary[], next_cursor: string | null = null) =>
  json(200, { items, next_cursor });

type Call = { method: string; path: string; search: URLSearchParams; cache: RequestCache };
function setup(respond: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchImpl = vi.fn(async (request: Request) => {
    const url = new URL(request.url);
    const call = {
      method: request.method,
      path: url.pathname,
      search: url.searchParams,
      cache: request.cache,
    };
    calls.push(call);
    return respond(call);
  });
  const client = createApiClient({ fetch: fetchImpl, baseUrl: "http://api.test" });
  return { calls, client, port: createApiInvoices(client, "ar") };
}
/** The usual answers: one list page, the detail, the balance. */
const answers =
  (rows: Summary[], one: Detail = detail(), due = 9000) =>
  (call: Call) =>
    call.path === "/v1/me/balance"
      ? json(200, { amount_due_millimes: due })
      : call.path === "/v1/invoices"
        ? page(rows)
        : json(200, one);

beforeEach(() => {
  useMemoryStorage();
});

describe("api invoices, list (C04)", () => {
  it("follows every page, adds the credit notes as rows, sorts newest first; the figure is the balance's", async () => {
    const older = summary({ number: "FAC-2026-0000000", issued_at: "2026-12-01T09:00:00.000Z" });
    const { port, calls } = setup((call) => {
      if (call.path === "/v1/me/balance") return json(200, { amount_due_millimes: 9000 });
      return call.search.get("cursor")
        ? page([older])
        : page([summary({ status: "partial", credit_notes: [note()] })], "c2");
    });
    expect(await port.list(SESSION)).toEqual({
      dueMillimes: 9000,
      rows: [
        {
          kind: "creditNote",
          number: AV,
          issuedAt: "2026-12-10T09:00:00.000Z",
          orderCodes: [],
          status: null,
          totalMillimes: 2000,
          invoiceNumber: NUMBER,
        },
        {
          kind: "invoice",
          number: NUMBER,
          issuedAt: "2026-12-05T09:00:00.000Z",
          orderCodes: [],
          status: "partial",
          totalMillimes: 12000,
          invoiceNumber: null,
        },
        expect.objectContaining({ number: "FAC-2026-0000000" }),
      ],
    });
    expect(port.kind).toBe("api");
    expect(calls.map((c) => c.cache)).toEqual(calls.map(() => "no-store"));
  });

  it("a cursor that never ends is an error, not a cut list", async () => {
    const { port } = setup((call) =>
      call.path === "/v1/me/balance" ? json(200, { amount_due_millimes: 0 }) : page([], "again"),
    );
    await expect(port.list(SESSION)).rejects.toBeInstanceOf(ServerError);
  });

  it("401, 5xx and a cut connection throw; a failed balance fails the page", async () => {
    const out = setup(() => json(401, fault("AUTH_REQUIRED")));
    await expect(out.port.list(SESSION)).rejects.toBeInstanceOf(AuthRequiredError);
    const down = setup((call) =>
      call.path === "/v1/me/balance" ? json(500, fault("INTERNAL_ERROR")) : page([]),
    );
    await expect(down.port.list(SESSION)).rejects.toBeInstanceOf(ServerError);
    const cut = setup(() => Promise.reject(new TypeError("offline")));
    await expect(cut.port.list(SESSION)).rejects.toBeInstanceOf(NetworkError);
  });
});

describe("api invoices, one document (C05)", () => {
  it("an invoice is read by its number then its id; null money and address stay null", async () => {
    const { port, calls } = setup(answers([summary()]));
    expect(await port.get(SESSION, NUMBER)).toEqual({
      status: "found",
      kind: "invoice",
      invoice: {
        number: NUMBER,
        issuedAt: "2026-12-05T09:00:00.000Z",
        status: "unpaid",
        dueMillimes: 12000,
        paidAt: null,
        paymentMode: null,
        buyer: { name: "Nour Test", address: null, taxNumber: null },
        orderCodes: [CODE],
        lines: [
          {
            orderCode: CODE,
            kind: "freight",
            parcelIndex: null,
            service: "express",
            netMillimes: 12000,
            discountMillimes: null,
            vatRate: null,
          },
        ],
        netMillimes: 12000,
        vatMillimes: null,
        stampMillimes: null,
        totalMillimes: 12000,
        ttn: null,
        creditNotes: [],
        pdfHref: `/v1/invoices/${ID}/pdf?lang=ar`,
        receiptHref: null,
      },
    });
    expect(calls.map((c) => c.path)).toEqual(["/v1/invoices", `/v1/invoices/${ID}`]);
    expect(calls[0]?.search.get("number")).toBe(NUMBER);
    expect(calls.map((c) => c.cache)).toEqual(["no-store", "no-store"]);
  });

  it("a receipt once something was paid, not for a credit note alone", async () => {
    const receipt = async (over: Partial<Detail>) => {
      const { port } = setup(answers([summary()], detail(over)));
      const found = await port.get(SESSION, NUMBER);
      if (found.status !== "found" || found.kind !== "invoice") throw new Error("not found");
      return found.invoice.receiptHref;
    };
    const href = `/v1/invoices/${ID}/receipt?lang=ar`;
    expect(await receipt({ due_millimes: 5000, status: "partial" })).toBe(href);
    expect(await receipt({ due_millimes: 0, status: "paid" })).toBe(href);
    // A credit note lowers what is due too: with no payment, the receipt would answer 409.
    expect(await receipt({ due_millimes: 10000, credit_notes: [note()] })).toBeNull();
    expect(await receipt({ due_millimes: 4000, credit_notes: [note()] })).toBe(href);
    expect(await receipt({ total_millimes: 0, due_millimes: 0, status: "paid" })).toBeNull();
  });

  it("R207 R602: carries the surcharge names of a line, and none for an invoice that kept none", async () => {
    const read = async (surcharges?: Line["surcharges"]) => {
      const { port } = setup(answers([summary()], detail({ lines: [line({ surcharges })] })));
      const found = await port.get(SESSION, NUMBER);
      if (found.status !== "found" || found.kind !== "invoice") throw new Error("not found");
      return found.invoice.lines[0]!.surcharges;
    };
    const parts = [{ code: "night" as const, millimes: 1000 }];
    expect(await read(parts)).toEqual(parts);
    expect(await read([])).toBeUndefined();
    expect(await read()).toBeUndefined();
  });

  it("TTN only once accepted; credit notes carry their PDF; the discount is kept", async () => {
    const elFatoora = {
      status: "accepted",
      ttn_reference: "TTN-TEST-1",
      qr_payload: "qr",
      accepted_at: "2026-12-06T09:00:00.000Z",
    } as const;
    const one = detail({
      el_fatoora: elFatoora,
      credit_notes: [note()],
      lines: [line({ discount_millimes: 1500 })],
    });
    const { port } = setup(answers([summary()], one));
    const found = await port.get(SESSION, NUMBER);
    expect(found).toMatchObject({
      invoice: {
        ttn: { id: "TTN-TEST-1" },
        lines: [{ discountMillimes: 1500 }],
        creditNotes: [
          {
            number: AV,
            issuedAt: "2026-12-10T09:00:00.000Z",
            totalMillimes: 2000,
            pdfHref: `/v1/credit-notes/${NOTE_ID}/pdf?lang=ar`,
          },
        ],
      },
    });
    const queued = setup(
      answers(
        [summary()],
        detail({
          el_fatoora: {
            status: "queued",
            ttn_reference: null,
            qr_payload: null,
            accepted_at: null,
          },
        }),
      ),
    );
    expect(await queued.port.get(SESSION, NUMBER)).toMatchObject({ invoice: { ttn: null } });
  });

  it("a credit note is found by walking the list; an unknown one is notFound", async () => {
    const { port, calls } = setup((call) =>
      call.search.get("cursor") ? page([summary({ credit_notes: [note()] })]) : page([], "c2"),
    );
    expect(await port.get(SESSION, AV)).toEqual({
      status: "found",
      kind: "creditNote",
      creditNote: {
        number: AV,
        issuedAt: "2026-12-10T09:00:00.000Z",
        totalMillimes: 2000,
        invoiceNumber: NUMBER,
        pdfHref: `/v1/credit-notes/${NOTE_ID}/pdf?lang=ar`,
      },
    });
    expect(calls).toHaveLength(2);
    expect(await port.get(SESSION, "AV-2026-0000009")).toEqual({ status: "notFound" });
  });

  it("notFound: a number in neither format (no call), none in the list, another number back, a 404", async () => {
    const bad = setup(() => json(500, {}));
    expect(await bad.port.get(SESSION, "F-1")).toEqual({ status: "notFound" });
    expect(bad.calls).toHaveLength(0);
    for (const rows of [[], [summary({ number: "FAC-2026-0000002" })]]) {
      const { port, calls } = setup(answers(rows));
      expect(await port.get(SESSION, NUMBER)).toEqual({ status: "notFound" });
      expect(calls).toHaveLength(1);
    }
    const gone = setup((call) =>
      call.path === "/v1/invoices" ? page([summary()]) : json(404, fault("NOT_FOUND")),
    );
    expect(await gone.port.get(SESSION, NUMBER)).toEqual({ status: "notFound" });
  });

  it("401 and 5xx throw, on the list read and on the detail read", async () => {
    for (const [status, error] of [
      [401, AuthRequiredError],
      [500, ServerError],
    ] as const) {
      const first = setup(() => json(status, fault("X")));
      await expect(first.port.get(SESSION, NUMBER)).rejects.toBeInstanceOf(error);
      const second = setup((call) =>
        call.path === "/v1/invoices" ? page([summary()]) : json(status, fault("X")),
      );
      await expect(second.port.get(SESSION, NUMBER)).rejects.toBeInstanceOf(error);
    }
  });
});

describe("api claims adapter, contesting an invoice", () => {
  const OTHER = "FG-7K4M-2QXQ";
  const two = detail({
    lines: [line(), line({ kind: "retryFee" }), line({ tracking_number: OTHER })],
  });
  const context = (one: Detail, commande: string | null, rows = [summary()]) => {
    const { client, calls } = setup(answers(rows, one));
    return createApiClaims(client)
      .context(SESSION, { commande, facture: NUMBER })
      .then((result) => ({ result, calls }));
  };
  const info = (code: string) => ({
    code,
    service: "express",
    declaredValueMillimes: null,
    declaredValueUnknown: true,
    deliveredAt: null,
  });

  it("the invoice's distinct orders; one is selected alone, several only by ?commande", async () => {
    const one = await context(detail(), null);
    expect(one.result).toEqual({
      status: "ready",
      invoiceNumber: NUMBER,
      orders: [{ code: CODE, service: "express" }],
      selected: info(CODE),
      reportDelayHours: null,
      answerHours: null,
    });
    expect((await context(two, null)).result).toMatchObject({
      orders: [{ code: CODE }, { code: OTHER }],
      selected: null,
    });
    expect((await context(two, OTHER)).result).toMatchObject({ selected: info(OTHER) });
  });

  it("an order the invoice does not bill, and an unknown invoice, are notFound", async () => {
    expect((await context(two, "FG-7K4M-2QXR")).result).toEqual({ status: "notFound" });
    expect((await context(two, null, [])).result).toEqual({ status: "notFound" });
    const { client, calls } = setup(() => json(500, {}));
    const claims = createApiClaims(client);
    expect(await claims.context(SESSION, { commande: null, facture: AV })).toEqual({
      status: "notFound",
    });
    expect(calls).toHaveLength(0);
  });

  it("401 throws", async () => {
    const { client } = setup(() => json(401, fault("AUTH_REQUIRED")));
    await expect(
      createApiClaims(client).context(SESSION, { commande: null, facture: NUMBER }),
    ).rejects.toBeInstanceOf(AuthRequiredError);
  });
});

describe("api invoices, a company's pages (EX09, /pro/factures)", () => {
  const monthly = (over: Partial<Summary> = {}) =>
    summary({ period: "2026-11", due_on: "2026-12-15", overdue: true, ...over });

  it("EX09: one page of 25, newest first as sent, each credit note under its invoice", async () => {
    const older = summary({ number: "FAC-2026-0000000", issued_at: "2026-12-01T09:00:00.000Z" });
    const { port, calls } = setup(() => page([monthly({ credit_notes: [note()] }), older], "next"));
    const result = await port.page(SESSION, { month: null, cursor: null });
    expect(result.nextCursor).toBe("next");
    expect(result.rows.map((r) => r.number)).toEqual([NUMBER, AV, "FAC-2026-0000000"]);
    expect(result.rows[0]).toMatchObject({ period: "2026-11", dueOn: "2026-12-15", overdue: true });
    expect(result.rows[2]).not.toHaveProperty("period");
    expect(calls).toHaveLength(1);
    expect(Object.fromEntries(calls[0]!.search)).toEqual({ limit: "25" });
    expect(calls[0]!.cache).toBe("no-store");
  });

  it.each([
    ["2026-12", "2026-12-01", "2026-12-31"],
    ["2026-02", "2026-02-01", "2026-02-28"],
    ["2028-02", "2028-02-01", "2028-02-29"],
    ["2026-04", "2026-04-01", "2026-04-30"],
  ])("EX09: month %s is from %s to %s, Africa/Tunis dates", async (month, from, to) => {
    const { port, calls } = setup(() => page([]));
    await port.page(SESSION, { month, cursor: "c2" });
    expect(Object.fromEntries(calls[0]!.search)).toEqual({ limit: "25", from, to, cursor: "c2" });
  });

  it("EX09: what is due is the sum over every page of the unpaid and partial invoices", async () => {
    const { port, calls } = setup((call) =>
      call.search.get("cursor")
        ? page([summary({ status: "partial", due_millimes: 4000 })])
        : page([summary({ due_millimes: 12000 })], "c2"),
    );
    expect(await port.companyDue(SESSION)).toBe(16000);
    expect(calls.map((c) => c.path)).toEqual(["/v1/invoices", "/v1/invoices"]);
    for (const call of calls) {
      expect(call.search.getAll("status")).toEqual(["unpaid", "partial"]);
      expect(call.cache).toBe("no-store");
    }
  });

  it("EX09: an error on a later page is an error, never a partial sum; 401 asks to sign in", async () => {
    const half = setup((call) =>
      call.search.get("cursor") ? json(500, fault("INTERNAL_ERROR")) : page([summary()], "c2"),
    );
    await expect(half.port.companyDue(SESSION)).rejects.toBeInstanceOf(ServerError);
    const out = setup(() => json(401, fault("AUTH_REQUIRED")));
    await expect(out.port.companyDue(SESSION)).rejects.toBeInstanceOf(AuthRequiredError);
    await expect(out.port.page(SESSION, { month: null, cursor: null })).rejects.toBeInstanceOf(
      AuthRequiredError,
    );
  });

  it("EX09: a monthly invoice keeps its month and due date in the detail", async () => {
    const { port } = setup(
      answers([monthly()], detail({ period: "2026-11", due_on: "2026-12-15", overdue: true })),
    );
    const found = await port.get(SESSION, NUMBER);
    expect(found).toMatchObject({
      status: "found",
      invoice: { period: "2026-11", dueOn: "2026-12-15", overdue: true },
    });
  });

  it("EX09: a company contesting an invoice of several orders reads no order list", async () => {
    const two = detail({ lines: [line(), line({ tracking_number: "FG-7K4M-2QXR" })] });
    const { client, calls } = setup(answers([summary()], two));
    const context = await createApiClaims(client).context(
      { ...SESSION, kind: "merchant" },
      { commande: null, facture: NUMBER },
    );
    expect(context).toMatchObject({ status: "ready", invoiceNumber: NUMBER, selected: null });
    expect(context.status === "ready" && context.orders.map((o) => o.code)).toEqual([
      CODE,
      "FG-7K4M-2QXR",
    ]);
    expect(calls.some((c) => c.path === "/v1/orders")).toBe(false);
  });
});
