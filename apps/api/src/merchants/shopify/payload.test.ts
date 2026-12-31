import { describe, expect, it } from "vitest";
import { decide, millimes, type ShopifyOrderData, slot } from "./payload.ts";
import type { components } from "@fastgo/contract";

type Settings = components["schemas"]["ShopifySettings"];

// A Wednesday, 10:00 in Tunis.
const NOW = Date.parse("2027-03-03T09:00:00Z");
const SETTINGS: Settings = {
  automatic: true,
  pickup_address: "12 Rue de la Boutique Fictive",
  pickup_landmark: "",
  pickup_city: "Alpha",
  pickup_days: [1, 2, 3, 4, 5, 6],
  pickup_from: "09:00",
  pickup_to: "18:00",
  lead_hours: 2,
  service: "standard",
  parcel_type: "small",
  payment_mode: "cashPickup",
  default_weight_g: 1000,
  cod_payment_name: "Cash on Delivery (COD)",
  notify_customer: false,
};
const order = (over: Partial<ShopifyOrderData> = {}): ShopifyOrderData => ({
  name: "#1001",
  createdAt: "2027-03-03T08:00:00Z",
  cancelledAt: null,
  requiresShipping: true,
  note: "Sonner deux fois",
  phone: null,
  displayFinancialStatus: "PAID",
  paymentGatewayNames: ["bogus"],
  totalOutstandingSet: { shopMoney: { amount: "0.0", currencyCode: "TND" } },
  shippingAddress: {
    name: "Sami Test",
    firstName: "Sami",
    lastName: "Test",
    company: null,
    phone: "20 999 101",
    address1: "1 Rue Test",
    address2: "Bloc B",
    zip: "1000",
    city: "Bravo",
    countryCodeV2: "TN",
  },
  billingAddress: null,
  fulfillmentOrders: { nodes: [{ status: "OPEN", deliveryMethod: { methodType: "SHIPPING" } }] },
  lineItems: {
    nodes: [
      {
        name: "Robe",
        unfulfilledQuantity: 2,
        requiresShipping: true,
        weight: { unit: "KILOGRAMS", value: 0.4 },
      },
      { name: "Carte", unfulfilledQuantity: 1, requiresShipping: false, weight: null },
    ],
  },
  ...over,
});
const run = (over: Partial<ShopifyOrderData> | null = {}, o: Partial<Settings> = {}, extra = {}) =>
  decide(over === null ? null : order(over), {
    settings: { ...SETTINGS, ...o },
    asked: false,
    city: null,
    now: NOW,
    ...extra,
  });
const reason = (d: ReturnType<typeof decide>) =>
  d.kind === "send" || d.kind === "later" ? d.kind : `${d.kind}:${d.reason}`;

describe("PRO-08 the decision on a Shopify order", () => {
  it("PRO-08 builds the body of a paid order", () => {
    const d = run();
    expect(d).toEqual({
      kind: "send",
      body: {
        reference: "#1001",
        service: "standard",
        parcel_type: "small",
        fragile: false,
        parcels: [{ weight_g: 800, cod_millimes: 0 }],
        content: "2 x Robe, 1 x Carte",
        payment_mode: "cashPickup",
        pickup: {
          address: "12 Rue de la Boutique Fictive",
          landmark: "",
          city: "Alpha",
          start_at: "2027-03-03T11:00:00Z",
          end_at: "2027-03-03T17:00:00Z",
        },
        recipient: {
          name: "Sami Test",
          phone: "+21620999101",
          address: "1 Rue Test, Bloc B, 1000",
          landmark: "",
          city: "Bravo",
          instructions: "Sonner deux fois",
        },
      },
    });
  });

  it.each([
    ["not found", null, "skipped:nothingToShip"],
    ["canceled", { cancelledAt: "2027-03-03T08:30:00Z" }, "skipped:canceledInShop"],
    ["no shipping", { requiresShipping: false }, "skipped:nothingToShip"],
    [
      "no fulfillment order yet, young",
      { createdAt: "2027-03-03T08:55:00Z", fulfillmentOrders: { nodes: [] } },
      "later",
    ],
    ["no fulfillment order, later", { fulfillmentOrders: { nodes: [] } }, "refused:nothingToShip"],
    [
      "all closed",
      { fulfillmentOrders: { nodes: [{ status: "CLOSED", deliveryMethod: null }] } },
      "skipped:alreadyFulfilled",
    ],
    [
      "pick up",
      {
        fulfillmentOrders: {
          nodes: [{ status: "OPEN", deliveryMethod: { methodType: "PICK_UP" } }],
        },
      },
      "skipped:localPickup",
    ],
    ["no address", { shippingAddress: null }, "refused:address"],
    [
      "abroad",
      { shippingAddress: { ...order().shippingAddress!, countryCodeV2: "FR" } },
      "skipped:country",
    ],
    ["refunded", { displayFinancialStatus: "REFUNDED" }, "skipped:refunded"],
    ["voided", { displayFinancialStatus: "VOIDED" }, "skipped:refunded"],
    [
      "on hold",
      { fulfillmentOrders: { nodes: [{ status: "ON_HOLD", deliveryMethod: null }] } },
      "refused:onHold",
    ],
    ["not paid", { displayFinancialStatus: "PENDING" }, "waiting:notPaid"],
    ["old", { createdAt: "2027-02-01T08:00:00Z" }, "skipped:tooOld"],
    [
      "no phone",
      { shippingAddress: { ...order().shippingAddress!, phone: "12" } },
      "refused:phone",
    ],
    ["no city", { shippingAddress: { ...order().shippingAddress!, city: " " } }, "refused:address"],
  ] as [string, Partial<ShopifyOrderData> | null, string][])("PRO-08 %s", (_, over, expected) => {
    expect(reason(run(over))).toBe(expected);
  });

  it("PRO-08 collects what is left of an order paid to the driver, in dinars only", () => {
    const cod = {
      displayFinancialStatus: "PENDING",
      paymentGatewayNames: ["cash on delivery (cod)"],
      totalOutstandingSet: { shopMoney: { amount: "48.5", currencyCode: "TND" } },
    };
    const d = run(cod);
    expect(d.kind === "send" && d.body.parcels[0]!.cod_millimes).toBe(48_500);
    expect(
      reason(
        run({
          ...cod,
          totalOutstandingSet: { shopMoney: { amount: "48.5", currencyCode: "EUR" } },
        }),
      ),
    ).toBe("refused:codCurrency");
  });

  it("PRO-08 waits for somebody when the shop sends by hand, and takes the city a person chose", () => {
    expect(reason(run({}, { automatic: false }))).toBe("waiting:manual");
    const d = run(
      { createdAt: "2027-02-01T08:00:00Z" },
      { automatic: false },
      { asked: true, city: "Alpha" },
    );
    expect(d.kind === "send" && d.body.recipient).toMatchObject({
      city: "Alpha",
      address: "1 Rue Test, Bloc B, 1000, Bravo",
    });
  });

  it("PRO-08 counts the usual weight for an article with none", () => {
    const d = run({
      lineItems: {
        nodes: [
          {
            name: "Robe",
            unfulfilledQuantity: 1,
            requiresShipping: true,
            weight: { unit: "GRAMS", value: 0 },
          },
        ],
      },
    });
    expect(d.kind === "send" && d.body.parcels[0]!.weight_g).toBe(1000);
  });

  it("PRO-08 reads amounts with no float", () => {
    expect([
      millimes("48.5"),
      millimes("0.001"),
      millimes("1234"),
      millimes("0.29"),
      millimes("8.0005"),
    ]).toEqual([48_500, 1, 1_234_000, 290, 8_001]);
  });

  it("PRO-08 takes the next pickup window", () => {
    const at = (w: ReturnType<typeof slot>) => w && w.map((t) => new Date(t).toISOString());
    // 17:30 in Tunis: less than an hour left once prepared, so tomorrow
    expect(at(slot(SETTINGS, Date.parse("2027-03-03T16:30:00Z")))).toEqual([
      "2027-03-04T08:00:00.000Z",
      "2027-03-04T17:00:00.000Z",
    ]);
    expect(slot({ ...SETTINGS, pickup_days: [] }, NOW)).toBeNull();
  });
});

describe("SEC8 the texts of a Shopify order", () => {
  it("SEC8: go out clean, Arabic and emoji as they were typed", () => {
    const d = run({
      note: "قُرْبَ المَسْجِدِ \u200f❤️",
      shippingAddress: {
        ...order().shippingAddress!,
        name: `\u202eSami${"\u0301".repeat(20)}`,
        address1: "\u20661 Rue Test\u2069",
      },
    });
    expect(d).toMatchObject({
      kind: "send",
      body: {
        recipient: {
          name: `Sami${"\u0301".repeat(8)}`,
          address: "1 Rue Test, Bloc B, 1000",
          instructions: "قُرْبَ المَسْجِدِ ❤️",
        },
      },
    });
  });

  it("SEC8 PRO-08: the name of cash on delivery is known with or without a direction mark, on either side", () => {
    const plain = "الدفع عند الاستلام";
    const marked = `${plain}\u200f`;
    // A setting saved before the rule still holds the mark; one saved since does not.
    for (const saved of [plain, marked, `\u2067${plain}\u2069`])
      for (const sent of [plain, marked, `\u2067${plain}\u2069`]) {
        const d = run(
          { displayFinancialStatus: "PENDING", paymentGatewayNames: [sent] },
          { cod_payment_name: saved },
        );
        expect(reason(d), JSON.stringify([saved, sent])).toBe("send");
      }
    const other = { displayFinancialStatus: "PENDING", paymentGatewayNames: ["بطاقة\u200f"] };
    expect(reason(run(other, { cod_payment_name: marked }))).toBe("waiting:notPaid");
  });

  it.each([
    ["direction marks", "\u200f\u202e"],
    ["accents", "\u0301\u064e"],
    ["nothing", ""],
  ])(
    "SEC8 PRO-08: a payment name of %s alone is never cash on delivery, on either side",
    (_, empty) => {
      for (const sent of [empty, "", " ", "\u200f", "\u0301", SETTINGS.cod_payment_name])
        for (const saved of sent === SETTINGS.cod_payment_name
          ? [empty]
          : [empty, SETTINGS.cod_payment_name]) {
          const d = run(
            { displayFinancialStatus: "PENDING", paymentGatewayNames: [sent] },
            { cod_payment_name: saved },
          );
          expect(reason(d), JSON.stringify([saved, sent])).toBe("waiting:notPaid");
        }
    },
  );

  it("SEC8: marks parted by a NUL are one run once it is gone", () => {
    const marks = "\u0301".repeat(8);
    expect(run({ note: `a${marks}\0${marks}\0${marks}` })).toMatchObject({
      body: { recipient: { instructions: `a${marks}` } },
    });
  });
});
