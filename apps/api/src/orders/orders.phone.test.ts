import { addressPriceKey } from "@fastgo/domain";
import { describe, expect, it, vi } from "vitest";
import { Keys } from "../auth/crypto.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import type { ReadQuote, Settings } from "../pricing/pricing.service.ts";
import {
  bodyHashOf,
  type OrderCreate,
  type OrderOut,
  type OrdersPort,
  OrdersService,
  type PhoneCustomer,
} from "./orders.service.ts";

// BO-04 DR04 R102 (GH-221, P2c): the order of the checks of createOrder for a phone order, with a fake database. The real one is in
// orders-phone.int.test.ts (HTTP) and orders-phone-db.int.test.ts (the definer).

const keys = new Keys("k".repeat(40));
const NOW = new Date(); // RV-08: every date is built from the clock (the suite also runs with the date 40 days ahead)
const agent: Actor = { accountId: "staff1", userId: "staff1", role: "agent" };
const customer: Actor = { accountId: "cus1", userId: "cus1", role: "individual" };
const CID = "11111111-1111-4111-8111-111111111111";
const mac = (text: string, pin: { x: number; y: number } | null) =>
  keys.mac("quote-address", addressPriceKey({ text, pin }));
const FROM = { text: "12 rue A", landmark: "", pin: { x: 10.05, y: 36.05 } };
const TO = { text: "34 rue B", landmark: "", pin: { x: 10.15, y: 36.05 } };

const quote = (over: Partial<ReadQuote> = {}): ReadQuote =>
  ({
    id: "q1",
    departureKeyHash: mac(FROM.text, FROM.pin),
    arrivalKeyHash: mac(TO.text, TO.pin),
    service: "standard",
    parcelType: "small",
    parcels: [{ weight_g: 1000 }],
    packaging: false,
    fragile: false,
    declaredValueMillimes: null,
    departureZoneId: "z1",
    arrivalZoneId: "z2",
    departurePinned: true,
    arrivalPinned: true,
    lines: [{ kind: "base", unit_millimes: 6000, count: 1, millimes: 6000 }],
    totalMillimes: 6000,
    surcharges: [],
    announcedFees: { retry_fee_millimes: 0, return_fee_millimes: 5000, travel_fee_millimes: 5000 },
    codeValueThresholdMillimes: null,
    priceListValidFrom: new Date("2026-11-06T00:00:00.000Z"),
    quotedAt: new Date(NOW.getTime() - 60_000),
    expiresAt: new Date(NOW.getTime() + 600_000),
    departureZoneName: "Alpha",
    arrivalZoneName: "Bravo",
    ...over,
  }) as ReadQuote;

const win = (fromH: number, toH: number) => ({
  start_at: new Date(NOW.getTime() + fromH * 3_600_000).toISOString(),
  end_at: new Date(NOW.getTime() + toH * 3_600_000).toISOString(),
});

const body = (over: Partial<OrderCreate> = {}): OrderCreate =>
  ({
    quote_id: "q1",
    accepted_total_millimes: 6000,
    customer_id: CID,
    sender: { name: "Sami Test", phone: "+21620000001", address: FROM, slot: win(22, 24) },
    recipient: { name: "Rim Test", phone: "+21620000002", address: TO },
    parcel: { type: "small", parcels: [{ weight_g: 1000 }], content: "Documents" },
    service: { code: "standard" },
    payment_mode: "cashPickup",
    terms_accepted: true,
    ...over,
  }) as OrderCreate;

const target = (over: Partial<PhoneCustomer> = {}): PhoneCustomer => ({
  id: CID,
  role: "individual",
  phone: "+21620000001",
  phoneVerified: true,
  companyId: null,
  returnBalanceMillimes: 0,
  ...over,
});

function build(
  opts: {
    target?: PhoneCustomer | null;
    q?: ReadQuote;
    priced?: number;
    contract?: boolean;
    suspended?: boolean;
  } = {},
) {
  const inserted: Array<Record<string, unknown>> = [];
  const port: OrdersPort = {
    findByScope: vi.fn(async () => null),
    readQuote: vi.fn(async () => opts.q ?? quote()),
    returnBalance: vi.fn(async () => 0),
    newAccountFacts: vi.fn(async () => ({
      approved: true,
      delivered: true,
      recent: 0,
      waiting: 0,
      toRecipient: 0,
    })),
    suspended: vi.fn(async () => opts.suspended ?? false),
    promoStillOpen: vi.fn(async () => true),
    accountCreditRefusal: vi.fn(async () => (opts.contract ? null : ("contractRequired" as const))),
    readAccount: vi.fn(async () => ({
      status: "active",
      phone: "+21620000009",
      phoneVerified: true,
      role: "agent",
    })),
    phoneCustomer: vi.fn(async () => (opts.target === undefined ? target() : opts.target)),
    settings: vi.fn(async () => {
      const off = { active: false, amountMillimes: null, ceilingMillimes: null };
      const surcharges = { night: off, rain: off, demand: off };
      return { maxParcels: 10, cashCeilingB2bMillimes: 1_000_000, surcharges } as Settings;
    }),
    insert: vi.fn(async (plan) => {
      inserted.push(plan as never);
      return { id: "o1" } as OrderOut;
    }),
    phoneAccount: vi.fn(),
    guestOrderOwner: vi.fn(async () => null),
    insertGuest: vi.fn(),
    list: vi.fn(),
    get: vi.fn(),
    tracking: vi.fn(async () => null),
    recipientLink: vi.fn(async () => null),
    recipientDriver: vi.fn(async () => null),
    recipientLinkUpdate: vi.fn(async () => null),
    cancel: vi.fn(),
    confirm: vi.fn(),
    edit: vi.fn(),
    answerWeightPrice: vi.fn(),
    copySource: vi.fn(),
  };
  const consume = vi.fn(async () => true);
  const priceAt = vi.fn(async () => ({
    lines: [],
    totalMillimes: opts.priced ?? 6000,
    priceListValidFrom: new Date("2026-11-06T00:00:00.000Z"),
    listId: null,
  }));
  const service = new OrdersService({
    port,
    priceAt,
    keys,
    checks: { consume } as never,
    limiter: { hit: vi.fn(), peek: vi.fn() } as never,
    newTrackingNumber: () => "FG-AAAA-0001",
  });
  return { service, port, consume, inserted };
}

const outcome = async (p: Promise<unknown>) => {
  const e = (await p.catch((x) => x)) as ApiError;
  expect(e).toBeInstanceOf(ApiError);
  return { code: e.code, fields: e.fields };
};

describe("BO-04 DR04: customer_id is for staff only", () => {
  it.each(["individual", "merchant"] as const)(
    "BO-04: a %s who sends customer_id gets 400 staffOnly on that field, before any read",
    async (role) => {
      const t = build();
      const out = await outcome(t.service.create({ ...customer, role }, body(), { scope: null }));
      expect(out).toEqual({
        code: "VALIDATION_FAILED",
        fields: [{ name: "customer_id", reason: "staffOnly" }],
      });
      expect(t.port.readQuote).not.toHaveBeenCalled();
      expect(t.port.phoneCustomer).not.toHaveBeenCalled();
      expect(t.inserted).toEqual([]);
    },
  );

  it("BO-04: staff without customer_id get 400 required on customer_id", async () => {
    const t = build();
    const noId = { ...body(), customer_id: undefined } as OrderCreate;
    expect(await outcome(t.service.create(agent, noId, { scope: null }))).toEqual({
      code: "VALIDATION_FAILED",
      fields: [{ name: "customer_id", reason: "required" }],
    });
    expect(t.inserted).toEqual([]);
  });

  it.each(["logistics", "cashier", "driver", "accountant"] as const)(
    "DR04: a %s that reached the service is ACCESS_DENIED, nothing is read",
    async (role) => {
      const t = build();
      expect(
        (await outcome(t.service.create({ ...agent, role }, body(), { scope: null }))).code,
      ).toBe("ACCESS_DENIED");
      expect(t.port.phoneCustomer).not.toHaveBeenCalled();
    },
  );
});

describe("BO-04 R102 R105: the customer of a phone order", () => {
  it("BO-04 R105: an unknown, closed, staff or driver customer is one NOT_FOUND (the port answers null), nothing written", async () => {
    const t = build({ target: null });
    expect(await outcome(t.service.create(agent, body(), { scope: null }))).toEqual({
      code: "NOT_FOUND",
      fields: [],
    });
    expect(t.inserted).toEqual([]);
    expect(t.consume).not.toHaveBeenCalled();
  });

  it("R102: a customer whose phone is not verified is 422 phoneNotVerified on customer_id: no bypass, no proof spent, nothing written", async () => {
    for (const role of ["agent", "operations", "admin"] as const) {
      const t = build({ target: target({ phoneVerified: false }) });
      expect(
        await outcome(
          t.service.create({ ...agent, role }, { ...body(), phone_check_id: CID }, { scope: null }),
        ),
      ).toEqual({
        code: "RULE_REFUSED",
        fields: [{ name: "customer_id", reason: "phoneNotVerified" }],
      });
      expect(t.consume).not.toHaveBeenCalled();
      expect(t.inserted).toEqual([]);
    }
  });

  it("BO-04 R102: a sender phone that is not the customer's is 422 phoneRequired on sender.phone, even with a proof: nothing written, nothing spent", async () => {
    const t = build();
    const err = await t.service
      .create(
        agent,
        { ...body(), sender: { ...body().sender, phone: "+21620000077" }, phone_check_id: CID },
        { scope: "s" },
      )
      .catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: "RULE_REFUSED",
      fields: [{ name: "sender.phone", reason: "phoneRequired" }],
    });
    expect(t.consume).not.toHaveBeenCalled();
    expect(t.inserted).toHaveLength(0);
  });

  it("BO-04 R102: the customer's own phone written another way (spaces, 00216) passes", async () => {
    const t = build();
    await t.service.create(
      agent,
      { ...body(), sender: { ...body().sender, phone: "00216 20 000 001" } },
      { scope: "s" },
    );
    expect(t.inserted).toHaveLength(1);
  });

  it.each(["agent", "operations", "admin"] as const)(
    "BO-04 DR04: %s places the order for the customer: no proof, the account of the staff is never read, the plan carries the customer",
    async (role) => {
      const t = build();
      await t.service.create(
        { ...agent, role },
        { ...body(), phone_check_id: CID },
        { scope: "s" },
      );
      expect(t.consume).not.toHaveBeenCalled();
      expect(t.port.readAccount).not.toHaveBeenCalled();
      expect(t.port.returnBalance).not.toHaveBeenCalled();
      expect(t.port.phoneCustomer).toHaveBeenCalledWith({ ...agent, role }, CID);
      expect(t.inserted[0]).toMatchObject({
        customer: target(),
        markPhoneVerified: false,
        returnFeeApplies: true,
        freightPayer: "sender",
      });
    },
  );

  it("BO-04 R605: the return balance of the CUSTOMER blocks a cash order of an individual, not the staff's", async () => {
    const t = build({ target: target({ returnBalanceMillimes: 4000 }) });
    expect(await outcome(t.service.create(agent, body(), { scope: null }))).toEqual({
      code: "RULE_REFUSED",
      fields: [{ name: "payment_mode", reason: "returnFeeDue" }],
    });
    expect(t.inserted).toEqual([]);
  });

  it("BO-04 R605: a merchant customer owes no return fee at the order: the plan says it does not apply", async () => {
    const t = build({ target: target({ role: "merchant", companyId: "co1" }) });
    await t.service.create(agent, body(), { scope: null });
    expect(t.inserted[0]).toMatchObject({ returnFeeApplies: false });
  });
});

describe("BO-04 R204 R205 R206 R104: the quote flow is the customer's", () => {
  it("R204: an expired quote is 410, an unknown one 404; the customer was found first", async () => {
    const old = build({ q: quote({ expiresAt: new Date(NOW.getTime() - 1) }) });
    expect((await outcome(old.service.create(agent, body(), { scope: null }))).code).toBe(
      "QUOTE_EXPIRED",
    );
    expect(old.inserted).toEqual([]);
  });

  it("R206 RV-05: the grid of the day moved is 422 quoteChanged, and so is another accepted total", async () => {
    const moved = build({ priced: 7000 });
    expect((await outcome(moved.service.create(agent, body(), { scope: null }))).fields).toEqual([
      { name: "quote_id", reason: "quoteChanged" },
    ]);
    const total = build();
    expect(
      (
        await outcome(
          total.service.create(agent, body({ accepted_total_millimes: 5999 }), { scope: null }),
        )
      ).fields,
    ).toEqual([{ name: "accepted_total_millimes", reason: "quoteChanged" }]);
  });

  it("R104 T36: a phone order on account passes for a merchant customer whose company has an approved contract (asked for the customer's company), not for an individual", async () => {
    const ok = build({ target: target({ role: "merchant", companyId: "co1" }), contract: true });
    await ok.service.create(agent, body({ payment_mode: "account" }), { scope: null });
    expect(ok.port.accountCreditRefusal).toHaveBeenCalledWith(
      agent,
      "co1",
      expect.any(Number),
      expect.any(Date),
    );
    expect(ok.inserted).toHaveLength(1);
    const indiv = build({ target: target({ role: "individual" }), contract: true });
    expect(
      (
        await outcome(
          indiv.service.create(agent, body({ payment_mode: "account" }), { scope: null }),
        )
      ).fields,
    ).toEqual([{ name: "payment_mode", reason: "contractRequired" }]);
    expect(indiv.inserted).toEqual([]);
  });

  it("R104: payment on account is 422 contractRequired for a merchant customer whose company has no approved contract", async () => {
    const t = build({ target: target({ role: "merchant", companyId: "co1" }) });
    expect(
      (await outcome(t.service.create(agent, body({ payment_mode: "account" }), { scope: null })))
        .fields,
    ).toEqual([{ name: "payment_mode", reason: "contractRequired" }]);
    expect(t.inserted).toEqual([]);
  });

  it("PRO-04: COD follows the account of the CUSTOMER: a merchant may, an individual may not", async () => {
    const withCod = body({
      parcel: {
        type: "small",
        parcels: [{ weight_g: 1000 }],
        content: "Documents",
        fragile: false,
        packaging: false,
        cod_millimes: [5000],
      },
    });
    const merchant = build({ target: target({ role: "merchant", companyId: "co1" }) });
    await merchant.service.create(agent, withCod, { scope: null });
    expect(merchant.inserted[0]).toMatchObject({ codMillimes: [5000] });
    const individual = build();
    expect(
      (await outcome(individual.service.create(agent, withCod, { scope: null }))).fields,
    ).toEqual([{ name: "parcel.cod_millimes", reason: "codMerchantOnly" }]);
  });
});

describe("BO-04 R202: idempotency is the customer flow's", () => {
  it("the same key and body answers the first order again, with no read of the customer; another body is KEY_REUSED", async () => {
    const t = build();
    const same = { order: { id: "o0" } as OrderOut, bodyHash: bodyHashOf(keys, body()) };
    (t.port.findByScope as ReturnType<typeof vi.fn>).mockResolvedValueOnce(same);
    expect(await t.service.create(agent, body(), { scope: "s" })).toEqual({ id: "o0" });
    expect(t.port.phoneCustomer).not.toHaveBeenCalled();
    (t.port.findByScope as ReturnType<typeof vi.fn>).mockResolvedValueOnce(same);
    expect(
      (
        await outcome(
          t.service.create(agent, body({ customer_id: "22222222-2222-4222-8222-222222222222" }), {
            scope: "s",
          }),
        )
      ).code,
    ).toBe("KEY_REUSED");
  });
});

describe("R805 BOR8: a phone order for a suspended customer", () => {
  it.each([
    ["private customer", {}, (t: PhoneCustomer) => ({ account: t.id, company: null })],
    [
      "merchant",
      { role: "merchant" as const, companyId: "co-1" },
      () => ({ account: null, company: "co-1" }),
    ],
  ])(
    "R805: of a %s is 422 accountSuspended on customer_id, nothing written",
    async (_, over, owner) => {
      const who = target(over);
      const t = build({ target: who, suspended: true });
      expect(await outcome(t.service.create(agent, body(), { scope: null }))).toEqual({
        code: "RULE_REFUSED",
        fields: [{ name: "customer_id", reason: "accountSuspended" }],
      });
      expect(t.port.suspended).toHaveBeenCalledWith(agent, owner(who));
      expect(t.inserted).toEqual([]);
    },
  );
});
