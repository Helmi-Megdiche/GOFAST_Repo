import { describe, expect, it } from "vitest";
import { createApiClient } from "./api";
import { slotOptions } from "./phone-order";
import {
  canEdit,
  editBody,
  editOrder,
  editProblems,
  initialForm,
  isEmptyEdit,
  type EditForm,
} from "./edit-order";
import type { OrderDetail } from "./orders";

// BO-04 DR06: the edit screen. The form read from the order, the body that holds only what changed, the problems and each answer of the API.

const NOW = Date.parse("2026-12-10T08:00:00Z");
const SLOTS = slotOptions(NOW);
const ID = "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a02";
const ZONE_A = "7a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0b01";
const ZONE_B = "7a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0b02";

const parcel = (index: number, type: "small" | "document", grams: number) => ({
  id: `8b1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0c0${index}`,
  index,
  barcode: `FG-1-${index}`,
  type,
  weight_declared_g: grams,
  weight_measured_g: null,
  proof_level: "codeOrPhotoWithPosition" as const,
  proof_at: null,
  status: "received" as never,
  attempts: 0,
  cod_millimes: 0,
});
const ORDER = {
  id: ID,
  status: "confirmed",
  service: "express",
  fragile: true,
  sender: {
    name: "Yasmine B.",
    phone: "+21620123000",
    address: "Avenue Habib Bourguiba",
    city: "Tunis",
  },
  recipient: {
    name: "Rim A.",
    phone: "+21650123112",
    address: "Lac 2, immeuble Omega",
    city: "Tunis",
  },
  parcels: [parcel(2, "document", 500), parcel(1, "small", 2500)],
  departure: { zone_id: ZONE_A, zone_name: "Lac 2" },
  arrival: { zone_id: ZONE_B, zone_name: "Bardo" },
} as unknown as OrderDetail;

const ctx = { order: ORDER, locale: "fr" as const, slots: SLOTS };
const form = (over: Partial<EditForm> = {}): EditForm => ({ ...initialForm(ORDER), ...over });
const body = (f: EditForm) => editBody(f, ORDER, "fr", SLOTS);

const answering = (status: number, answer: unknown = {}) => {
  const seen: { line: string; body: unknown; key: string | null }[] = [];
  const client = createApiClient({
    baseUrl: "http://localhost",
    fetch: async (request) => {
      const text = await request.text();
      seen.push({
        line: `${request.method} ${new URL(request.url).pathname}`,
        body: text ? JSON.parse(text) : undefined,
        key: request.headers.get("Idempotency-Key"),
      });
      return new Response(JSON.stringify(answer), {
        status,
        headers: { "content-type": "application/json" },
      });
    },
  });
  return { client, seen };
};
const refusal = (code: string, fields: { name: string; reason: string }[] = []) => ({
  error: { code, message: "x", fields, trace_id: "t" },
});

describe("canEdit (BO-04 DR06)", () => {
  it.each([
    ["agent", "received", true],
    ["operations", "confirmed", true],
    ["logistics", "received", false], // DR06 T29: it waits for an agent
    ["logistics", "confirmed", true],
    ["admin", "confirmed", true],
    ["customer_service", "received", false],
    ["agent", "picked_up", false],
    ["agent", "pickup_failed", false],
    ["agent", "canceled", false],
  ] as const)("%s on %s: %s", (role, status, expected) => {
    expect(canEdit(role, status)).toBe(expected);
  });
});

describe("initialForm", () => {
  it("reads the order: names, addresses, zones, the phone, one weight per parcel in order, type, fragile and service", () => {
    const f = initialForm(ORDER);
    expect(f.sender).toMatchObject({
      name: "Yasmine B.",
      address: "Avenue Habib Bourguiba",
      landmark: "",
      zoneId: ZONE_A,
      slotId: "",
    });
    expect(f.recipient).toMatchObject({
      name: "Rim A.",
      zoneId: ZONE_B,
      instructions: "",
      smsLocale: "",
    });
    expect(f.weights).toEqual(["2,5", "0,5"]);
    expect(initialForm(ORDER, "ar").weights).toEqual(["2,5", "0,5"]);
    expect(initialForm(ORDER, "en").weights).toEqual(["2.5", "0.5"]);
    expect(f.parcelType).toBe("small");
    expect(f.fragile).toBe(true);
    expect(f.packaging).toBe("");
    expect(f.service).toBe("express");
  });
});

describe("editBody", () => {
  it("is empty while nothing changed", () => {
    expect(body(form())).toEqual({});
    expect(isEmptyEdit(body(form())!)).toBe(true);
  });

  it("sends the whole address when its text changes, with the landmark and the zone", () => {
    const f = form();
    f.recipient = { ...f.recipient, address: " Rue 12 " };
    expect(body(f)).toEqual({
      recipient: { address: { text: "Rue 12", landmark: "", zone_id: ZONE_B } },
    });
  });

  it("sends the address when only the zone changes or only a landmark is typed", () => {
    const zone = form();
    zone.sender = { ...zone.sender, zoneId: ZONE_B };
    expect(body(zone)).toEqual({
      sender: { address: { text: "Avenue Habib Bourguiba", landmark: "", zone_id: ZONE_B } },
    });
    const mark = form();
    mark.sender = { ...mark.sender, landmark: "Près du café" };
    expect(body(mark)).toEqual({
      sender: {
        address: { text: "Avenue Habib Bourguiba", landmark: "Près du café", zone_id: ZONE_A },
      },
    });
  });

  it("sends the phone only when it differs once normalised", () => {
    const same = form();
    same.recipient = { ...same.recipient, phone: "50 123 112" };
    expect(body(same)).toEqual({});
    const other = form();
    other.recipient = { ...other.recipient, phone: "55 123 456" };
    expect(body(other)).toEqual({ recipient: { phone: "+21655123456" } });
  });

  it("sends every weight, in order, when one differs, and the other parcel fields when they changed", () => {
    expect(body(form({ weights: ["3", "0.5"] }))).toEqual({
      parcel: { parcels: [{ weight_g: 3000 }, { weight_g: 500 }] },
    });
    expect(
      body(
        form({
          parcelType: "medium",
          fragile: false,
          packaging: "yes",
          content: " Livres ",
          declaredValue: "120,5",
        }),
      ),
    ).toEqual({
      parcel: {
        type: "medium",
        fragile: false,
        packaging: true,
        content: "Livres",
        declared_value_millimes: 120500,
      },
    });
  });

  it("sends no weight when one is typed again with a comma for the same value", () => {
    expect(body(form({ weights: ["2,5", "0.5"] }))).toEqual({});
  });

  it("keeps an unchanged weight that has more than one decimal as stored", () => {
    const odd = { ...ORDER, parcels: [parcel(1, "small", 550)] } as unknown as OrderDetail;
    const f = initialForm(odd);
    expect(editBody(f, odd, "fr", SLOTS)).toEqual({});
    expect(editProblems(f, { ...ctx, order: odd })).toEqual({});
  });

  it("sends the pickup slot and the sms language when picked", () => {
    const f = form();
    f.sender = { ...f.sender, slotId: SLOTS[1]!.id };
    f.recipient = { ...f.recipient, smsLocale: "ar", instructions: " Sonner " };
    expect(body(f)).toEqual({
      sender: { slot: { start_at: SLOTS[1]!.startUtc, end_at: SLOTS[1]!.endUtc } },
      recipient: { sms_locale: "ar", instructions: "Sonner" },
    });
  });

  it("changes the service: to scheduled needs a slot and sends it; away from scheduled sends null", () => {
    expect(body(form({ service: "standard" }))).toEqual({ service: { code: "standard" } });
    expect(body(form({ service: "scheduled" }))).toBeNull();
    expect(body(form({ service: "scheduled", deliverySlotId: SLOTS[2]!.id }))).toEqual({
      service: {
        code: "scheduled",
        slot: { start_at: SLOTS[2]!.startUtc, end_at: SLOTS[2]!.endUtc },
      },
    });
    const scheduled = { ...ORDER, service: "scheduled" } as unknown as OrderDetail;
    expect(
      editBody({ ...initialForm(scheduled), service: "express" }, scheduled, "fr", SLOTS),
    ).toEqual({
      service: { code: "express", slot: null },
    });
  });

  it("is null while there is a problem", () => {
    expect(body(form({ weights: ["x", "0.5"] }))).toBeNull();
  });
});

describe("editProblems", () => {
  it("has none for the form read from the order", () => {
    expect(editProblems(form(), ctx)).toEqual({});
  });

  it("finds an emptied name, address, phone and zone, a bad weight, a bad value and a slot that is gone", () => {
    const f = form({ weights: ["0", "0.5"], declaredValue: "abc" });
    f.sender = { ...f.sender, name: " ", address: "", zoneId: "", slotId: "gone" };
    f.recipient = { ...f.recipient, phone: "12", name: "" };
    expect(editProblems(f, ctx)).toEqual({
      senderName: "required",
      senderAddress: "required",
      senderZone: "required",
      senderSlot: "slotPast",
      recipientName: "required",
      recipientPhone: "phoneInvalid",
      "weight:0": "weightInvalid",
      declaredValue: "declaredValueInvalid",
    });
  });

  it("asks for a delivery slot when the service becomes scheduled", () => {
    expect(editProblems(form({ service: "scheduled" }), ctx)).toEqual({
      deliverySlot: "slotRequired",
    });
    expect(editProblems(form({ service: "scheduled", deliverySlotId: "gone" }), ctx)).toEqual({
      deliverySlot: "slotPast",
    });
  });
});

describe("editOrder: PATCH /v1/orders/{id}", () => {
  const RESULT = {
    applied: false,
    changed: ["parcel.parcels"],
    previous_total_millimes: 16660,
    total_millimes: 19000,
    lines: [],
    address_unconfirmed: false,
  };

  it("sends the body with a null total for the preview, no Idempotency-Key", async () => {
    const { client, seen } = answering(200, RESULT);
    const answer = await editOrder(client, ID, { parcel: { fragile: false } }, null);
    expect(answer).toEqual({ status: "ok", result: RESULT });
    expect(seen[0]).toEqual({
      line: `PATCH /v1/orders/${ID}`,
      body: { parcel: { fragile: false }, accepted_total_millimes: null },
      key: null,
    });
  });

  it("sends the total of the preview to write", async () => {
    const { client, seen } = answering(200, { ...RESULT, applied: true });
    await editOrder(client, ID, {}, 19000);
    expect(seen[0]!.body).toEqual({ accepted_total_millimes: 19000 });
  });

  it("answers an id that is not a uuid as not found, with no call", async () => {
    const { client, seen } = answering(200, RESULT);
    expect(await editOrder(client, "x", {}, null)).toEqual({ status: "notFound" });
    expect(seen).toEqual([]);
  });

  it.each([
    [409, [{ name: "status", reason: "notEditable" }], { status: "notEditable" }],
    [409, [{ name: "status", reason: "missionOpen" }], { status: "missionOpen" }],
    [422, [{ name: "accepted_total_millimes", reason: "quoteChanged" }], { quote: "quoteChanged" }],
    [
      422,
      [{ name: "accepted_total_millimes", reason: "codAboveCeiling" }],
      { quote: "codAboveCeiling" },
    ],
    ...(["contractRequired", "invoiceOverdue", "creditLimitExceeded"] as const).map(
      (reason) =>
        [422, [{ name: "accepted_total_millimes", reason }], { quote: reason }] as [
          number,
          { name: string; reason: string }[],
          Record<string, string>,
        ],
    ),
    [422, [{ name: "sender.address", reason: "outOfZone" }], { senderAddress: "outOfZone" }],
    [
      422,
      [{ name: "recipient.address", reason: "addressUnconfirmed" }],
      { recipientAddress: "addressUnconfirmed" },
    ],
    [422, [{ name: "sender.slot", reason: "slotInvalid" }], { senderSlot: "slotPast" }],
    [422, [{ name: "service.slot", reason: "slotInvalid" }], { deliverySlot: "slotPast" }],
    [
      422,
      [{ name: "parcel.parcels", reason: "parcelCountChanged" }],
      { parcels: "parcelCountChanged" },
    ],
    [422, [{ name: "parcel.parcels.1.weight_g", reason: "tooHeavy" }], { "weight:1": "tooHeavy" }],
    [422, [{ name: "what", reason: "else" }], { form: "invalid" }],
    [422, [], { form: "invalid" }],
  ])("reads %i %j as a refusal on its field", async (status, fields, problems) => {
    const answer = await editOrder(answering(status, refusal("X", fields)).client, ID, {}, null);
    expect(answer).toEqual({ status: "refused", problems });
  });

  it.each([
    [400, "rejected"],
    [401, "unauthorized"],
    [403, "forbidden"],
    [404, "notFound"],
    [500, "unavailable"],
    [503, "unavailable"],
  ])("answers %i as %s", async (status, expected) => {
    expect(await editOrder(answering(status, refusal("X")).client, ID, {}, null)).toEqual({
      status: expected,
    });
  });

  it("reads a busy 409 as unavailable (retry), and a cut as unavailable", async () => {
    const busy = answering(409, refusal("STATE_CONFLICT", [{ name: "request", reason: "busy" }]));
    expect(await editOrder(busy.client, ID, {}, null)).toEqual({ status: "unavailable" });
    const cut = createApiClient({
      baseUrl: "http://localhost",
      fetch: async () => {
        throw new TypeError("network");
      },
    });
    expect(await editOrder(cut, ID, {}, null)).toEqual({ status: "unavailable" });
  });
});
