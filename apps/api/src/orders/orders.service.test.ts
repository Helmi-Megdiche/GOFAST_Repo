import { addressPriceKey } from "@fastgo/domain";
import type { NewAccountFacts } from "@fastgo/domain";
import { PROVISIONAL } from "../provisional.ts";
import { describe, expect, it, vi } from "vitest";
import { Keys } from "../auth/crypto.ts";
import { DELIVERY_CODE_SEAL_INFO, sealDeliveryCode } from "../driver/delivery-code-seal.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import type { ReadQuote, Settings } from "../pricing/pricing.service.ts";
import {
  bodyHashOf,
  type CancelDecision,
  fieldsWithNul,
  type ListInput,
  type GuestPlan,
  type LockedOrder,
  type OrderCreate,
  type OrderOut,
  type OrdersPort,
  OrdersService,
  RECIPIENT_TOKEN,
  recipientTokenHash,
  ORDER_LIMITS,
  ScopeTaken,
  TRACKING_LIMITS,
} from "./orders.service.ts";

// GH-22 (PR 4b-2a): the order of the checks of createOrder, with a fake database. The real one is in orders.api.int.test.ts.

const keys = new Keys("k".repeat(40));
const bodyHashFor = (b: OrderCreate) => bodyHashOf(keys, b);
// RV-08: `pnpm test` runs this suite twice, the second time with the system date 40 days ahead (src/test-setup.ts, as in packages/domain).
// The service reads the real clock here (no injected `now`), and every date of the fixtures is built from it: a date written as a
// literal (a quote that expires on 2026-11-25, a slot on 2026-11-21) is expired, or in the past, in the shifted run, and the run fails.
const NOW = new Date();
const actor: Actor = { accountId: "acc", userId: "acc", role: "individual" };
const OFF = { active: false, amountMillimes: null, ceilingMillimes: null };
const settings = {
  maxParcels: 10,
  cashCeilingB2bMillimes: 1_000_000,
  cutoffMinutes: { express: null, standard: null, scheduled: null },
  parcelLimits: {
    document: { maxWeightG: null, maxSideCm: null },
    small: { maxWeightG: null, maxSideCm: null },
    medium: { maxWeightG: null, maxSideCm: null },
    large: { maxWeightG: null, maxSideCm: null },
  },
  forbiddenObjects: null,
  surcharges: { night: OFF, rain: OFF, demand: OFF },
} as Settings;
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
    lines: [
      { kind: "base", unit_millimes: 6000, count: 1, millimes: 6000 },
      { kind: "vat", unit_millimes: null, count: 1, millimes: null },
    ],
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
    sender: { name: "S", phone: "+21620000001", address: FROM, slot: win(22, 24) },
    recipient: { name: "R", phone: "+21620000002", address: TO },
    parcel: { type: "small", parcels: [{ weight_g: 1000 }], content: "Documents" },
    service: { code: "standard" },
    payment_mode: "cashPickup",
    terms_accepted: true,
    ...over,
  }) as OrderCreate;

function build(
  opts: {
    account?: {
      status: string;
      phone: string | null;
      phoneVerified: boolean;
      role?: string;
    } | null;
    q?: ReadQuote | null;
    priced?: { totalMillimes: number; priceListValidFrom: Date };
    proofOk?: boolean;
    phoneKind?: "none" | "light" | "full";
    guestOwner?: string | null;
    returnBalance?: number;
    facts?: NewAccountFacts;
    /** BOR8: staff suspended this customer. */
    suspended?: boolean;
    /** R104: the company has an approved contract (default: none). */
    contract?: boolean;
    settings?: Settings;
  } = {},
) {
  const inserted: unknown[] = [];
  const port: OrdersPort = {
    findByScope: vi.fn(async () => null),
    readQuote: vi.fn(async () => (opts.q === undefined ? quote() : opts.q)),
    returnBalance: vi.fn(async () => opts.returnBalance ?? 0),
    newAccountFacts: vi.fn(
      async () =>
        opts.facts ?? { approved: true, delivered: true, recent: 0, waiting: 0, toRecipient: 0 },
    ),
    suspended: vi.fn(async () => opts.suspended ?? false),
    promoStillOpen: vi.fn(async () => true),
    accountCreditRefusal: vi.fn(async () => (opts.contract ? null : ("contractRequired" as const))),
    readAccount: vi.fn(async () =>
      opts.account === undefined
        ? { status: "active", phone: "+21620000001", phoneVerified: false, role: "individual" }
        : opts.account && { role: "individual", ...opts.account },
    ),
    phoneCustomer: vi.fn(async () => null),
    settings: vi.fn(async () => opts.settings ?? settings),
    insert: vi.fn(async (plan) => {
      inserted.push(plan);
      return { id: "o1" } as OrderOut;
    }),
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
    phoneAccount: vi.fn(async () => ({
      kind: opts.phoneKind ?? "none",
      returnBalanceMillimes: opts.returnBalance ?? 0,
      suspended: opts.suspended ?? false,
    })),
    guestOrderOwner: vi.fn(async () => opts.guestOwner ?? null),
    // #181 B2: one transaction in the repo; here the plan is kept, with the account the repo would have found or made.
    insertGuest: vi.fn(async (plan: GuestPlan) => {
      const created = (opts.phoneKind ?? "none") === "none";
      inserted.push({
        ...plan,
        actor: { userId: "light-1", accountId: "light-1", role: "individual" },
        autoConfirm: plan.autoConfirmFor(!created),
        markPhoneVerified: false,
      });
      return { order: { id: "o1" } as OrderOut, accountId: "light-1" };
    }),
  };
  const consume = vi.fn(async () => opts.proofOk ?? true);
  const peek = vi.fn(async () => opts.proofOk ?? true);
  const counts = new Map<string, number>();
  const limiter = {
    hit: vi.fn(async (k: string, limit: number) => {
      counts.set(k, (counts.get(k) ?? 0) + 1);
      return {
        allowed: (counts.get(k) ?? 0) <= limit,
        count: counts.get(k) ?? 0,
        retryAfterMs: 1000,
      };
    }),
    peek: vi.fn(async (k: string) => ({ count: counts.get(k) ?? 0, retryAfterMs: 1000 })),
    undo: vi.fn(async (k: string) => void counts.set(k, (counts.get(k) ?? 1) - 1)),
  };
  const priceAt = vi.fn(async () => ({
    lines: [],
    totalMillimes: opts.priced?.totalMillimes ?? 6000,
    priceListValidFrom: opts.priced?.priceListValidFrom ?? new Date("2026-11-06T00:00:00.000Z"),
    listId: null,
  }));
  const service = new OrdersService({
    port,
    priceAt,
    keys,
    checks: { consume, peek } as never,
    limiter: limiter as never,
    newTrackingNumber: () => "FG-AAAA-0001",
  });
  return { service, port, consume, peek, priceAt, inserted, limiter };
}

const reasonOf = async (p: Promise<unknown>) => {
  const e = (await p.catch((x) => x)) as ApiError;
  expect(e).toBeInstanceOf(ApiError);
  return { code: e.code, fields: e.fields };
};

describe("GH-22 RV-05 R202: createOrder spends the phone proof last, once", () => {
  it("a refusal of any kind before the proof leaves it unspent and writes nothing", async () => {
    const cases: Array<[string, Partial<OrderCreate>, Parameters<typeof build>[0]]> = [
      ["accepted total", { accepted_total_millimes: 5999 }, {}],
      [
        "address",
        {
          recipient: {
            ...body().recipient,
            address: { text: "ailleurs", landmark: "", pin: TO.pin },
          },
        },
        {},
      ],
      ["service", { service: { code: "express" } }, {}],
      ["account payment", { payment_mode: "account" }, {}],
      ["freight due without acceptance", { payment_mode: "cashDelivery" }, {}],
      [
        "grid moved",
        {},
        {
          priced: { totalMillimes: 7000, priceListValidFrom: new Date("2026-11-06T00:00:00.000Z") },
        },
      ],
      [
        "grid date moved",
        {},
        {
          priced: { totalMillimes: 6000, priceListValidFrom: new Date("2026-11-19T00:00:00.000Z") },
        },
      ],
      [
        "closed account",
        {},
        { account: { status: "closed", phone: "+21620000001", phoneVerified: false } },
      ],
    ];
    for (const [name, over, opts] of cases) {
      const t = build(opts);
      await expect(
        t.service.create(
          actor,
          { ...body(over), phone_check_id: "11111111-1111-4111-8111-111111111111" },
          { scope: null },
        ),
        name,
      ).rejects.toBeInstanceOf(ApiError);
      expect(t.consume, name).not.toHaveBeenCalled();
      expect(t.inserted, name).toEqual([]);
    }
  });

  it("an expired quote is 410 and an unknown one 404, before anything else", async () => {
    const old = build({ q: quote({ expiresAt: new Date(NOW.getTime() - 1) }) });
    expect((await reasonOf(old.service.create(actor, body(), { scope: null }))).code).toBe(
      "QUOTE_EXPIRED",
    );
    const none = build({ q: null });
    expect((await reasonOf(none.service.create(actor, body(), { scope: null }))).code).toBe(
      "NOT_FOUND",
    );
    expect(old.priceAt).not.toHaveBeenCalled();
  });

  it("an unverified phone with no proof is phoneRequired; with a proof the proof is consumed once, for the sender phone, and the order is inserted", async () => {
    const t = build();
    expect((await reasonOf(t.service.create(actor, body(), { scope: null }))).fields).toEqual([
      { name: "phone_check_id", reason: "phoneRequired" },
    ]);
    await t.service.create(
      actor,
      { ...body(), phone_check_id: "11111111-1111-4111-8111-111111111111" },
      { scope: "s" },
    );
    expect(t.consume).toHaveBeenCalledTimes(1);
    expect(t.consume).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      "+21620000001",
      "order",
    );
    expect(t.inserted).toHaveLength(1);
    expect(t.inserted[0]).toMatchObject({
      markPhoneVerified: true,
      freightPayer: "sender",
      addressUnconfirmed: false,
      nullLines: ["vat"],
    });
  });

  it("a proof for another sender phone lets the order through and marks no account verified", async () => {
    const t = build();
    const other = { ...body().sender, phone: "+21620000009" };
    await t.service.create(
      actor,
      { ...body(), sender: other, phone_check_id: "11111111-1111-4111-8111-111111111111" },
      { scope: null },
    );
    expect(t.inserted[0]).toMatchObject({ markPhoneVerified: false });
  });

  it("(a) a verified account, the sender is the account phone, no proof: the order is created and no proof is spent", async () => {
    const t = build({ account: { status: "active", phone: "+21620000001", phoneVerified: true } });
    await t.service.create(actor, body(), { scope: null });
    expect(t.consume).not.toHaveBeenCalled();
    expect(t.inserted).toHaveLength(1);
    // a proof sent for the account's own verified phone is not needed either, so it is not spent
    await t.service.create(
      actor,
      { ...body(), phone_check_id: "11111111-1111-4111-8111-111111111111" },
      { scope: null },
    );
    expect(t.consume).not.toHaveBeenCalled();
  });

  it("(b) a verified account, another sender phone, no proof: phoneRequired, nothing written (the contract: while THAT phone is not verified)", async () => {
    const t = build({ account: { status: "active", phone: "+21620000001", phoneVerified: true } });
    const other = { ...body().sender, phone: "+21620000009" };
    expect(
      (await reasonOf(t.service.create(actor, { ...body(), sender: other }, { scope: null })))
        .fields,
    ).toEqual([{ name: "phone_check_id", reason: "phoneRequired" }]);
    expect(t.inserted).toEqual([]);
  });

  it("(c) a verified account, another sender phone, a valid proof for it: created, the proof spent for that phone, the account is not touched", async () => {
    const t = build({ account: { status: "active", phone: "+21620000001", phoneVerified: true } });
    const other = { ...body().sender, phone: "+21620000009" };
    await t.service.create(
      actor,
      { ...body(), sender: other, phone_check_id: "11111111-1111-4111-8111-111111111111" },
      { scope: null },
    );
    expect(t.consume).toHaveBeenCalledTimes(1);
    expect(t.consume).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      "+21620000009",
      "order",
    );
    expect(t.inserted[0]).toMatchObject({ markPhoneVerified: false });
  });

  it("a spent or wrong proof is invalid on phone_check_id and nothing is written", async () => {
    const t = build({ proofOk: false });
    expect(
      (
        await reasonOf(
          t.service.create(
            actor,
            { ...body(), phone_check_id: "11111111-1111-4111-8111-111111111111" },
            { scope: null },
          ),
        )
      ).fields,
    ).toEqual([{ name: "phone_check_id", reason: "invalid" }]);
    expect(t.inserted).toEqual([]);
  });

  it("freight due, accepted, makes the recipient the freight payer; an unpinned address is flagged", async () => {
    const t = build({
      account: { status: "active", phone: "+21620000001", phoneVerified: true },
      q: quote({ arrivalPinned: false }),
    });
    await t.service.create(
      actor,
      { ...body(), payment_mode: "cashDelivery", freight_payer_accepted: true },
      { scope: null },
    );
    expect(t.inserted[0]).toMatchObject({ freightPayer: "recipient", addressUnconfirmed: true });
  });

  const hashOf = (b: OrderCreate) => bodyHashOf(keys, b);
  const found = (b: OrderCreate, id = "o0") => ({ order: { id } as OrderOut, bodyHash: hashOf(b) });

  it("R202: a call whose scope already has the order of the same body answers it again, with no check and no proof spent", async () => {
    const t = build();
    (t.port.findByScope as ReturnType<typeof vi.fn>).mockResolvedValueOnce(found(body()));
    expect(await t.service.create(actor, body(), { scope: "s" })).toEqual({ id: "o0" });
    expect(t.port.readQuote).not.toHaveBeenCalled();
    expect(t.consume).not.toHaveBeenCalled();
  });

  it("R202: the order of the scope was made from ANOTHER body (its key expired, the scope is not freed yet): never answered, KEY_REUSED, nothing written, no proof spent", async () => {
    const t = build({ account: { status: "active", phone: "+21620000001", phoneVerified: true } });
    const other = body({ parcel: { ...body().parcel, content: "Autre contenu" } });
    (t.port.findByScope as ReturnType<typeof vi.fn>).mockResolvedValue(found(other));
    expect((await reasonOf(t.service.create(actor, body(), { scope: "s" }))).code).toBe(
      "KEY_REUSED",
    );
    expect(t.consume).not.toHaveBeenCalled();
    expect(t.port.readQuote).not.toHaveBeenCalled();
    expect(t.inserted).toEqual([]);
  });

  it("R202 CMD-10: the first call of the key made the order after the look and used the code up: that order is answered, never promoInvalid", async () => {
    const t = build({
      q: quote({
        promo: { id: "p1", code: "HIVER", terms: { kind: "amount", amountMillimes: 100 } },
      }),
    });
    (t.port.promoStillOpen as ReturnType<typeof vi.fn>).mockResolvedValue(false);
    (t.port.findByScope as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(found(body(), "o9"));
    expect(await t.service.create(actor, body(), { scope: "s" })).toEqual({ id: "o9" });
    // no order of this key: the refusal
    (t.port.findByScope as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    expect(await reasonOf(t.service.create(actor, body(), { scope: "s" }))).toEqual({
      code: "RULE_REFUSED",
      fields: [{ name: "promo_code", reason: "promoInvalid" }],
    });
    expect(t.consume).not.toHaveBeenCalled();
    expect(t.inserted).toEqual([]);
  });

  it("R202: a ScopeTaken from the insert answers the order of the other call when it is the same body; if there is none, 409 request busy (#193)", async () => {
    const t = build({ account: { status: "active", phone: "+21620000001", phoneVerified: true } });
    (t.port.insert as ReturnType<typeof vi.fn>).mockRejectedValue(new ScopeTaken());
    (t.port.findByScope as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(found(body(), "o9"));
    expect(await t.service.create(actor, body(), { scope: "s" })).toEqual({ id: "o9" });
    (t.port.findByScope as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    // #193: the #139 "busy" answer (ask again with the same key), the one 409 any write may give.
    expect(await reasonOf(t.service.create(actor, body(), { scope: "s" }))).toEqual({
      code: "STATE_CONFLICT",
      fields: [{ name: "request", reason: "busy" }],
    });
  });

  it("R202: the plan carries the print of the body, which does not depend on the order of the keys", async () => {
    const t = build({ account: { status: "active", phone: "+21620000001", phoneVerified: true } });
    await t.service.create(actor, body(), { scope: "s" });
    expect(t.inserted[0]).toMatchObject({ bodyHash: hashOf(body()) });
    const b = body();
    expect(
      hashOf({
        ...b,
        recipient: Object.fromEntries(
          Object.entries(b.recipient).reverse(),
        ) as OrderCreate["recipient"],
      }),
    ).toBe(hashOf(b));
    expect(hashOf({ ...b, parcel: { ...b.parcel, content: "x" } })).not.toBe(hashOf(b));
  });

  it("too many parcels is tooManyParcels before the quote is compared", async () => {
    const t = build({ account: { status: "active", phone: "+21620000001", phoneVerified: true } });
    const eleven = {
      ...body().parcel,
      parcels: Array.from({ length: 11 }, () => ({ weight_g: 100 })),
    };
    expect(
      (await reasonOf(t.service.create(actor, { ...body(), parcel: eleven }, { scope: null })))
        .fields,
    ).toEqual([{ name: "parcel.parcels", reason: "tooManyParcels" }]);
  });
});

describe("GH-22 RV-22: text the database cannot hold, and dates it cannot read, are 400 before anything", () => {
  it("fieldsWithNul names each text field with a NUL character, and only those", () => {
    const b = body();
    expect(fieldsWithNul(b)).toEqual([]);
    const bad = {
      ...b,
      sender: { ...b.sender, name: "a\u0000" },
      parcel: { ...b.parcel, content: "\u0000" },
      recipient: { ...b.recipient, instructions: "x\u0000y" },
    } as OrderCreate;
    expect(fieldsWithNul(bad).map((f) => f.name)).toEqual([
      "sender.name",
      "recipient.instructions",
      "parcel.content",
    ]);
  });
  it("create refuses it with 400 VALIDATION_FAILED, no proof spent, nothing written", async () => {
    const t = build();
    const res = await reasonOf(
      t.service.create(
        actor,
        {
          ...body({ sender: { ...body().sender, name: "a\u0000b" } }),
          phone_check_id: "11111111-1111-4111-8111-111111111111",
        },
        { scope: null },
      ),
    );
    expect(res).toEqual({
      code: "VALIDATION_FAILED",
      fields: [{ name: "sender.name", reason: "invalid" }],
    });
    expect(t.consume).not.toHaveBeenCalled();
    expect(t.inserted).toEqual([]);
  });
  it("list refuses a from or to the database cannot read (year 0000, a day that does not exist) with 400, before any query", async () => {
    const t = build();
    for (const q of [{ from: "0000-01-01" }, { to: "0000-12-31" }, { from: "2026-02-30" }]) {
      const res = await reasonOf(t.service.list(actor, { limit: 10, ...q }));
      expect(res.code).toBe("VALIDATION_FAILED");
      expect(res.fields[0]?.name).toBe(Object.keys(q)[0]);
    }
    expect(t.port.list).not.toHaveBeenCalled();
  });
});

describe("GH-22 R503 R504: the slots are checked before the proof is spent and before any write", () => {
  const PROOF = "11111111-1111-4111-8111-111111111111";
  const cases: Array<[string, Partial<OrderCreate>, string]> = [
    ["scheduled with no slot", { service: { code: "scheduled" } }, "service.slot"],
    [
      "a slot with the standard service",
      { service: { code: "standard", slot: win(48, 50) } },
      "service.slot",
    ],
    [
      "a delivery slot that ends before it starts",
      { service: { code: "scheduled", slot: win(50, 48) } },
      "service.slot",
    ],
    [
      "a pickup window that ends before it starts",
      { sender: { ...body().sender, slot: win(26, 24) } },
      "sender.slot",
    ],
    [
      "a pickup window that ends where it starts",
      { sender: { ...body().sender, slot: win(26, 26) } },
      "sender.slot",
    ],
    [
      "a pickup window that has already ended",
      { sender: { ...body().sender, slot: win(-3, -1) } },
      "sender.slot",
    ],
    // GH-26 R7 (answer A, comment on #26, 8 Dec 19:43Z): the pickup starts before the delivery slot ends
    [
      "a pickup that starts where the delivery slot ends",
      {
        service: { code: "scheduled", slot: win(48, 50) },
        sender: { ...body().sender, slot: win(50, 52) },
      },
      "sender.slot",
    ],
  ];
  for (const [name, over, field] of cases) {
    it(`${name}: 422 slotInvalid on ${field}, no proof spent, nothing written`, async () => {
      // scheduled needs the quote to be of that service: the slots are checked first, so the quote is never compared
      const t = build();
      const res = await reasonOf(
        t.service.create(actor, { ...body(over), phone_check_id: PROOF }, { scope: null }),
      );
      expect(res).toEqual({
        code: "RULE_REFUSED",
        fields: [{ name: field, reason: "slotInvalid" }],
      });
      expect(t.consume).not.toHaveBeenCalled();
      expect(t.inserted).toEqual([]);
    });
  }
  it("a scheduled order with a good slot goes through the slot check", async () => {
    const t = build({
      q: quote({ service: "scheduled" }),
      account: { status: "active", phone: "+21620000001", phoneVerified: true },
    });
    await t.service.create(actor, body({ service: { code: "scheduled", slot: win(48, 50) } }), {
      scope: null,
    });
    expect(t.inserted).toHaveLength(1);
  });
  it("R7: a pickup that starts one minute before the delivery slot ends goes through", async () => {
    const t = build({
      q: quote({ service: "scheduled" }),
      account: { status: "active", phone: "+21620000001", phoneVerified: true },
    });
    const start = new Date(win(50, 51).start_at).getTime() - 60_000;
    await t.service.create(
      actor,
      body({
        service: { code: "scheduled", slot: win(48, 50) },
        sender: {
          ...body().sender,
          slot: { start_at: new Date(start).toISOString(), end_at: win(51, 51).end_at },
        },
      }),
      { scope: null },
    );
    expect(t.inserted).toHaveLength(1);
  });
});

describe("GH-22 T11 R405: the public tracking limits", () => {
  it("counts a miss only when the number does not exist, and refuses every call of the IP after the limit", async () => {
    const t = build();
    for (let i = 0; i < TRACKING_LIMITS.misses.limit; i += 1)
      expect(
        (await reasonOf(t.service.tracking("FG-NOPE-0000", "fr", { ip: "1.1.1.1" }))).code,
      ).toBe("NOT_FOUND");
    const blocked = await reasonOf(t.service.tracking("FG-NOPE-0000", "fr", { ip: "1.1.1.1" }));
    expect(blocked.code).toBe("TOO_MANY_ATTEMPTS");
    // another IP is not affected; a found number does not count as a miss
    (t.port.tracking as ReturnType<typeof vi.fn>).mockResolvedValue({ status: "received" });
    expect(await t.service.tracking("FG-OKOK-0000", "fr", { ip: "2.2.2.2" })).toEqual({
      status: "received",
    });
  });

  it("the 121st call of an IP in a minute is 429 with a wait, found numbers included; another IP is not affected", async () => {
    const t = build();
    (t.port.tracking as ReturnType<typeof vi.fn>).mockResolvedValue({ status: "received" });
    for (let i = 0; i < TRACKING_LIMITS.perIp.limit; i += 1)
      await t.service.tracking("FG-OKOK-0000", "fr", { ip: "3.3.3.3" });
    const blocked = (await t.service
      .tracking("FG-OKOK-0000", "fr", { ip: "3.3.3.3" })
      .catch((e) => e)) as ApiError;
    expect([blocked.code, blocked.status, blocked.retryAfterSeconds]).toEqual([
      "TOO_MANY_ATTEMPTS",
      429,
      1,
    ]);
    expect(await t.service.tracking("FG-OKOK-0000", "fr", { ip: "4.4.4.4" })).toEqual({
      status: "received",
    });
  });

  it("a malformed number (refused by the guard before the route) is counted in the 120 a minute and as a miss", async () => {
    const t = build();
    // 19 malformed numbers are 19 misses: one more miss is allowed, the next call is refused
    for (let i = 0; i < TRACKING_LIMITS.misses.limit - 1; i += 1)
      await t.service.malformedTracking({ ip: "5.5.5.5" });
    expect(t.limiter.hit).toHaveBeenCalledWith(expect.stringMatching(/^rl:tracking:/), 120, 60_000);
    expect((await reasonOf(t.service.tracking("FG-NOPE-0000", "fr", { ip: "5.5.5.5" }))).code).toBe(
      "NOT_FOUND",
    ); // the 20th miss
    expect((await reasonOf(t.service.tracking("FG-NOPE-0000", "fr", { ip: "5.5.5.5" }))).code).toBe(
      "TOO_MANY_ATTEMPTS",
    );
    // and the other way round: past the limit, a malformed number is a 429 too, not a 400
    expect((await reasonOf(t.service.malformedTracking({ ip: "5.5.5.5" }))).code).toBe(
      "TOO_MANY_ATTEMPTS",
    );
    // another IP is not affected
    await expect(t.service.malformedTracking({ ip: "6.6.6.6" })).resolves.toBeUndefined();
  });

  it("SEC1 T11: an IPv6 address counts by its /64 network, for the numbers and for the recipient's links", async () => {
    const t = build();
    const token = "A".repeat(22);
    for (let i = 0; i < TRACKING_LIMITS.misses.limit; i += 1) {
      await t.service.malformedTracking({ ip: `2001:db8:1:2::${i + 1}` });
      await t.service.malformedRecipientLink({ ip: `2001:db8:1:2:${i + 1}::1` });
    }
    const same = { ip: "2001:db8:1:2:ffff::9" };
    const other = { ip: "2001:db8:1:3::1" };
    for (const [ip, code] of [
      [same, "TOO_MANY_ATTEMPTS"],
      [other, "NOT_FOUND"],
    ] as const) {
      expect((await reasonOf(t.service.tracking("FG-NOPE-0000", "fr", ip))).code).toBe(code);
      expect((await reasonOf(t.service.recipientLink(token, ip))).code).toBe(code);
    }
  });
});

describe("SUI-02 R406 T11: the recipient link", () => {
  const TOKEN = "AAAAAAAAAAAAAAAAAAAAAA";
  const raw = (sealed: string | null) => ({
    tracking_number: "FG-AAAA-0001",
    status: "in_transit",
    eta_at: null,
    eta_from: null,
    history: [],
    locale: "ar",
    sender_name: null,
    amount_due_millimes: 0,
    address: "Rue Test",
    landmark: null,
    instructions: "",
    parcels: [{ position: 1, status: "in_transit", sealed }],
  });

  it("T11 R406: the token shape is 22 base64url characters, and the stored value is the sha256 hex of the token", () => {
    expect(RECIPIENT_TOKEN.test(TOKEN)).toBe(true);
    expect(RECIPIENT_TOKEN.test("short")).toBe(false);
    expect(RECIPIENT_TOKEN.test(`${TOKEN}=`)).toBe(false);
    expect(recipientTokenHash(TOKEN)).toBe(
      "8a5bdb4cc15164126c6ef2668de9dd240d299ce6397a42c95a9411b93d080ed8",
    );
  });

  it("SUI-02: the service opens the sealed code and hands the clear one; a seal that does not open is a null code, not a 500", async () => {
    const t = build();
    const good = sealDeliveryCode(keys.derive(DELIVERY_CODE_SEAL_INFO), "4821");
    const other = sealDeliveryCode(Buffer.alloc(32, 9), "1111");
    (t.port.recipientLink as ReturnType<typeof vi.fn>).mockResolvedValueOnce(raw(good));
    const out = await t.service.recipientLink(TOKEN, { ip: "7.7.7.7" });
    expect(out.parcels).toEqual([
      { position: 1, status: "in_transit", delivery_code: "4821", no_try_left: false },
    ]);
    expect(JSON.stringify(out)).not.toContain("sealed");
    expect(t.port.recipientLink).toHaveBeenCalledWith(recipientTokenHash(TOKEN), expect.any(Date));
    (t.port.recipientLink as ReturnType<typeof vi.fn>).mockResolvedValueOnce(raw(other));
    expect(
      (await t.service.recipientLink(TOKEN, { ip: "7.7.7.7" })).parcels[0]!.delivery_code,
    ).toBeNull();
    (t.port.recipientLink as ReturnType<typeof vi.fn>).mockResolvedValueOnce(raw(null));
    expect(
      (await t.service.recipientLink(TOKEN, { ip: "7.7.7.7" })).parcels[0]!.delivery_code,
    ).toBeNull();
  });

  it("T11: a miss (and a malformed token) is counted under its own key, and past the limit every call of the IP is 429", async () => {
    const t = build();
    for (let i = 0; i < TRACKING_LIMITS.misses.limit - 1; i += 1)
      await t.service.malformedRecipientLink({ ip: "8.8.8.8" });
    expect((await reasonOf(t.service.recipientLink(TOKEN, { ip: "8.8.8.8" }))).code).toBe(
      "NOT_FOUND",
    );
    expect((await reasonOf(t.service.recipientLink(TOKEN, { ip: "8.8.8.8" }))).code).toBe(
      "TOO_MANY_ATTEMPTS",
    );
    const keysUsed = (t.limiter.hit as ReturnType<typeof vi.fn>).mock.calls.map(
      (c) => c[0] as string,
    );
    expect(keysUsed.some((k) => k.startsWith("rl:recipient-link-miss:"))).toBe(true);
    expect(keysUsed.some((k) => k.startsWith("rl:tracking-miss:"))).toBe(false);
    // the misses of the links do not block the tracking of the same IP
    await expect(t.service.tracking("FG-NOPE-0000", "fr", { ip: "8.8.8.8" })).rejects.toMatchObject(
      {
        code: "NOT_FOUND",
      },
    );
  });
});

// ---- GH-22 PR 4b-2b: cancel, confirm, auto-confirm ----------------------------------------------------------------------------

const facts = (over: Partial<LockedOrder> = {}): LockedOrder => ({
  status: "received",
  totalMillimes: 6000,
  addressUnconfirmed: false,
  lines: [
    { kind: "base", millimes: 6000 },
    { kind: "vat", millimes: null },
  ],
  pickupArrivedAt: null,
  cancelFee: null,
  cancelFeeMillimes: null,
  canceledAt: null,
  settings: { cancelFeeMillimes: 5000, autoConfirmMaxMillimes: 100_000 },
  ...over,
});
const staffActor: Actor = { accountId: "st", userId: "st", role: "agent" };

/** Runs `cancel` with a port whose lock returns `f`; gives what the service decided, or the refusal. */
async function decideCancel(
  f: LockedOrder,
  accepted: "none" | "applies" | "backOfficeDecides",
  who: Actor = actor,
  // RV-05 (GH-152): `applies` carries the amount shown; by default the amount the facts charge. null sends none.
  amount: number | null = accepted === "applies" ? f.settings.cancelFeeMillimes : null,
) {
  const t = build();
  let decision: CancelDecision | undefined;
  (t.port.cancel as ReturnType<typeof vi.fn>).mockImplementation(
    async (_a: Actor, _id: string, decide: (x: LockedOrder) => CancelDecision) => {
      decision = decide(f);
      return { status: "canceled", fee: decision.kind === "replay" ? decision.fee : decision.fee };
    },
  );
  const res = await t.service
    .cancel(who, "o1", {
      accepted_fee: accepted,
      ...(amount === null ? {} : { accepted_fee_millimes: amount }),
    })
    .then((r) => ({ ok: r }))
    .catch((e) => ({ err: e as ApiError }));
  return { res, decision };
}

describe("GH-22 R212 RV-05: cancelOrder decides from the domain rule, under the lock", () => {
  const arrived = "2026-11-20T09:00:00.000Z";
  it.each([
    ["received", null, "none", null],
    ["confirmed", null, "none", null],
    ["assigned", null, "none", null],
    ["assigned", arrived, "applies", 5000],
    ["pickup_failed", null, "backOfficeDecides", null],
  ] as const)(
    "a customer who accepts the fee of %s (arrived %s) cancels with %s",
    async (status, at, fee, amount) => {
      const { res, decision } = await decideCancel(facts({ status, pickupArrivedAt: at }), fee);
      expect(res).toHaveProperty("ok");
      expect(decision).toEqual({
        kind: "cancel",
        expectedStatus: status,
        fee,
        feeMillimes: amount,
      });
    },
  );

  it("a customer who accepts another fee gets feeRequired, even a fee that became free (Q4)", async () => {
    for (const [f, accepted] of [
      [facts({ status: "assigned", pickupArrivedAt: "2026-11-20T09:00:00.000Z" }), "none"],
      [facts({ status: "received" }), "applies"],
      [facts({ status: "pickup_failed" }), "applies"],
    ] as const) {
      const { res } = await decideCancel(f, accepted);
      expect((res as { err: ApiError }).err.code).toBe("RULE_REFUSED");
      expect((res as { err: ApiError }).err.fields).toEqual([
        { name: "accepted_fee", reason: "feeRequired" },
      ]);
    }
  });

  it("from the pickup on it is claimOnly, in a final state notCancellable (409, field status)", async () => {
    for (const [status, reason] of [
      ["picked_up", "claimOnly"],
      ["in_transit", "claimOnly"],
      ["delivered", "notCancellable"],
      ["lost", "notCancellable"],
      ["returned", "notCancellable"],
    ] as const) {
      const { res } = await decideCancel(facts({ status }), "none");
      expect((res as { err: ApiError }).err.code).toBe("STATE_CONFLICT");
      expect((res as { err: ApiError }).err.fields).toEqual([{ name: "status", reason }]);
    }
  });

  it("R202 replay by state: a canceled order answers its STORED fee, whatever accepted_fee says, and writes nothing", async () => {
    const { res, decision } = await decideCancel(
      facts({
        status: "canceled",
        cancelFee: "applies",
        cancelFeeMillimes: 5000,
        canceledAt: "2026-11-20T09:30:00.000Z",
      }),
      "none",
    );
    expect(decision).toEqual({ kind: "replay", fee: "applies" });
    expect(res).toEqual({ ok: { status: "canceled", fee: "applies" } });
  });

  it("Q10: staff cancel free by default, may record the fee that applies on purpose, nothing else", async () => {
    const arrivedFacts = facts({ status: "assigned", pickupArrivedAt: "2026-11-20T09:00:00.000Z" });
    expect((await decideCancel(arrivedFacts, "none", staffActor)).decision).toEqual({
      kind: "cancel",
      expectedStatus: "assigned",
      fee: "none",
      feeMillimes: null,
    });
    expect((await decideCancel(arrivedFacts, "applies", staffActor)).decision).toEqual({
      kind: "cancel",
      expectedStatus: "assigned",
      fee: "applies",
      feeMillimes: 5000,
    });
    expect(
      ((await decideCancel(arrivedFacts, "backOfficeDecides", staffActor)).res as { err: ApiError })
        .err.fields,
    ).toEqual([{ name: "accepted_fee", reason: "feeRequired" }]);
    // a free order: the only fee a staff member can record is none
    expect(
      ((await decideCancel(facts(), "applies", staffActor)).res as { err: ApiError }).err.code,
    ).toBe("RULE_REFUSED");
  });
});

describe("GH-152 RV-05: a cancel with a fee carries the amount the client saw", () => {
  const arrivedFacts = (cancelFeeMillimes = 5000) =>
    facts({
      status: "assigned",
      pickupArrivedAt: "2026-11-20T09:00:00.000Z",
      settings: { cancelFeeMillimes, autoConfirmMaxMillimes: 100_000 },
    });
  const amountRefused = [{ name: "accepted_fee_millimes", reason: "feeRequired" }];
  const errOf = (res: unknown) => (res as { err: ApiError }).err;

  it("the amount shown equals the amount that applies under the lock: canceled, charged the server's amount", async () => {
    const { res, decision } = await decideCancel(arrivedFacts(5000), "applies", actor, 5000);
    expect(res).toHaveProperty("ok");
    expect(decision).toMatchObject({ kind: "cancel", fee: "applies", feeMillimes: 5000 });
  });

  it("the setting changed between the read and the cancel: 422 on accepted_fee_millimes, nothing decided", async () => {
    const { res, decision } = await decideCancel(arrivedFacts(7000), "applies", actor, 5000);
    expect(errOf(res).code).toBe("RULE_REFUSED");
    expect(errOf(res).fields).toEqual(amountRefused);
    expect(decision).toBeUndefined();
  });

  it("applies without an amount: 422 feeRequired on accepted_fee_millimes", async () => {
    const { res } = await decideCancel(arrivedFacts(), "applies", actor, null);
    expect(errOf(res).code).toBe("RULE_REFUSED");
    expect(errOf(res).fields).toEqual(amountRefused);
  });

  it("none with an amount: 422 feeRequired on accepted_fee_millimes, for a customer and for staff", async () => {
    for (const who of [actor, staffActor]) {
      const { res } = await decideCancel(facts(), "none", who, 0);
      expect(errOf(res).code).toBe("RULE_REFUSED");
      expect(errOf(res).fields).toEqual(amountRefused);
    }
    const { res } = await decideCancel(arrivedFacts(), "none", staffActor, 5000);
    expect(errOf(res).fields).toEqual(amountRefused);
  });

  it("Q10 staff recording the fee send its amount too; without it or with another one: 422", async () => {
    expect(
      (await decideCancel(arrivedFacts(), "applies", staffActor, 5000)).decision,
    ).toMatchObject({
      fee: "applies",
      feeMillimes: 5000,
    });
    for (const amount of [null, 4999]) {
      const { res } = await decideCancel(arrivedFacts(), "applies", staffActor, amount);
      expect(errOf(res).fields).toEqual(amountRefused);
    }
  });

  // Supervisor (#152): the setting is admin-editable and `cancel_fee_millimes >= 0`, so a fee of 0 can happen.
  // Mutations that these catch: a truthiness test on the amount (`if (feeMillimes && …)`), `?? null` → `|| null`.
  it("fee setting 0: applies with the amount 0 cancels, charged 0 (not null)", async () => {
    const { res, decision } = await decideCancel(arrivedFacts(0), "applies", actor, 0);
    expect(res).toHaveProperty("ok");
    expect(decision).toEqual({
      kind: "cancel",
      expectedStatus: "assigned",
      fee: "applies",
      feeMillimes: 0,
    });
  });

  it("fee setting 0: applies with no amount is 422 feeRequired, nothing decided", async () => {
    const { res, decision } = await decideCancel(arrivedFacts(0), "applies", actor, null);
    expect(errOf(res).code).toBe("RULE_REFUSED");
    expect(errOf(res).fields).toEqual(amountRefused);
    expect(decision).toBeUndefined();
  });

  it("a wrong fee is still refused on accepted_fee first, whatever the amount", async () => {
    const { res } = await decideCancel(facts({ status: "received" }), "applies", actor, 5000);
    expect(errOf(res).fields).toEqual([{ name: "accepted_fee", reason: "feeRequired" }]);
  });

  it("R202 replay by state ignores the amount: the stored fee, no new decision", async () => {
    const { res, decision } = await decideCancel(
      facts({
        status: "canceled",
        cancelFee: "applies",
        cancelFeeMillimes: 5000,
        canceledAt: "2026-11-20T09:30:00.000Z",
      }),
      "applies",
      actor,
      1,
    );
    expect(decision).toEqual({ kind: "replay", fee: "applies" });
    expect(res).toEqual({ ok: { status: "canceled", fee: "applies" } });
  });
});

describe("GH-22 R209: confirmOrder", () => {
  async function decideConfirm(f: LockedOrder) {
    const t = build();
    let decision: string | undefined;
    (t.port.confirm as ReturnType<typeof vi.fn>).mockImplementation(
      async (_a: Actor, _id: string, decide: (x: LockedOrder) => string) => {
        decision = decide(f);
        return { id: "o1", status: decision === "replay" ? "confirmed" : "confirmed" };
      },
    );
    const res = await t.service
      .confirm(staffActor, "o1")
      .then((r) => ({ ok: r }))
      .catch((e) => ({ err: e as ApiError }));
    return { res, decision };
  }
  it("a received order is confirmed; a confirmed one answers 200 with no new event; any other state is 409 notWaitingForConfirmation", async () => {
    expect((await decideConfirm(facts({ status: "received" }))).decision).toBe("confirm");
    expect((await decideConfirm(facts({ status: "confirmed" }))).decision).toBe("replay");
    for (const status of ["canceled", "assigned", "delivered", "pickup_failed"] as const) {
      const { res } = await decideConfirm(facts({ status }));
      expect((res as { err: ApiError }).err.code).toBe("STATE_CONFLICT");
      expect((res as { err: ApiError }).err.fields).toEqual([
        { name: "status", reason: "notWaitingForConfirmation" },
      ]);
    }
  });
});

describe("GH-22 R209 Q1: createOrder gives the insert a way to auto-confirm, decided by the domain rule", () => {
  async function autoDecision(f: LockedOrder, phoneVerified: boolean) {
    const t = build({ account: { status: "active", phone: "+21620000001", phoneVerified } });
    await t.service.create(
      actor,
      {
        ...body(),
        ...(phoneVerified ? {} : { phone_check_id: "11111111-1111-4111-8111-111111111111" }),
      },
      { scope: null },
    );
    return (t.inserted[0] as { autoConfirm: (x: LockedOrder, h: string[]) => boolean }).autoConfirm(
      f,
      [],
    );
  }
  it("confirms a verified customer under the cap with pinned addresses", async () => {
    expect(await autoDecision(facts(), true)).toBe(true);
  });
  it("R209: an account that was NOT verified before this order stays received, even with a valid proof for its own phone (the rule reads phone_verified_at as it was)", async () => {
    expect(await autoDecision(facts(), false)).toBe(false);
  });
  it("stays received over the cap, with an unconfirmed address, or with a null line other than vat and stamp", async () => {
    expect(await autoDecision(facts({ totalMillimes: 100_001 }), true)).toBe(false);
    expect(await autoDecision(facts({ addressUnconfirmed: true }), true)).toBe(false);
    expect(await autoDecision(facts({ lines: [{ kind: "base", millimes: null }] }), true)).toBe(
      false,
    );
    expect(
      await autoDecision(
        facts({
          lines: [
            { kind: "vat", millimes: null },
            { kind: "stamp", millimes: null },
          ],
        }),
        true,
      ),
    ).toBe(true);
  });
  it("an unverified account with a proof for ANOTHER sender phone: not confirmed either", async () => {
    const t = build({ account: { status: "active", phone: "+21620000001", phoneVerified: false } });
    await t.service.create(
      actor,
      {
        ...body(),
        sender: { ...body().sender, phone: "+21620000009" },
        phone_check_id: "11111111-1111-4111-8111-111111111111",
      },
      { scope: null },
    );
    expect(
      (t.inserted[0] as { autoConfirm: (x: LockedOrder, h: string[]) => boolean }).autoConfirm(
        facts(),
        [],
      ),
    ).toBe(false);
  });
});

describe("#181 CMD-03: a guest order (no session)", () => {
  const guest = (b: OrderCreate) => ({ ...b, phone_check_id: "check-1" }) as OrderCreate;
  const ctx = { scope: null, locale: "fr" as const };

  it("no proof: 422 phoneRequired, and the phone is never looked at", async () => {
    const { service, port } = build();
    expect(await reasonOf(service.createAsGuest(body(), ctx))).toEqual({
      code: "RULE_REFUSED",
      fields: [{ name: "phone_check_id", reason: "phoneRequired" }],
    });
    expect(port.phoneAccount).not.toHaveBeenCalled();
  });

  it("R101: a wrong proof is invalid before the phone is looked at (mutation: look first)", async () => {
    const { service, port, consume } = build({ proofOk: false, phoneKind: "full" });
    expect((await reasonOf(service.createAsGuest(guest(body()), ctx))).fields).toEqual([
      { name: "phone_check_id", reason: "invalid" },
    ]);
    expect(port.phoneAccount).not.toHaveBeenCalled();
    expect(consume).not.toHaveBeenCalled();
  });

  it("a body refusal comes before the proof is read (mutation: read the proof first)", async () => {
    const { service, peek } = build({ q: null });
    expect((await reasonOf(service.createAsGuest(guest(body()), ctx))).code).toBe("NOT_FOUND");
    expect(peek).not.toHaveBeenCalled();
  });

  it("a full account: 422 accountExists, the proof is NOT spent (RV-31; mutation: spend first)", async () => {
    const { service, consume, port } = build({ phoneKind: "full" });
    expect((await reasonOf(service.createAsGuest(guest(body()), ctx))).fields).toEqual([
      { name: "sender.phone", reason: "accountExists" },
    ]);
    expect(consume).not.toHaveBeenCalled();
    expect(port.insertGuest).not.toHaveBeenCalled();
    expect(port.insert).not.toHaveBeenCalled();
  });

  it.each([["none"], ["light"]] as const)(
    "%s: the proof is spent once, the light account made, the order inserted as it with no second proof",
    async (phoneKind) => {
      const { service, consume, port, inserted } = build({
        phoneKind,
        account: { status: "active", phone: "+21620000001", phoneVerified: true },
      });
      const r = await service.createAsGuest(guest(body()), ctx);
      expect(r.accountId).toBe("light-1");
      expect(consume).toHaveBeenCalledTimes(1);
      expect(port.insertGuest).toHaveBeenCalledTimes(1);
      expect((port.insertGuest as ReturnType<typeof vi.fn>).mock.calls[0]![0].guest).toEqual({
        phone: "+21620000001",
        name: "S",
        locale: "fr",
      });
      expect(port.insert).not.toHaveBeenCalled();
      expect((inserted[0] as { actor: { userId: string; role: string } }).actor).toEqual({
        userId: "light-1",
        accountId: "light-1",
        role: "individual",
      });
    },
  );

  it("a proof that was spent meanwhile (peek ok, consume refused): invalid, no account", async () => {
    const { service, port, consume } = build();
    consume.mockResolvedValueOnce(false);
    expect((await reasonOf(service.createAsGuest(guest(body()), ctx))).fields).toEqual([
      { name: "phone_check_id", reason: "invalid" },
    ]);
    expect(port.insertGuest).not.toHaveBeenCalled();
  });

  it("B1 R202: an order already made with this guest scope is answered again first: no proof read, no new order, no session", async () => {
    const { service, port, peek, consume } = build({ guestOwner: "light-9" });
    (port.findByScope as ReturnType<typeof vi.fn>).mockResolvedValue({
      order: { id: "o-first" },
      bodyHash: bodyHashFor(guest(body())),
    });
    const r = await service.createAsGuest(guest(body()), {
      scope: "guest:abc|POST /v1/orders|k",
      locale: "fr",
    });
    expect(r).toEqual({ order: { id: "o-first" }, accountId: "light-9", replay: true });
    expect((port.findByScope as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toEqual({
      userId: "light-9",
      accountId: "light-9",
      role: "individual",
    });
    expect(peek).not.toHaveBeenCalled();
    expect(consume).not.toHaveBeenCalled();
    expect(port.insertGuest).not.toHaveBeenCalled();
  });

  it("B1 R202: the same guest scope with another body is KEY_REUSED, nothing spent", async () => {
    const { service, port, consume } = build({ guestOwner: "light-9" });
    (port.findByScope as ReturnType<typeof vi.fn>).mockResolvedValue({
      order: { id: "o-first" },
      bodyHash: "another-print",
    });
    expect(
      (
        await reasonOf(
          service.createAsGuest(guest(body()), {
            scope: "guest:abc|POST /v1/orders|k",
            locale: "fr",
          }),
        )
      ).code,
    ).toBe("KEY_REUSED");
    expect(consume).not.toHaveBeenCalled();
  });

  it("B1 R202: signed in, a create looks up the guest scope of its proof after its own: the order made as a guest is answered again, nothing checked or spent", async () => {
    const { service, port, consume } = build({
      account: { status: "active", phone: "+21620000001", phoneVerified: true },
    });
    const b = guest(body());
    (port.findByScope as ReturnType<typeof vi.fn>).mockImplementation(
      async (_a: Actor, scope: string) =>
        scope === "guest:abc|POST /v1/orders|k"
          ? { order: { id: "o-guest" }, bodyHash: bodyHashFor(b) }
          : null,
    );
    const r = await service.create(actor, b, {
      scope: "acc|POST /v1/orders|k",
      guestScope: "guest:abc|POST /v1/orders|k",
    });
    expect(r).toEqual({ id: "o-guest" });
    expect(port.readQuote).not.toHaveBeenCalled();
    expect(consume).not.toHaveBeenCalled();
    expect(port.insert).not.toHaveBeenCalled();
  });

  it("R202 CMD-10: a guest whose first call made the order meanwhile gets it back, never promoInvalid, no proof spent", async () => {
    const t = build({
      guestOwner: null,
      q: quote({
        promo: { id: "p1", code: "HIVER", terms: { kind: "amount", amountMillimes: 100 } },
      }),
    });
    (t.port.promoStillOpen as ReturnType<typeof vi.fn>).mockResolvedValue(false);
    (t.port.guestOrderOwner as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce("light-7");
    (t.port.findByScope as ReturnType<typeof vi.fn>).mockResolvedValue({
      order: { id: "o-first" },
      bodyHash: bodyHashFor(guest(body())),
    });
    expect(
      await t.service.createAsGuest(guest(body()), { scope: "guest:abc|k", locale: "fr" }),
    ).toEqual({ order: { id: "o-first" }, accountId: "light-7", replay: true });
    expect(t.consume).not.toHaveBeenCalled();
  });

  it("R202: a ScopeTaken from the guest insert (the other call of the key won) answers that call's order; none found: 409 busy (#193)", async () => {
    const won = build({ guestOwner: null });
    (won.port.insertGuest as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new ScopeTaken());
    (won.port.guestOrderOwner as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce("light-7");
    (won.port.findByScope as ReturnType<typeof vi.fn>).mockResolvedValue({
      order: { id: "o-other" },
      bodyHash: bodyHashFor(guest(body())),
    });
    const scope = { scope: "guest:abc|POST /v1/orders|k", locale: "fr" as const };
    expect(await won.service.createAsGuest(guest(body()), scope)).toEqual({
      order: { id: "o-other" },
      accountId: "light-7",
      replay: true,
    });
    const lost = build();
    (lost.port.insertGuest as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new ScopeTaken());
    // #193: the "busy" answer (ask again with the same key).
    expect(await reasonOf(lost.service.createAsGuest(guest(body()), scope))).toEqual({
      code: "STATE_CONFLICT",
      fields: [{ name: "request", reason: "busy" }],
    });
  });
});

describe("#181 review: the guest's write after the spend", () => {
  const ctx = { scope: null, locale: "fr" as const };
  const guest = (b: OrderCreate) => ({ ...b, phone_check_id: "check-1" }) as OrderCreate;
  const confirmable = {
    status: "received",
    addressUnconfirmed: false,
    totalMillimes: 1000,
    settings: { autoConfirmMaxMillimes: 1_000_000 },
    lines: [],
  };

  it("RV-22: the body is checked once, before the spend; nothing reads the quote or the clock again after it", async () => {
    const { service, port } = build();
    await service.createAsGuest(guest(body()), ctx);
    expect(port.readQuote).toHaveBeenCalledTimes(1);
    expect(port.readAccount).not.toHaveBeenCalled();
  });

  it.each([
    ["none", false],
    ["light", true],
  ] as const)(
    "R209: phone %s, verified before this order = %s (a new light account never confirms its own order)",
    async (phoneKind, verified) => {
      const { service, inserted } = build({ phoneKind });
      await service.createAsGuest(guest(body()), ctx);
      const plan = inserted[0] as {
        autoConfirm: (f: unknown, h: string[]) => boolean;
        markPhoneVerified: boolean;
      };
      expect(plan.autoConfirm(confirmable, [])).toBe(verified);
      expect(plan.markPhoneVerified).toBe(false);
    },
  );
});

describe("#181 review B1 (R605, GH-187, RV-22): the guest path runs main's refusals before the proof is spent", () => {
  const ctx = { scope: null, locale: "fr" as const };
  const guest = (over: Partial<OrderCreate> = {}) =>
    ({ ...body(over), phone_check_id: "check-1" }) as OrderCreate;

  // Mutation: drop `this.codOf(...)` from createAsGuest and the COD body reaches `consume`, then the trigger of 0023 (a 500 with the proof spent).
  it("a COD amount from a guest is 422 codMerchantOnly on parcel.cod_millimes; the proof is neither read nor spent, nothing is written", async () => {
    const t = build({ phoneKind: "none" });
    const withCod = guest({ parcel: { ...body().parcel, cod_millimes: [50_000] } });
    expect(await reasonOf(t.service.createAsGuest(withCod, ctx))).toEqual({
      code: "RULE_REFUSED",
      fields: [{ name: "parcel.cod_millimes", reason: "codMerchantOnly" }],
    });
    expect(t.peek).not.toHaveBeenCalled();
    expect(t.consume).not.toHaveBeenCalled();
    expect(t.port.phoneAccount).not.toHaveBeenCalled();
    expect(t.port.insertGuest).not.toHaveBeenCalled();
  });

  it("a wrong COD length is 400 VALIDATION_FAILED before the proof, as for a signed-in call", async () => {
    const t = build();
    const bad = guest({ parcel: { ...body().parcel, cod_millimes: [0, 0] } });
    expect(await reasonOf(t.service.createAsGuest(bad, ctx))).toEqual({
      code: "VALIDATION_FAILED",
      fields: [{ name: "parcel.cod_millimes", reason: "length" }],
    });
    expect(t.consume).not.toHaveBeenCalled();
  });

  it("a COD list of zeros is no COD: the guest order goes through", async () => {
    const t = build();
    await t.service.createAsGuest(guest({ parcel: { ...body().parcel, cod_millimes: [0] } }), ctx);
    expect(t.port.insertGuest).toHaveBeenCalledTimes(1);
  });

  // Mutation: delete the `phone.kind === "light" && cashOrderBlocked(...)` check and this test is red (the proof would be spent, then the
  // check under the lock would refuse it: the guest has lost a code for nothing).
  it.each([
    ["cashPickup", {}],
    ["cashDelivery", { payment_mode: "cashDelivery", freight_payer_accepted: true }],
  ] as const)(
    "R605: a light account that owes a return fee orders in %s: 422 returnFeeDue on payment_mode, the proof is read but NOT spent",
    async (_name, over) => {
      const t = build({ phoneKind: "light", returnBalance: 5000 });
      expect(await reasonOf(t.service.createAsGuest(guest(over), ctx))).toEqual({
        code: "RULE_REFUSED",
        fields: [{ name: "payment_mode", reason: "returnFeeDue" }],
      });
      expect(t.peek).toHaveBeenCalledTimes(1);
      expect(t.consume).not.toHaveBeenCalled();
      expect(t.port.insertGuest).not.toHaveBeenCalled();
    },
  );

  it("R605: the balance is read AFTER the right code: a wrong proof is `invalid` and never says a fee is due (R101)", async () => {
    const t = build({ phoneKind: "light", returnBalance: 5000, proofOk: false });
    expect((await reasonOf(t.service.createAsGuest(guest(), ctx))).fields).toEqual([
      { name: "phone_check_id", reason: "invalid" },
    ]);
    expect(t.port.phoneAccount).not.toHaveBeenCalled();
  });

  it("R605: a full account is accountExists before any balance (nothing is said about fees of a full account)", async () => {
    const t = build({ phoneKind: "full", returnBalance: 5000 });
    expect((await reasonOf(t.service.createAsGuest(guest(), ctx))).fields).toEqual([
      { name: "sender.phone", reason: "accountExists" },
    ]);
  });

  it("R605: a light account with no fee, and a new phone, are not refused; the plan keeps the check under the lock (returnFeeApplies) and the COD columns", async () => {
    for (const phoneKind of ["light", "none"] as const) {
      const t = build({ phoneKind, returnBalance: 0 });
      await t.service.createAsGuest(guest(), ctx);
      const plan = (t.port.insertGuest as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      expect(plan.returnFeeApplies, phoneKind).toBe(true);
      expect(plan.codMillimes).toEqual([0]);
      expect(plan.proofLevels).toHaveLength(1);
      expect(t.consume).toHaveBeenCalledTimes(1);
    }
  });
});

describe("GH-182 R605: a return balance refuses a cash order before the proof is spent (B1, first read)", () => {
  const PROOF = "11111111-1111-4111-8111-111111111111";
  const withProof = (over: Partial<OrderCreate> = {}) => ({ ...body(over), phone_check_id: PROOF });

  it("cashPickup and cashDelivery with a balance: 422 returnFeeDue on payment_mode, the proof NOT spent, nothing inserted", async () => {
    for (const over of [
      {},
      { payment_mode: "cashDelivery", freight_payer_accepted: true },
    ] as const) {
      const t = build({ returnBalance: 5000 });
      expect(await reasonOf(t.service.create(actor, withProof(over), { scope: null }))).toEqual({
        code: "RULE_REFUSED",
        fields: [{ name: "payment_mode", reason: "returnFeeDue" }],
      });
      expect(t.consume).not.toHaveBeenCalled();
      expect(t.inserted).toEqual([]);
    }
  });

  it("S1: an unverified customer with a balance and NO proof gets returnFeeDue, not phoneRequired (no SMS for nothing)", async () => {
    const t = build({
      returnBalance: 5000,
      account: { status: "active", phone: "+21620000001", phoneVerified: false },
    });
    expect(await reasonOf(t.service.create(actor, body(), { scope: null }))).toEqual({
      code: "RULE_REFUSED",
      fields: [{ name: "payment_mode", reason: "returnFeeDue" }],
    });
    expect(t.consume).not.toHaveBeenCalled();
    expect(t.inserted).toEqual([]);
  });

  it("a balance of 0: the order goes through, and the insert is told to read the balance again (returnFeeApplies)", async () => {
    const t = build({ returnBalance: 0 });
    await t.service.create(actor, withProof(), { scope: null });
    expect(t.inserted).toHaveLength(1);
    expect(t.inserted[0]).toMatchObject({ returnFeeApplies: true });
  });

  it("R104 T36: a payment on account without an approved contract is refused (contractRequired), not for the balance", async () => {
    const t = build({ returnBalance: 5000 });
    expect(
      (
        await reasonOf(
          t.service.create(actor, withProof({ payment_mode: "account" }), { scope: null }),
        )
      ).fields,
    ).toEqual([{ name: "payment_mode", reason: "contractRequired" }]);
  });

  it("R104 T36: a merchant of a company with an approved contract orders on account; the contract is asked for the actor's company, before the proof", async () => {
    const m: Actor = { accountId: "co", userId: "acc", role: "merchant" };
    const merchantRow = {
      status: "active",
      phone: "+21620000001",
      phoneVerified: true,
      role: "merchant",
    };
    const t = build({ account: merchantRow, contract: true });
    await t.service.create(m, withProof({ payment_mode: "account" }), { scope: null });
    expect(t.port.accountCreditRefusal).toHaveBeenCalledWith(
      m,
      "co",
      expect.any(Number),
      expect.any(Date),
    );
    expect(t.inserted).toHaveLength(1);
    const none = build({ account: merchantRow, contract: false });
    const e = await reasonOf(
      none.service.create(m, withProof({ payment_mode: "account" }), { scope: null }),
    );
    expect(e.fields).toEqual([{ name: "payment_mode", reason: "contractRequired" }]);
    expect(none.consume).not.toHaveBeenCalled();
    expect(none.inserted).toEqual([]);
  });

  it("T41 R211: a late invoice or a passed limit is refused with its reason before the proof is spent", async () => {
    const m: Actor = { accountId: "co", userId: "acc", role: "merchant" };
    const merchantRow = {
      status: "active",
      phone: "+21620000001",
      phoneVerified: true,
      role: "merchant",
    };
    for (const reason of ["invoiceOverdue", "creditLimitExceeded"] as const) {
      const t = build({ account: merchantRow, contract: true });
      vi.mocked(t.port.accountCreditRefusal).mockResolvedValue(reason);
      const e = await reasonOf(
        t.service.create(m, withProof({ payment_mode: "account" }), { scope: null }),
      );
      expect(e.fields).toEqual([{ name: "payment_mode", reason }]);
      expect(t.consume).not.toHaveBeenCalled();
      expect(t.inserted).toEqual([]);
    }
  });

  it("R104: a private customer never pays on account, even if the contract question would say yes; the question is not asked", async () => {
    const t = build({ contract: true });
    const e = await reasonOf(
      t.service.create(actor, withProof({ payment_mode: "account" }), { scope: null }),
    );
    expect(e.fields).toEqual([{ name: "payment_mode", reason: "contractRequired" }]);
    expect(t.port.accountCreditRefusal).not.toHaveBeenCalled();
  });

  it("a merchant member is never refused for a return balance, and the insert does not read it (R605 names the private customer)", async () => {
    const merchant: Actor = { accountId: "co", userId: "acc", role: "merchant" };
    const t = build({ returnBalance: 5000 });
    await t.service.create(merchant, withProof(), { scope: null });
    expect(t.port.returnBalance).not.toHaveBeenCalled();
    expect(t.inserted[0]).toMatchObject({ returnFeeApplies: false });
  });

  it("R202: a replay of a key that already made the order answers it, whatever the balance now", async () => {
    const t = build({ returnBalance: 5000 });
    (t.port.findByScope as ReturnType<typeof vi.fn>).mockResolvedValue({
      order: { id: "o-first" },
      bodyHash: bodyHashOf(keys, withProof()),
    });
    expect(await t.service.create(actor, withProof(), { scope: "s" })).toEqual({ id: "o-first" });
    expect(t.port.returnBalance).not.toHaveBeenCalled();
  });
});

describe("GH-187 PRO-04: COD on merchant orders, checked before any write and before the phone proof (RV-22)", () => {
  const merchant: Actor = { accountId: "company-1", userId: "user-1", role: "merchant" };
  const merchantRow = {
    status: "active",
    phone: "+21620000001",
    phoneVerified: false,
    role: "merchant",
  };
  const two = (q: Partial<ReadQuote> = {}) =>
    quote({ parcels: [{ weight_g: 1000 }, { weight_g: 2000 }], ...q });
  const codBody = (cod: number[] | undefined, over: Partial<OrderCreate> = {}): OrderCreate => {
    const b = body(over);
    return {
      ...b,
      phone_check_id: "11111111-1111-4111-8111-111111111111",
      parcel: {
        ...b.parcel,
        parcels: [{ weight_g: 1000 }, { weight_g: 2000 }],
        ...(cod === undefined ? {} : { cod_millimes: cod }),
      },
    };
  };
  const refusedUnspent = async (
    t: ReturnType<typeof build>,
    who: Actor,
    b: OrderCreate,
  ): Promise<{ code: string; fields: unknown }> => {
    const r = await reasonOf(t.service.create(who, b, { scope: null }));
    expect(t.consume).not.toHaveBeenCalled();
    expect(t.inserted).toEqual([]);
    return r;
  };

  it("a merchant order with COD on 1 of 2 parcels: the amounts and a proof level per parcel go to the insert (COD: the strongest)", async () => {
    const t = build({ q: two(), account: merchantRow });
    await t.service.create(merchant, codBody([0, 400_000]), { scope: null });
    expect(t.inserted).toHaveLength(1);
    expect(t.inserted[0]).toMatchObject({
      codMillimes: [0, 400_000],
      proofLevels: ["codeOrPhotoWithPosition", "codeOrAgentPhoneWithSignatureAndPhoto"],
    });
  });

  it("omitted COD: every parcel 0, the usual proof level", async () => {
    const t = build({ q: two(), account: merchantRow });
    await t.service.create(merchant, codBody(undefined), { scope: null });
    expect(t.inserted[0]).toMatchObject({
      codMillimes: [0, 0],
      proofLevels: ["codeOrPhotoWithPosition", "codeOrPhotoWithPosition"],
    });
  });

  it("an individual with an amount above 0 is 422 codMerchantOnly, nothing written, the proof not spent; zeros pass", async () => {
    const t = build({ q: two() });
    expect(await refusedUnspent(t, actor, codBody([0, 1]))).toEqual({
      code: "RULE_REFUSED",
      fields: [{ name: "parcel.cod_millimes", reason: "codMerchantOnly" }],
    });
    const zeros = build({ q: two() });
    await zeros.service.create(actor, codBody([0, 0]), { scope: null });
    expect(zeros.inserted).toHaveLength(1);
  });

  it("RV-19: a merchant session whose stored account is not a merchant is refused codMerchantOnly", async () => {
    const t = build({ q: two(), account: { ...merchantRow, role: "individual" } });
    expect((await refusedUnspent(t, merchant, codBody([0, 1]))).fields).toEqual([
      { name: "parcel.cod_millimes", reason: "codMerchantOnly" },
    ]);
  });

  it("a length other than the number of parcels is 400 on parcel.cod_millimes, before the quote is read", async () => {
    for (const cod of [[400_000], [0, 0, 1]]) {
      const t = build({ q: two(), account: merchantRow });
      expect(await refusedUnspent(t, merchant, codBody(cod)), String(cod)).toEqual({
        code: "VALIDATION_FAILED",
        fields: [{ name: "parcel.cod_millimes", reason: "length" }],
      });
      expect(t.port.readQuote).not.toHaveBeenCalled();
    }
  });

  it("Helmi 11 Dec: the ceiling counts the cash price of a cash order: COD 1 000 DT with a cash price is refused, the exact ceiling passes", async () => {
    for (const payment_mode of ["cashPickup", "cashDelivery"] as const) {
      const over = { payment_mode, freight_payer_accepted: true } as Partial<OrderCreate>;
      const t = build({ q: two(), account: merchantRow });
      expect(
        await refusedUnspent(t, merchant, codBody([1_000_000, 0], over)),
        payment_mode,
      ).toEqual({
        code: "RULE_REFUSED",
        fields: [{ name: "parcel.cod_millimes", reason: "codAboveCeiling" }],
      });
      // COD + the price (6 000) exactly at 1 000 DT passes; one millime more is refused
      const exact = build({ q: two(), account: merchantRow });
      await exact.service.create(merchant, codBody([0, 1_000_000 - 6000], over), { scope: null });
      expect(exact.inserted, payment_mode).toHaveLength(1);
      const above = build({ q: two(), account: merchantRow });
      expect(
        (await refusedUnspent(above, merchant, codBody([1, 1_000_000 - 6000], over))).fields,
      ).toEqual([{ name: "parcel.cod_millimes", reason: "codAboveCeiling" }]);
    }
  });

  it("B1: the ceiling is the admin setting read with the other settings, not the constant: 500 DT and 1 500 DT", async () => {
    const at = (ceiling: number) => ({
      q: two(),
      account: merchantRow,
      settings: { ...settings, cashCeilingB2bMillimes: ceiling },
    });
    // 500 DT: COD 494 DT + the cash price (6 DT) passes, one millime more is refused (the default would pass both)
    const low = build(at(500_000));
    await low.service.create(merchant, codBody([0, 494_000]), { scope: null });
    expect(low.inserted).toHaveLength(1);
    expect(low.port.settings).toHaveBeenCalledTimes(1);
    expect(
      (await refusedUnspent(build(at(500_000)), merchant, codBody([1, 494_000]))).fields,
    ).toEqual([{ name: "parcel.cod_millimes", reason: "codAboveCeiling" }]);
    // 1 500 DT: COD 1 200 DT, refused at the default, passes
    const high = build(at(1_500_000));
    await high.service.create(merchant, codBody([1_200_000, 0]), { scope: null });
    expect(high.inserted).toHaveLength(1);
  });

  it("a non-cash (account) order is not refused by the ceiling at COD 1 000 DT: without an approved contract it stops at contractRequired (R104)", async () => {
    const t = build({ q: two(), account: merchantRow });
    expect(
      (await refusedUnspent(t, merchant, codBody([1_000_000, 0], { payment_mode: "account" })))
        .fields,
    ).toEqual([{ name: "payment_mode", reason: "contractRequired" }]);
  });

  it("R202: the COD amounts are in the body print, so a replay of the key with other amounts is KEY_REUSED", async () => {
    expect(bodyHashOf(keys, codBody([0, 400_000]))).not.toBe(
      bodyHashOf(keys, codBody([0, 400_001])),
    );
    const t = build({ q: two(), account: merchantRow });
    (t.port.findByScope as ReturnType<typeof vi.fn>).mockResolvedValue({
      order: { id: "o0" } as OrderOut,
      bodyHash: bodyHashOf(keys, codBody([0, 400_000])),
    });
    expect(
      (await reasonOf(t.service.create(merchant, codBody([0, 300_000]), { scope: "s" }))).code,
    ).toBe("KEY_REUSED");
    expect(t.inserted).toEqual([]);
  });
});

describe("BO-03 DR04 GH-221: listOrders staff filters", () => {
  const staff: Actor = { accountId: "st", userId: "st", role: "agent" };
  const empty = { items: [], next_cursor: null };
  const withPage = () => {
    const t = build();
    vi.mocked(t.port.list).mockResolvedValue(empty);
    return t;
  };

  it.each([
    ["q", { q: "Sami" }],
    ["service", { service: ["express"] }],
    ["zone", { zone: "11111111-1111-4111-8111-111111111111" }],
    ["driver_id", { driver_id: "11111111-1111-4111-8111-111111111111" }],
    ["customer_record_id", { customer_record_id: "11111111-1111-4111-8111-111111111111" }],
    ["unassigned", { unassigned: true }],
    ["unassigned", { unassigned: false }],
    ["late", { late: true }],
  ] as [string, Partial<ListInput>][])(
    "a customer who sends %s gets 400 VALIDATION_FAILED staffOnly on that field, and nothing is read",
    async (name, extra) => {
      for (const role of ["individual", "merchant"] as const) {
        const t = withPage();
        const res = await reasonOf(t.service.list({ ...actor, role }, { limit: 10, ...extra }));
        expect(res).toEqual({ code: "VALIDATION_FAILED", fields: [{ name, reason: "staffOnly" }] });
        expect(t.port.list).not.toHaveBeenCalled();
      }
    },
  );

  it("a customer who sends several staff parameters gets every one named", async () => {
    const t = withPage();
    const res = await reasonOf(
      t.service.list(actor, { limit: 10, q: "abc", late: true, zone: "z" }),
    );
    expect(res.fields).toEqual([
      { name: "q", reason: "staffOnly" },
      { name: "zone", reason: "staffOnly" },
      { name: "late", reason: "staffOnly" },
    ]);
  });

  it("a customer's list without a staff filter is unchanged (no `staff` part reaches the port)", async () => {
    const t = withPage();
    await t.service.list(actor, { limit: 10, status: ["received"] });
    expect(vi.mocked(t.port.list).mock.calls[0]![1]).not.toHaveProperty("staff");
  });

  it("staff reach the port with the resolved filters: q parsed, `at` from the clock", async () => {
    const t = withPage();
    await t.service.list(staff, {
      limit: 10,
      q: "FG-AB",
      service: ["express"],
      zone: "z1",
      driver_id: "d1",
      customer_record_id: "c1",
      unassigned: true,
      late: true,
    });
    const q = vi.mocked(t.port.list).mock.calls[0]![1];
    expect(q.staff).toMatchObject({
      search: { phone: null, trackingPrefix: "FG-AB", namePattern: "%FG-AB%" },
      service: ["express"],
      zone: "z1",
      driverId: "d1",
      customerRecordId: "c1",
      unassigned: true,
      late: true,
    });
    expect(q.staff?.at).toBeInstanceOf(Date);
  });

  it.each(["abc\u0000def", "+21620811111\u0000", "\u0000", "a\u0000"])(
    "BO-03 RV-22 GH-221: a `q` with a NUL character (%j) is 400 VALIDATION_FAILED on q, and nothing is read",
    async (text) => {
      const t = withPage();
      const res = await reasonOf(t.service.list(staff, { limit: 10, q: text }));
      expect(res).toEqual({
        code: "VALIDATION_FAILED",
        fields: [{ name: "q", reason: "invalid" }],
      });
      expect(t.port.list).not.toHaveBeenCalled();
    },
  );

  it("BO-03: a `q` of 1 or 2 characters that is no tracking prefix answers an empty page and does not ask the database", async () => {
    const t = withPage();
    const page = await t.service.list(staff, { limit: 10, q: "sa" });
    expect(page).toEqual(empty);
    expect(t.port.list).not.toHaveBeenCalled();
  });

  it("`false` for unassigned and late is no filter", async () => {
    const t = withPage();
    await t.service.list(staff, { limit: 10, unassigned: false, late: false });
    expect(vi.mocked(t.port.list).mock.calls[0]![1].staff).toMatchObject({
      unassigned: false,
      late: false,
    });
  });
});

describe("R805 BOR8: a suspended customer cannot order, and the proof is kept", () => {
  const refused = {
    code: "RULE_REFUSED",
    fields: [{ name: "account", reason: "accountSuspended" }],
  };

  it.each([
    ["individual", { account: "acc", company: null }],
    ["merchant", { account: null, company: "acc" }],
  ] as const)("R805: a signed-in %s: 422 on `account`, nothing written", async (role, owner) => {
    const t = build({ suspended: true });
    const who = { ...actor, role };
    expect(await reasonOf(t.service.create(who, body(), { scope: null }))).toEqual(refused);
    expect(t.port.suspended).toHaveBeenCalledWith(who, owner);
    expect(t.consume).not.toHaveBeenCalled();
    expect(t.port.insert).not.toHaveBeenCalled();
  });

  it("R805: a guest: refused after the right code, the proof read but NOT spent", async () => {
    const t = build({ phoneKind: "light", suspended: true });
    const sent = { ...body(), phone_check_id: "check-1" } as OrderCreate;
    const ctx = { scope: null, locale: "fr" as const };
    expect(await reasonOf(t.service.createAsGuest(sent, ctx))).toEqual(refused);
    expect(t.peek).toHaveBeenCalledTimes(1);
    expect(t.consume).not.toHaveBeenCalled();
    expect(t.port.insertGuest).not.toHaveBeenCalled();
  });
});

describe("#733: the orders of one customer in a day", () => {
  const verified = {
    account: { status: "active", phone: "+21620000001", phoneVerified: true },
  } as const;
  const company: Actor = { userId: "member-1", accountId: "company-1", role: "merchant" };
  const fill = async (t: ReturnType<typeof build>, who: Actor, n: number) => {
    for (let i = 0; i < n; i++) await t.service.create(who, body(), { scope: null });
  };

  it("a private customer's 31st order is 429 with the time left, before the phone proof", async () => {
    const t = build(verified);
    await fill(t, actor, ORDER_LIMITS.individual.limit);
    const e = await t.service.create(actor, body(), { scope: null }).catch((x) => x as ApiError);
    expect(e).toMatchObject({ code: "TOO_MANY_ATTEMPTS", retryAfterSeconds: 1 });
    expect(t.inserted).toHaveLength(ORDER_LIMITS.individual.limit);
    expect(t.limiter.hit).toHaveBeenLastCalledWith(
      expect.any(String),
      ORDER_LIMITS.individual.limit,
      ORDER_LIMITS.individual.windowMs,
    );
    // the proof of a refused order is kept
    const other = { ...body().sender, phone: "+21620000009" };
    await expect(
      t.service.create(
        actor,
        { ...body(), sender: other, phone_check_id: "11111111-1111-4111-8111-111111111111" },
        { scope: null },
      ),
    ).rejects.toBeInstanceOf(ApiError);
    expect(t.consume).not.toHaveBeenCalled();
  });

  it("a company has its own limit, shared by its members", async () => {
    const t = build(verified);
    await t.service.create(company, body(), { scope: null });
    await t.service.create({ ...company, userId: "member-2" }, body(), { scope: null });
    expect(t.limiter.hit.mock.calls[0]).toEqual([
      t.limiter.hit.mock.calls[1]![0],
      ORDER_LIMITS.company.limit,
      ORDER_LIMITS.company.windowMs,
    ]);
  });

  it("a refused order, a failed write and a replay are not counted", async () => {
    const t = build(verified);
    await expect(
      t.service.create(actor, body({ accepted_total_millimes: 1 }), { scope: null }),
    ).rejects.toBeInstanceOf(ApiError);
    expect(t.limiter.hit).not.toHaveBeenCalled();
    vi.mocked(t.port.insert).mockRejectedValueOnce(new Error("database down"));
    await expect(t.service.create(actor, body(), { scope: "s" })).rejects.toThrow("database down");
    expect(t.limiter.undo).toHaveBeenCalledTimes(1);
    vi.mocked(t.port.findByScope).mockResolvedValue({
      order: { id: "o1" } as OrderOut,
      bodyHash: bodyHashFor(body()),
    });
    await t.service.create(actor, body(), { scope: "s" });
    expect(t.limiter.hit).toHaveBeenCalledTimes(1);
  });

  it("the other call of the same key made the order: the count is given back", async () => {
    const t = build(verified);
    vi.mocked(t.port.insert).mockRejectedValueOnce(new ScopeTaken());
    vi.mocked(t.port.findByScope)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ order: { id: "o1" } as OrderOut, bodyHash: bodyHashFor(body()) });
    await t.service.create(actor, body(), { scope: "s" });
    expect(t.limiter.undo).toHaveBeenCalledTimes(1);
  });

  it("a spent proof gives the count back", async () => {
    const t = build({ proofOk: false });
    await expect(
      t.service.create(
        actor,
        { ...body(), phone_check_id: "11111111-1111-4111-8111-111111111111" },
        { scope: null },
      ),
    ).rejects.toBeInstanceOf(ApiError);
    expect(t.limiter.undo).toHaveBeenCalledTimes(1);
  });

  it("the worker's recurring orders are not counted; a customer's yes to a day is", async () => {
    const t = build(verified);
    await t.service.create(actor, body(), {
      scope: null,
      recurring: { id: "r", day: "2027-01-05", agree: false },
    });
    expect(t.limiter.hit).not.toHaveBeenCalled();
    await t.service.create(actor, body(), {
      scope: null,
      recurring: { id: "r", day: "2027-01-05", agree: true },
    });
    expect(t.limiter.hit).toHaveBeenCalledTimes(1);
  });
});

describe("SEC3 R104 CMD-06: an account that is not known yet", () => {
  const verified = {
    account: { status: "active", phone: "+21620000001", phoneVerified: true, role: "merchant" },
  } as const;
  const company: Actor = { userId: "member-1", accountId: "company-1", role: "merchant" };
  const facts = (over: Partial<NewAccountFacts> = {}): NewAccountFacts => ({
    approved: false,
    delivered: false,
    recent: 0,
    waiting: 0,
    toRecipient: 0,
    ...over,
  });
  const PROOF = "11111111-1111-4111-8111-111111111111";
  const withCod = { parcel: { ...body().parcel, cod_millimes: [5000] } };

  it("SEC3 R104: a company with no approved contract places an order, but none with COD", async () => {
    const t = build({ ...verified, facts: facts() });
    await t.service.create(company, body(), { scope: null });
    expect(t.inserted).toHaveLength(1);
    expect(await reasonOf(t.service.create(company, body(withCod), { scope: null }))).toEqual({
      code: "RULE_REFUSED",
      fields: [{ name: "parcel.cod_millimes", reason: "contractRequired" }],
    });
    // the same question of a dry run, and of a test order
    for (const o of [{}, { placesNone: true }])
      expect((await reasonOf(t.service.check(company, body(withCod), o))).fields).toEqual([
        { name: "parcel.cod_millimes", reason: "contractRequired" },
      ]);
    // zeros are no COD
    await t.service.create(company, body({ parcel: { ...body().parcel, cod_millimes: [0] } }), {
      scope: null,
    });
    expect(t.inserted).toHaveLength(2);
  });

  it("SEC3 CMD-06: a cap refuses before the phone proof is spent and is not counted in the day", async () => {
    const t = build({ facts: facts({ waiting: PROVISIONAL.newAccounts.waitingOrders }) });
    expect(
      await reasonOf(
        t.service.create(actor, { ...body(), phone_check_id: PROOF }, { scope: null }),
      ),
    ).toEqual({
      code: "RULE_REFUSED",
      fields: [{ name: "account", reason: "tooManyUnconfirmed" }],
    });
    expect(t.consume).not.toHaveBeenCalled();
    expect(t.limiter.hit).not.toHaveBeenCalled();
    expect(t.inserted).toEqual([]);
  });

  it("SEC3 R101: a guest is asked for the code first, and a refusal keeps the proof", async () => {
    const full = facts({ toRecipient: PROVISIONAL.newAccounts.recipientOrders });
    const ctx = { scope: null, locale: "fr" as const };
    const sent = { ...body(), phone_check_id: PROOF };
    const wrong = build({ facts: full, proofOk: false });
    expect((await reasonOf(wrong.service.createAsGuest(sent, ctx))).fields).toEqual([
      { name: "phone_check_id", reason: "invalid" },
    ]);
    expect(wrong.port.newAccountFacts).not.toHaveBeenCalled();
    const t = build({ facts: full });
    expect((await reasonOf(t.service.createAsGuest(sent, ctx))).fields).toEqual([
      { name: "recipient.phone", reason: "tooManyToRecipient" },
    ]);
    expect(t.consume).not.toHaveBeenCalled();
    expect(t.port.insertGuest).not.toHaveBeenCalled();
  });

  it("SEC3 PRO-02 PRO-07: the earlier lines of a file count, and no cap stops a test order", async () => {
    const { companyOrders, recipientOrders } = PROVISIONAL.newAccounts;
    const { waitingOrders } = PROVISIONAL.newAccounts;
    const fresh = build({ ...verified, facts: facts() });
    const earlier = (orders: number) => ({ ahead: { orders, toRecipient: 0 } });
    await fresh.service.check(company, body(), earlier(waitingOrders - 1));
    expect(
      (await reasonOf(fresh.service.check(company, body(), earlier(waitingOrders)))).fields,
    ).toEqual([{ name: "account", reason: "tooManyUnconfirmed" }]);
    const t = build({ ...verified, facts: facts({ delivered: true }) });
    const check = (orders: number, toRecipient: number) =>
      t.service.check(company, body(), { ahead: { orders, toRecipient } });
    await check(companyOrders - 1, recipientOrders - 1);
    expect((await reasonOf(check(companyOrders, 0))).fields).toEqual([
      { name: "account", reason: "contractRequired" },
    ]);
    expect((await reasonOf(check(0, recipientOrders))).fields).toEqual([
      { name: "recipient.phone", reason: "tooManyToRecipient" },
    ]);
    const busy = build({
      ...verified,
      facts: facts({ recent: 99, waiting: 99, toRecipient: 99 }),
    });
    await busy.service.check(company, body(), { placesNone: true });
  });
});
