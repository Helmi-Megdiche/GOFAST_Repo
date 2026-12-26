import { proofLevelFor, tunisHour } from "@fastgo/domain";
import { describe, expect, it, vi } from "vitest";
import { Keys } from "../auth/crypto.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import type { EditPricing, Settings } from "../pricing/pricing.service.ts";
import {
  type CreditRefusal,
  type EditCredit,
  type EditPlan,
  type EditStored,
  type OrderEditIn,
  type OrdersPort,
  OrdersService,
} from "./orders.service.ts";

// BO-04 DR06: the rules of editOrder, with a fake database. The real one is in int/orders-edit.int.test.ts.
// RV-08: every date is built from the real clock (the suite also runs with the date moved 40 days ahead).

const NOW = new Date();
const staff: Actor = { accountId: "st", userId: "st", role: "agent" };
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
const hours = (h: number) => new Date(NOW.getTime() + h * 3_600_000).toISOString();
const win = (a: number, b: number) => ({ start_at: hours(a), end_at: hours(b) });
const CREATED = new Date(NOW.getTime() - 5 * 86_400_000);

const stored = (over: Partial<EditStored> = {}): EditStored => ({
  status: "received",
  createdAt: CREATED,
  missionOpen: false,
  company: false,
  paymentMode: "cashPickup",
  service: "standard",
  totalMillimes: 6000,
  lines: [{ kind: "base", unit_millimes: 6000, count: 1, millimes: 6000 }],
  addressUnconfirmed: false,
  senderName: "Sender",
  pickupSlot: win(22, 24),
  deliverySlot: null,
  pickup: { text: "12 rue A", landmark: "", pin: { x: 10.05, y: 36.05 }, zoneId: "z1" },
  recipient: {
    name: "Recipient",
    phone: "+21620000002",
    locale: "fr",
    instructions: "",
    address: { text: "34 rue B", landmark: "", pin: { x: 10.15, y: 36.05 }, zoneId: "z2" },
  },
  parcelType: "small",
  parcels: [
    { weight_g: 1000, codMillimes: 0 },
    { weight_g: 2000, codMillimes: 0 },
  ],
  content: "Documents",
  declaredValueMillimes: null,
  codeValueThresholdMillimes: null,
  fragile: false,
  packaging: false,
  surcharges: [],
  ...over,
});

function build(
  opts: {
    stored?: EditStored;
    total?: number;
    resolve?: "outOfZone" | "addressUnconfirmed" | { zoneId: string; pinned: boolean };
    settings?: Settings;
    credit?: CreditRefusal;
  } = {},
) {
  let written: EditPlan["write"] | undefined;
  const priceAt = vi.fn(async () => ({
    lines: [{ kind: "base" as const, unit_millimes: 7000, count: 1, millimes: 7000 }],
    totalMillimes: opts.total ?? 7000,
    priceListValidFrom: new Date("2026-11-06T00:00:00.000Z"),
    listId: null,
  }));
  const resolveAddress = vi.fn(async () => opts.resolve ?? { zoneId: "z9", pinned: true });
  const pricing: EditPricing = {
    settings: async () => opts.settings ?? settings,
    priceAt,
    resolveAddress,
  };
  const credit = vi.fn(async () => opts.credit ?? null);
  const port = {
    edit: vi.fn(
      async (
        _actor: Actor,
        _id: string,
        decide: (s: EditStored, p: EditPricing, c: EditCredit) => Promise<EditPlan>,
      ) => {
        const plan = await decide(opts.stored ?? stored(), pricing, credit);
        written = plan.write;
        return plan.result;
      },
    ),
  } as unknown as OrdersPort;
  const service = new OrdersService({
    port,
    priceAt: vi.fn(),
    keys: new Keys("k".repeat(40)),
    checks: {} as never,
    limiter: {} as never,
    now: () => NOW,
  });
  return { service, port, priceAt, resolveAddress, credit, written: () => written };
}

const edit = (b: Partial<OrderEditIn>): OrderEditIn => ({ accepted_total_millimes: null, ...b });
const refusal = async (p: Promise<unknown>) => {
  const e = (await p.catch((x) => x)) as ApiError;
  expect(e).toBeInstanceOf(ApiError);
  return e;
};
const fields = async (p: Promise<unknown>) => (await refusal(p)).fields;

describe("DR06 editOrder: the state (RV-01)", () => {
  const ALL = [
    "received",
    "confirmed",
    "assigned",
    "pickup_failed",
    "picked_up",
    "in_transit",
    "delivered",
    "partially_delivered",
    "returned",
    "lost",
    "canceled",
  ] as const;
  it.each(ALL)("%s: only received and confirmed can be edited", async (status) => {
    const { service } = build({ stored: stored({ status }) });
    const run = service.edit(staff, "o1", edit({ sender: { name: "New" } }));
    if (["received", "confirmed"].includes(status)) {
      await expect(run).resolves.toMatchObject({ applied: false });
    } else {
      expect(await refusal(run)).toMatchObject({ code: "STATE_CONFLICT" });
      expect(await fields(service.edit(staff, "o1", edit({})))).toEqual([
        { name: "status", reason: "notEditable" },
      ]);
    }
  });

  it("a pickup mission still open is missionOpen, for every body", async () => {
    const { service, priceAt } = build({ stored: stored({ missionOpen: true }) });
    expect(await fields(service.edit(staff, "o1", edit({ sender: { name: "N" } })))).toEqual([
      { name: "status", reason: "missionOpen" },
    ]);
    expect(priceAt).not.toHaveBeenCalled();
  });

  it("a role outside DR06 is refused before anything is read", async () => {
    const { service, port } = build();
    for (const role of [
      "customer_service",
      "accountant",
      "management",
      "cashier",
      "driver",
      "individual",
      "merchant",
    ])
      expect(
        await refusal(service.edit({ ...staff, role } as Actor, "o1", edit({}))),
      ).toMatchObject({ code: "ACCESS_DENIED" });
    expect(port.edit).not.toHaveBeenCalled();
  });
});

describe("DR06 editOrder: what changed, preview and replay", () => {
  it("preview: the new price and the changed names, sorted, with nothing to write", async () => {
    const { service, written, priceAt } = build();
    const r = await service.edit(
      staff,
      "o1",
      edit({
        sender: { name: "New" },
        recipient: { instructions: "Ring twice" },
        parcel: { content: "Books", parcels: [{ weight_g: 1500 }, { weight_g: 2000 }] },
      }),
    );
    expect(r).toMatchObject({
      applied: false,
      changed: ["parcel.content", "parcel.parcels", "recipient.instructions", "sender.name"],
      previous_total_millimes: 6000,
      total_millimes: 7000,
    });
    expect(written()).toBeNull();
    // R206: the grid of the creation day, the whole order after the merge (the stored second parcel stays)
    expect(priceAt).toHaveBeenCalledWith(
      expect.objectContaining({
        parcels: [{ weight_g: 1500 }, { weight_g: 2000 }],
        departureZoneId: "z1",
        arrivalZoneId: "z2",
      }),
    );
  });

  it("a body that changes nothing is answered as applied, with the stored price, and nothing is priced or written", async () => {
    const { service, written, priceAt, resolveAddress } = build();
    const s = stored();
    const r = await service.edit(
      staff,
      "o1",
      edit({
        accepted_total_millimes: 123,
        sender: {
          name: s.senderName,
          address: { text: s.pickup.text, landmark: "", pin: s.pickup.pin },
          slot: s.pickupSlot,
        },
        recipient: { phone: s.recipient.phone, sms_locale: "fr" },
        parcel: { parcels: [{ weight_g: 1000 }, { weight_g: 2000 }], fragile: false },
        service: { code: "standard", slot: null },
      }),
    );
    expect(r).toEqual({
      applied: true,
      changed: [],
      previous_total_millimes: 6000,
      total_millimes: 6000,
      lines: s.lines,
      surcharges: [],
      address_unconfirmed: false,
    });
    expect(written()).toBeNull();
    expect(priceAt).not.toHaveBeenCalled();
    expect(resolveAddress).not.toHaveBeenCalled();
  });

  it("an address counts as changed on its landmark alone, its pin alone, or its zone alone", async () => {
    const base = stored().pickup;
    const one = async (
      address: NonNullable<OrderEditIn["sender"]>["address"],
      resolve?: { zoneId: string; pinned: boolean },
    ) => {
      const { service } = build({ resolve });
      return (await service.edit(staff, "o1", edit({ sender: { address } }))).changed;
    };
    expect(
      await one(
        { text: base.text, landmark: "near the bank", pin: base.pin },
        { zoneId: "z1", pinned: true },
      ),
    ).toEqual(["sender.address"]);
    expect(
      await one(
        { text: base.text, landmark: "", pin: { x: 10.06, y: 36.05 } },
        { zoneId: "z1", pinned: true },
      ),
    ).toEqual(["sender.address"]);
    expect(
      await one(
        { text: base.text, landmark: "", pin: base.pin, zone_id: "z7" },
        { zoneId: "z7", pinned: true },
      ),
    ).toEqual(["sender.address"]);
  });

  it("the new zone prices the order and an address with no pin makes it unconfirmed", async () => {
    const { service, priceAt } = build({ resolve: { zoneId: "z5", pinned: false } });
    const r = await service.edit(
      staff,
      "o1",
      edit({ recipient: { address: { text: "7 rue C", landmark: "", zone_id: "z5" } } }),
    );
    expect(r).toMatchObject({ changed: ["recipient.address"], address_unconfirmed: true });
    expect(priceAt).toHaveBeenCalledWith(
      expect.objectContaining({ departureZoneId: "z1", arrivalZoneId: "z5" }),
    );
  });

  it("a recipient phone given in another spelling of the same number is not a change", async () => {
    const { service } = build();
    expect(
      (await service.edit(staff, "o1", edit({ recipient: { phone: "+216 20 000 002" } }))).changed,
    ).toEqual([]);
  });
});

describe("DR06 editOrder: apply and refusals", () => {
  it("apply: the accepted total writes the merged order, the proof level again, no SMS when the phone is the same", async () => {
    const { service, written } = build({ stored: stored({ fragile: false }) });
    const r = await service.edit(
      staff,
      "o1",
      edit({ accepted_total_millimes: 7000, parcel: { fragile: true } }),
    );
    expect(r).toMatchObject({ applied: true, changed: ["parcel.fragile"], total_millimes: 7000 });
    const w = written()!;
    expect(w).toMatchObject({
      previousTotalMillimes: 6000,
      totalMillimes: 7000,
      resendSms: false,
      pickup: null,
      delivery: null,
      recipient: null,
    });
    expect(w.order).toMatchObject({
      fragile: true,
      service: "standard",
      content: "Documents",
      departureZoneId: "z1",
    });
    expect(w.parcels.map((p) => p.weight_g)).toEqual([1000, 2000]);
    // a fragile order without COD: the level the domain gives for these facts (R802), not the one it had
    expect(w.parcels.map((p) => p.proofLevel)).toEqual(
      [0, 1].map(() =>
        proofLevelFor(
          { fragile: true, codMillimes: null },
          { totalDeclaredValueMillimes: null, strongerProofRequested: false },
          null,
        ),
      ),
    );
  });

  it("R401 D8 an edit judges the proof by the order's own threshold", async () => {
    const value = 500_001;
    const { service, written } = build({
      stored: stored({ declaredValueMillimes: value, codeValueThresholdMillimes: 500_000 }),
    });
    await service.edit(
      staff,
      "o1",
      edit({ accepted_total_millimes: 6000, parcel: { content: "Papers" } }),
    );
    expect(written()!.parcels.map((p) => p.proofLevel)).toEqual(
      [0, 1].map(() => "codeOrAgentPhoneWithSignatureAndPhoto"),
    );
  });

  it("apply: a new recipient phone sends the SMS again, and a new language is written", async () => {
    const { service, written } = build();
    await service.edit(
      staff,
      "o1",
      edit({
        accepted_total_millimes: 6000,
        recipient: { phone: "+21620000055", sms_locale: "ar" },
      }),
    );
    expect(written()).toMatchObject({
      resendSms: true,
      recipient: { phone: "+21620000055", locale: "ar" },
    });
  });

  it("quoteChanged on accepted_total_millimes when it is not the total of now", async () => {
    const { service, written } = build();
    const e = await refusal(
      service.edit(staff, "o1", edit({ accepted_total_millimes: 6500, sender: { name: "N" } })),
    );
    expect(e).toMatchObject({
      code: "RULE_REFUSED",
      fields: [{ name: "accepted_total_millimes", reason: "quoteChanged" }],
    });
    expect(written()).toBeUndefined();
  });

  it.each(["outOfZone", "addressUnconfirmed"] as const)(
    "%s on sender.address and recipient.address, together",
    async (reason) => {
      const { service, priceAt } = build({ resolve: reason });
      expect(
        await fields(
          service.edit(
            staff,
            "o1",
            edit({
              sender: { address: { text: "x", landmark: "" } },
              recipient: { address: { text: "y", landmark: "" } },
            }),
          ),
        ),
      ).toEqual([
        { name: "sender.address", reason },
        { name: "recipient.address", reason },
      ]);
      expect(priceAt).not.toHaveBeenCalled();
    },
  );

  it("slotInvalid on sender.slot (a window over) and on service.slot (scheduled with none)", async () => {
    const { service } = build();
    expect(
      await fields(service.edit(staff, "o1", edit({ sender: { slot: win(-5, -3) } }))),
    ).toEqual([{ name: "sender.slot", reason: "slotInvalid" }]);
    expect(
      await fields(service.edit(staff, "o1", edit({ service: { code: "scheduled" } }))),
    ).toEqual([{ name: "service.slot", reason: "slotInvalid" }]);
    expect(
      await fields(service.edit(staff, "o1", edit({ service: { slot: win(30, 31) } }))),
    ).toEqual([{ name: "service.slot", reason: "slotInvalid" }]);
  });

  it("an unchanged pickup window that is already over does not stop another edit (confirmed)", async () => {
    const { service } = build({
      stored: stored({ status: "confirmed", pickupSlot: win(-5, -3) }),
    });
    await expect(service.edit(staff, "o1", edit({ sender: { name: "N" } }))).resolves.toMatchObject(
      { applied: false },
    );
  });

  it("parcelCountChanged on parcel.parcels, in both directions", async () => {
    const { service, priceAt } = build();
    for (const parcels of [
      [{ weight_g: 1000 }],
      [{ weight_g: 1 }, { weight_g: 1 }, { weight_g: 1 }],
    ])
      expect(await fields(service.edit(staff, "o1", edit({ parcel: { parcels } })))).toEqual([
        { name: "parcel.parcels", reason: "parcelCountChanged" },
      ]);
    expect(priceAt).not.toHaveBeenCalled();
  });

  it("the cash of the order over the ceiling: the COD reason on accepted_total_millimes (RV-02: with the price of now)", async () => {
    const s = stored({
      company: true,
      paymentMode: "cashDelivery",
      parcels: [
        { weight_g: 1000, codMillimes: 990_000 },
        { weight_g: 2000, codMillimes: 0 },
      ],
    });
    const ok = build({ stored: s, total: 7000 });
    await expect(
      ok.service.edit(staff, "o1", edit({ parcel: { fragile: true } })),
    ).resolves.toMatchObject({ applied: false });
    const over = build({ stored: s, total: 20_000 });
    expect(
      await fields(over.service.edit(staff, "o1", edit({ parcel: { fragile: true } }))),
    ).toEqual([{ name: "accepted_total_millimes", reason: "codAboveCeiling" }]);
  });

  it("R211: an order on account whose total rises asks credit for the increase alone, and gives its refusal, shown or accepted", async () => {
    const s = stored({ company: true, paymentMode: "account" });
    const change = { parcel: { fragile: true } };
    for (const reason of ["contractRequired", "invoiceOverdue", "creditLimitExceeded"] as const)
      for (const total of [null, 7000]) {
        const no = build({ stored: s, total: 7000, credit: reason });
        expect(
          await fields(
            no.service.edit(staff, "o1", { ...change, accepted_total_millimes: total } as never),
          ),
        ).toEqual([{ name: "accepted_total_millimes", reason }]);
        expect(no.credit).toHaveBeenCalledWith(1000, NOW);
        expect(no.written()).toBeUndefined();
      }
  });

  it("R211: no credit is asked for a total that does not rise, a change with no price input, or another payment", async () => {
    const s = stored({ company: true, paymentMode: "account" });
    for (const [opts, change] of [
      [{ stored: s, total: 6000 }, { parcel: { fragile: true } }],
      [{ stored: s, total: 5000 }, { parcel: { fragile: true } }],
      [{ stored: s }, { sender: { name: "Autre" } }],
      [{ stored: stored(), total: 7000 }, { parcel: { fragile: true } }],
    ] as const) {
      const ok = build({ ...opts, credit: "creditLimitExceeded" });
      await expect(ok.service.edit(staff, "o1", edit(change as never))).resolves.toMatchObject({
        applied: false,
      });
      expect(ok.credit).not.toHaveBeenCalled();
    }
  });

  it("tooHeavy on parcel.parcels.<i>.weight_g, as the quote", async () => {
    const { service, priceAt } = build({
      settings: { ...settings, maxParcelWeightG: 5000 } as Settings,
    });
    expect(
      await fields(
        service.edit(
          staff,
          "o1",
          edit({ parcel: { parcels: [{ weight_g: 1000 }, { weight_g: 5001 }] } }),
        ),
      ),
    ).toEqual([{ name: "parcel.parcels.1.weight_g", reason: "tooHeavy" }]);
    expect(priceAt).not.toHaveBeenCalled();
  });

  it("FE-03: the type's weight limit refuses what this edit changes, not what the order already has", async () => {
    const limited = {
      ...settings,
      parcelLimits: {
        ...settings.parcelLimits,
        small: { maxWeightG: 1500, maxSideCm: null },
        document: { maxWeightG: 500, maxSideCm: null },
      },
    } as Settings;
    const { service } = build({ settings: limited });
    const tooHeavy = (i: number) => ({ name: `parcel.parcels.${i}.weight_g`, reason: "tooHeavy" });
    const same = [{ weight_g: 1000 }, { weight_g: 2000 }];
    // The stored 2 kg parcel is over the limit: sent again unchanged, another field is still edited.
    await expect(
      service.edit(staff, "o1", edit({ parcel: { parcels: same, content: "Books" } })),
    ).resolves.toBeDefined();
    expect(
      await fields(
        service.edit(
          staff,
          "o1",
          edit({ parcel: { parcels: [{ weight_g: 1600 }, { weight_g: 2000 }] } }),
        ),
      ),
    ).toEqual([tooHeavy(0)]);
    // A new type is checked on every parcel, with or without the weights.
    for (const parcels of [same, undefined])
      expect(
        await fields(service.edit(staff, "o1", edit({ parcel: { type: "document", parcels } }))),
      ).toEqual([tooHeavy(0), tooHeavy(1)]);
  });

  it("pickup_failed is not editable: notEditable (reschedule it first)", async () => {
    const { service, priceAt } = build({ stored: stored({ status: "pickup_failed" }) });
    expect(await fields(service.edit(staff, "o1", edit({ parcel: { fragile: true } })))).toEqual([
      { name: "status", reason: "notEditable" },
    ]);
    expect(priceAt).not.toHaveBeenCalled();
  });

  it("no price input changes: the stored lines and total stay, nothing is priced, the write keeps them", async () => {
    const s = stored();
    const { service, priceAt, written } = build({ total: 9999 });
    const r = await service.edit(
      staff,
      "o1",
      edit({
        accepted_total_millimes: 6000,
        sender: { name: "New" },
        parcel: { content: "Books" },
      }),
    );
    expect(r).toEqual({
      applied: true,
      changed: ["parcel.content", "sender.name"],
      previous_total_millimes: 6000,
      total_millimes: 6000,
      lines: s.lines,
      surcharges: [],
      address_unconfirmed: false,
    });
    expect(priceAt).not.toHaveBeenCalled();
    expect(written()).toMatchObject({ totalMillimes: 6000, order: { price: null } });
    // the total to accept is the stored one
    const other = build();
    expect(
      await fields(
        other.service.edit(
          staff,
          "o1",
          edit({ accepted_total_millimes: 7000, sender: { name: "N" } }),
        ),
      ),
    ).toEqual([{ name: "accepted_total_millimes", reason: "quoteChanged" }]);
  });

  it("a landmark or pin moved inside the same zone is not a price input", async () => {
    const { service, priceAt } = build({ resolve: { zoneId: "z1", pinned: true } });
    const r = await service.edit(
      staff,
      "o1",
      edit({
        sender: {
          address: { text: "12 rue A", landmark: "near the bank", pin: { x: 10.05, y: 36.05 } },
        },
      }),
    );
    expect(r).toMatchObject({ changed: ["sender.address"], total_millimes: 6000 });
    expect(priceAt).not.toHaveBeenCalled();
  });

  it("service changing away from scheduled clears the stored delivery slot (no slotInvalid)", async () => {
    const { service, written } = build({
      stored: stored({ service: "scheduled", deliverySlot: win(30, 31) }),
    });
    const r = await service.edit(
      staff,
      "o1",
      edit({ accepted_total_millimes: 7000, service: { code: "standard" } }),
    );
    expect(r).toMatchObject({ applied: true, changed: ["service.code"] });
    expect(written()!.order).toMatchObject({ service: "standard", deliverySlot: null });
  });

  it("recipient.sms_locale replaces the stored language and is listed when it differs", async () => {
    const { service, written } = build();
    const same = await service.edit(staff, "o1", edit({ recipient: { sms_locale: "fr" } }));
    expect(same.changed).toEqual([]);
    const r = await service.edit(
      staff,
      "o1",
      edit({ accepted_total_millimes: 6000, recipient: { sms_locale: "ar" } }),
    );
    expect(r.changed).toEqual(["recipient.sms_locale"]);
    expect(written()).toMatchObject({ recipient: { locale: "ar" }, resendSms: false });
  });

  it("a body that changes nothing with a null total: applied false, changed empty, nothing written", async () => {
    const { service, written, priceAt } = build();
    const r = await service.edit(staff, "o1", edit({ sender: { name: "Sender" } }));
    expect(r).toMatchObject({ applied: false, changed: [], total_millimes: 6000 });
    expect(written()).toBeNull();
    expect(priceAt).not.toHaveBeenCalled();
  });

  it("text the database cannot hold is refused before the order is read", async () => {
    const { service, port } = build();
    expect(await fields(service.edit(staff, "o1", edit({ sender: { name: "a\u0000b" } })))).toEqual(
      [{ name: "sender.name", reason: "invalid" }],
    );
    expect(port.edit).not.toHaveBeenCalled();
  });
});

describe("T38 editOrder: a pickup slot moved into the night is a price change (ADM4)", () => {
  const start = win(46, 48);
  const hour = tunisHour(Date.parse(start.start_at));
  const night = {
    active: true,
    amountMillimes: 700,
    ceilingMillimes: 700,
    startHour: hour,
    endHour: (hour + 1) % 24,
  };
  const withNight = { ...settings, surcharges: { ...settings.surcharges, night } };
  const lines: EditStored["lines"] = [
    { kind: "base", unit_millimes: 6000, count: 1, millimes: 6000 },
    { kind: "surcharge", unit_millimes: 0, count: 1, millimes: 0 },
  ];
  const move = (accepted: number | null) =>
    edit({ accepted_total_millimes: accepted, sender: { slot: start } });
  const NIGHT = { code: "night" as const, millimes: 700, ceiling_millimes: 700 };

  it("T38: only the surcharge line and the total move, nothing is re-priced", async () => {
    const t = build({ stored: stored({ lines }), settings: withNight });
    const r = await t.service.edit(staff, "o1", move(6700));
    expect(r).toMatchObject({ applied: true, total_millimes: 6700, surcharges: [NIGHT] });
    expect(r.lines).toEqual([
      lines[0],
      { kind: "surcharge", unit_millimes: 700, count: 1, millimes: 700 },
    ]);
    expect(t.priceAt).not.toHaveBeenCalled();
    expect(t.written()).toMatchObject({
      totalMillimes: 6700,
      order: { price: { surcharges: [NIGHT], priceListValidFrom: null } },
    });
  });

  it("T38: an order on account asks the credit for what the night adds", async () => {
    const t = build({
      stored: stored({ lines, paymentMode: "account" }),
      settings: withNight,
      credit: "creditLimitExceeded",
    });
    expect(await fields(t.service.edit(staff, "o1", move(null)))).toEqual([
      { name: "accepted_total_millimes", reason: "creditLimitExceeded" },
    ]);
    expect(t.credit).toHaveBeenCalledWith(700, NOW);
  });

  it("T38: the COD ceiling counts the night added to cash due", async () => {
    const t = build({
      stored: stored({
        lines,
        company: true,
        parcels: [{ weight_g: 1000, codMillimes: 1000 }],
      }),
      settings: { ...withNight, cashCeilingB2bMillimes: 7500 },
    });
    expect(await fields(t.service.edit(staff, "o1", move(null)))).toEqual([
      { name: "accepted_total_millimes", reason: "codAboveCeiling" },
    ]);
  });
});
