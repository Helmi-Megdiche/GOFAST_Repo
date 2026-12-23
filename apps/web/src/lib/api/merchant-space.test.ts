import { describe, expect, it } from "vitest";
import type { Session } from "../data/session";
import type { ImportRequest } from "../data/order-import";
import { createApiClient } from "./client";
import { AuthRequiredError, NetworkError, ServerError, mapOrderFailure } from "./errors";
import { createApiMoney } from "./merchant-money";
import { createApiImport, importForm, importProblems } from "./order-import";

/** MER7 (PRO-02, PRO-04, PRO-05): the api adapters. Fake fetch, no network. */

const json = (status: number, data: unknown) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const err = (code: string, fields: { name: string; reason: string }[] = []) => ({
  error: { code, message: "x", fields, trace_id: "tr-9" },
});
const SESSION = {} as Session;
const ID = "0b6f7f0e-1111-4222-8333-444455550001";

function setup(respond: (request: Request) => Response) {
  const calls: Request[] = [];
  const client = createApiClient({
    baseUrl: "http://api.test",
    fetch: async (request) => {
      calls.push(request.clone());
      return respond(request);
    },
  });
  return { calls, money: createApiMoney(client), orders: createApiImport(client, async () => []) };
}

const REQUEST: ImportRequest = {
  file: new Blob(["nom\n"]),
  fileName: "a.csv",
  dryRun: true,
  service: "standard",
  parcelType: "small",
  paymentMode: "cashPickup",
  pickupAddress: "Rue des Essais",
  pickupLandmark: "",
  pickupZoneId: ID,
  pickupStartAt: "2026-11-05T08:00:00.000Z",
  pickupEndAt: "2026-11-05T10:00:00.000Z",
  acceptedTotalMillimes: 9_000,
};

describe("money adapter", () => {
  it("PRO-04: reads are no-store; 401 and other answers throw, never a mock row", async () => {
    const { calls, money } = setup(() => json(500, err("INTERNAL_ERROR")));
    await expect(money.dashboard(SESSION)).rejects.toBeInstanceOf(ServerError);
    expect(calls[0]!.cache).toBe("no-store");
    const gone = setup(() => json(401, err("AUTH_REQUIRED")));
    await expect(gone.money.creditBalance(SESSION)).rejects.toBeInstanceOf(AuthRequiredError);
  });

  it("PRO-04 EX11: an unknown payout is null, and a bad id is not sent", async () => {
    const { calls, money } = setup(() => json(404, err("NOT_FOUND")));
    await expect(money.payout(SESSION, ID)).resolves.toBeNull();
    await expect(money.payout(SESSION, "../x")).resolves.toBeNull();
    expect(calls).toHaveLength(1);
  });

  it("PRO-05: statements follow the cursors and keep the monthly invoices only", async () => {
    const { money } = setup((request) =>
      new URL(request.url).searchParams.get("cursor")
        ? json(200, { items: [{ id: "b", period: "2026-09" }], next_cursor: null })
        : json(200, { items: [{ id: "a" }], next_cursor: "n" }),
    );
    expect((await money.statements(SESSION)).map((s) => s.id)).toEqual(["b"]);
    expect(money.payoutPdfHref(ID, "ar")).toBe(`/v1/cod-payouts/${ID}/pdf?lang=ar`);
  });
});

describe("import adapter", () => {
  it("PRO-02: multipart with each field once; a dry run sends no total", async () => {
    expect(importForm(REQUEST).has("accepted_total_millimes")).toBe(false);
    expect(importForm(REQUEST).has("pickup_landmark")).toBe(false);
    expect(importForm({ ...REQUEST, dryRun: false }).get("accepted_total_millimes")).toBe("9000");
    const { calls, orders } = setup(() => json(201, { id: ID }));
    await expect(orders.send(SESSION, REQUEST, "key-1")).resolves.toMatchObject({ status: "ok" });
    expect(calls[0]!.headers.get("content-type")).toMatch(/^multipart\/form-data; boundary=/);
    expect(calls[0]!.headers.get("idempotency-key")).toBe("key-1");
    expect((await calls[0]!.formData()).get("dry_run")).toBe("true");
  });

  it("PRO-02 R202: a 5xx or a cut leaves the answer unknown", async () => {
    const down = setup(() => json(500, err("INTERNAL_ERROR")));
    await expect(down.orders.send(SESSION, REQUEST, "k")).rejects.toBeInstanceOf(ServerError);
    const cut = setup(() => {
      throw new Error("cut");
    });
    await expect(cut.orders.send(SESSION, REQUEST, "k")).rejects.toBeInstanceOf(NetworkError);
  });

  it.each([
    [403, "ACCESS_DENIED", { status: "forbidden" }],
    [409, "KEY_REUSED", { status: "keyReused" }],
    [429, "TOO_MANY_ATTEMPTS", { status: "tooMany" }],
    [413, "VALIDATION_FAILED", { status: "refused", problems: [{ code: "fileTooLarge" }] }],
  ])("PRO-02: %i maps", async (status, code, expected) => {
    const { orders } = setup(() => json(status, err(code)));
    await expect(orders.send(SESSION, REQUEST, "k")).resolves.toEqual(expected);
  });

  it("PRO-02: every documented reason has its problem", () => {
    const of = (name: string, reason: string) =>
      importProblems(err("RULE_REFUSED", [{ name, reason }]))[0];
    expect(of("file", "required")).toEqual({ code: "fileRequired" });
    expect(of("account", "accountSuspended")).toEqual({ code: "accountSuspended" });
    expect(of("file", "invalidType")).toEqual({ code: "fileInvalidType" });
    expect(of("file", "tooLarge")).toEqual({ code: "fileTooLarge" });
    expect(of("file", "empty")).toEqual({ code: "fileEmpty" });
    expect(of("file", "unreadable")).toEqual({ code: "fileUnreadable" });
    expect(of("file", "tooManyLines")).toEqual({ code: "fileTooManyLines", max: null });
    expect(of("columns.phone", "required")).toEqual({ code: "columnMissing", column: "phone" });
    for (const [name, reason] of [
      ["pickup_zone_id", "outOfZone"],
      ["pickup_start_at", "slotInvalid"],
      ["payment_mode", "contractRequired"],
      ["payment_mode", "invoiceOverdue"],
      ["account", "phoneNotVerified"],
      ["accepted_total_millimes", "quoteChanged"],
    ] as const) {
      expect(of(name, reason)).toEqual({ code: reason });
    }
    expect(of("pickup_address", "maxLength")).toEqual({ code: "fields" });
    expect(importProblems(null)).toEqual([{ code: "fields" }]);
  });

  it("RA13 R504 R505: the real send carries the fees the merchant saw, a dry run none", () => {
    const acceptedFees = {
      retry_fee_millimes: 1_000,
      return_fee_millimes: 5_000,
      travel_fee_millimes: 0,
    };
    const names = [
      "accepted_retry_fee_millimes",
      "accepted_return_fee_millimes",
      "accepted_travel_fee_millimes",
    ];
    const dry = importForm({ ...REQUEST, acceptedFees });
    expect(names.map((name) => dry.has(name))).toEqual([false, false, false]);
    const real = importForm({ ...REQUEST, dryRun: false, acceptedFees });
    expect(names.map((name) => real.get(name))).toEqual(["1000", "5000", "0"]);
    const without = importForm({ ...REQUEST, dryRun: false });
    expect(names.map((name) => without.has(name))).toEqual([false, false, false]);
  });

  it("RA13 R504 R505: a changed fee is one problem, apart from a changed price", () => {
    const changed = (...names: string[]) =>
      importProblems(
        err(
          "RULE_REFUSED",
          names.map((name) => ({ name, reason: "quoteChanged" })),
        ),
      );
    for (const fee of ["retry", "return", "travel"]) {
      expect(changed(`accepted_${fee}_fee_millimes`)).toEqual([{ code: "feesChanged" }]);
    }
    expect(
      changed(
        "accepted_total_millimes",
        "accepted_retry_fee_millimes",
        "accepted_travel_fee_millimes",
      ),
    ).toEqual([{ code: "quoteChanged" }, { code: "feesChanged" }]);
  });

  it.each(["invoiceOverdue", "creditLimitExceeded"] as const)(
    "R211: the order flow names %s",
    (reason) => {
      const body = err("RULE_REFUSED", [{ name: "payment_mode", reason }]);
      expect(mapOrderFailure(422, body)).toEqual({ kind: "refused", error: reason });
    },
  );
});
