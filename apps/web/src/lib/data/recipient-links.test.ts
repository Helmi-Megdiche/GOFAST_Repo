import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { RECIPIENT_LINK_AFTER_DELIVERY_MS } from "@fastgo/domain";
import { useMemoryStorage } from "../storage";
import { readTable, writeRow } from "./mock-db";
import {
  ACCOUNT_ORDERS,
  PARCELS,
  RECIPIENT_LINKS,
  STATUS_EVENTS,
  type AccountOrder,
  type Parcel,
} from "./order-model";
import {
  FIXTURE_CHOSEN_TOKEN,
  FIXTURE_ENDED_TOKEN,
  FIXTURE_FAILED_TOKEN,
  FIXTURE_RECIPIENT_TOKEN,
} from "./fixtures/tracking";
import {
  expireRecipientLink,
  lookupRecipientLink,
  mintRecipientLink,
  mintRecipientToken,
  updateRecipientLink,
  type RecipientLinkView,
} from "./recipient-links";

// The module loads these two on first use: on a busy machine that took more than one test's 5 s.
beforeAll(async () => {
  await Promise.all([import("./fixtures/orders"), import("./account-orders")]);
}, 60_000);

beforeEach(() => {
  useMemoryStorage();
});

describe("mintRecipientToken", () => {
  it("gives 22 base64url characters from 16 bytes", () => {
    let asked = 0;
    const token = mintRecipientToken((n) => {
      asked = n;
      return Uint8Array.from({ length: n }, (_, i) => 250 - i);
    });
    expect(asked).toBe(16);
    expect(token).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });

  it("is different on each call with real randomness", () => {
    expect(mintRecipientToken()).not.toBe(mintRecipientToken());
    expect(mintRecipientToken()).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });

  it("never contains the tracking code", () => {
    const code = "FG-7K2M9QX4";
    for (let i = 0; i < 50; i++) {
      expect(mintRecipientToken().toUpperCase()).not.toContain(code);
    }
  });
});

describe("mintRecipientLink and expireRecipientLink", () => {
  it("stores the link by token with no expiry, then sets it 24 h after the end", () => {
    const token = mintRecipientLink("FG-TEST-0001", "ar");
    const row = readTable<{ orderCode: string; locale: string; expiresAt: string | null }>(
      RECIPIENT_LINKS,
    )[token];
    expect(row).toMatchObject({ orderCode: "FG-TEST-0001", locale: "ar", expiresAt: null });
    const at = Date.parse("2026-11-05T08:00:00Z");
    expireRecipientLink("FG-TEST-0001", at);
    expect(readTable<{ expiresAt: string }>(RECIPIENT_LINKS)[token]!.expiresAt).toBe(
      new Date(at + RECIPIENT_LINK_AFTER_DELIVERY_MS).toISOString(),
    );
  });
});

describe("SUI-02 T11 lookupRecipientLink (mock of GET /v1/recipient-links/:token)", () => {
  it("shows the fixture order with its code, and nothing personal beyond the address", async () => {
    const r = await lookupRecipientLink(FIXTURE_RECIPIENT_TOKEN);
    expect(r.status).toBe("found");
    if (r.status !== "found") return;
    expect(r.link.trackingNumber).toBe("FG-7K4M-2QXP");
    expect(r.link.parcels).toEqual([
      { position: 1, status: "in_transit", deliveryCode: "4827", noTryLeft: false },
    ]);
    expect(Object.keys(r.link).sort()).toEqual(
      [
        "address",
        "amountDueMillimes",
        "cashReceipts",
        "etaUtc",
        "history",
        "chosenSlot",
        "instructions",
        "landmark",
        "lastFailure",
        "locale",
        "parcels",
        "positionSharedAtUtc",
        "rating",
        "senderName",
        "slotOffer",
        "status",
        "trackingNumber",
      ].sort(),
    );
  });

  it("an unknown token and an expired link are the same not-found", async () => {
    expect(await lookupRecipientLink("AAAAAAAAAAAAAAAAAAAAAA")).toEqual({ status: "not-found" });
    const at = Date.parse("2026-11-10T10:00:00Z");
    expireRecipientLink("FG-7K4M-2QXP", at);
    await lookupRecipientLink(FIXTURE_RECIPIENT_TOKEN, at); // seeds
    expect(
      await lookupRecipientLink(FIXTURE_RECIPIENT_TOKEN, at + RECIPIENT_LINK_AFTER_DELIVERY_MS + 1),
    ).toEqual({ status: "not-found" });
    expect((await lookupRecipientLink(FIXTURE_RECIPIENT_TOKEN, at + 1000)).status).toBe("found");
  });

  it("SUI-02 the amount due is what is still to pay: a delivered order owes nothing, a returning parcel's code is hidden", async () => {
    await lookupRecipientLink(FIXTURE_RECIPIENT_TOKEN); // seeds
    const order = readTable<AccountOrder>(ACCOUNT_ORDERS)["FG-7K4M-2QXP"]!;
    const parcels = Object.values(
      readTable<{ id: string; orderCode: string; status: string; codMillimes: number | null }>(
        PARCELS,
      ),
    ).filter((p) => p.orderCode === order.code);
    writeRow(ACCOUNT_ORDERS, order.code, {
      ...order,
      paymentMode: "cashDelivery",
      freightPayer: "recipient",
      totalMillimes: 8000,
    });
    writeRow(PARCELS, parcels[0]!.id, { ...parcels[0]!, status: "in_transit", codMillimes: 5000 });
    const open = async () => {
      const r = await lookupRecipientLink(FIXTURE_RECIPIENT_TOKEN);
      if (r.status !== "found") throw new Error("not found");
      return r.link;
    };
    expect((await open()).amountDueMillimes).toBe(13_000);
    writeRow(PARCELS, parcels[0]!.id, { ...parcels[0]!, status: "returning", codMillimes: 5000 });
    const returning = await open();
    // nobody comes any more: neither the COD nor the freight is asked at this door (as the API, 0211)
    expect(returning.amountDueMillimes).toBe(0);
    expect(returning.parcels[0]!.deliveryCode).toBeNull();
    writeRow(PARCELS, parcels[0]!.id, { ...parcels[0]!, status: "handed_over", codMillimes: 5000 });
    writeRow(ACCOUNT_ORDERS, order.code, {
      ...order,
      status: "delivered",
      paymentMode: "cashDelivery",
      freightPayer: "recipient",
      totalMillimes: 8000,
    });
    expect((await open()).amountDueMillimes).toBe(0);
  });
});

describe("LIV-08 R607 the freight already received is not asked again", () => {
  beforeEach(() => useMemoryStorage());

  it("after a partial delivery only the COD of the parcel left is due", async () => {
    await lookupRecipientLink(FIXTURE_RECIPIENT_TOKEN); // seeds
    const order = readTable<AccountOrder>(ACCOUNT_ORDERS)["FG-7K4M-2QXP"]!;
    const first = Object.values(readTable<Parcel>(PARCELS)).find(
      (p) => p.orderCode === order.code,
    )!;
    writeRow(ACCOUNT_ORDERS, order.code, {
      ...order,
      paymentMode: "cashDelivery",
      freightPayer: "recipient",
      totalMillimes: 8000,
    });
    writeRow(PARCELS, first.id, { ...first, status: "handed_over", codMillimes: 5000 });
    writeRow(PARCELS, `${first.id}-2`, {
      ...first,
      id: `${first.id}-2`,
      index: first.index + 1,
      status: "delivery_failed",
      codMillimes: 3000,
    });
    writeRow(STATUS_EVENTS, "handed", {
      id: "handed",
      subjectType: "parcel",
      subjectId: first.id,
      toStatus: "handed_over",
      occurredAt: "2026-11-04T10:00:00Z",
    });
    const link = await open(FIXTURE_RECIPIENT_TOKEN);
    expect(link.cashReceipts.map((r) => r.freightMillimes)).toEqual([8000]);
    expect(link.amountDueMillimes).toBe(3000);
  });
});

async function open(token: string, now = Date.now()): Promise<RecipientLinkView> {
  const r = await lookupRecipientLink(token, now);
  if (r.status !== "found") throw new Error("not found");
  return r.link;
}

describe("SUI-03 the mock scenarios of the link (GET)", () => {
  it("no failure: nothing to pick, nothing chosen, no position", async () => {
    const link = await open(FIXTURE_RECIPIENT_TOKEN);
    expect(link).toMatchObject({
      lastFailure: null,
      slotOffer: null,
      chosenSlot: null,
      positionSharedAtUtc: null,
    });
  });

  it("T12 a failure with an open offer: the reason, the time, the windows to pick", async () => {
    const now = Date.now();
    const link = await open(FIXTURE_FAILED_TOKEN, now);
    expect(link.lastFailure).toEqual({
      reason: "phoneUnreachable",
      atUtc: expect.any(String),
    });
    expect(now - Date.parse(link.lastFailure!.atUtc)).toBeGreaterThan(0);
    expect(link.slotOffer!.windows.length).toBeGreaterThan(0);
    expect(Date.parse(link.slotOffer!.answerByUtc)).toBeGreaterThan(now);
    expect(link.chosenSlot).toBeNull();
  });

  it("T12 a chosen slot shows with its time, and the offer is still open", async () => {
    const link = await open(FIXTURE_CHOSEN_TOKEN);
    expect(link.chosenSlot).toEqual({
      startUtc: expect.any(String),
      endUtc: expect.any(String),
      chosenAtUtc: expect.any(String),
    });
    expect(link.slotOffer).not.toBeNull();
  });

  it("an offer closes 24 h after the failure: the page shows the failure and nothing to pick", async () => {
    const failed = await open(FIXTURE_FAILED_TOKEN);
    const later = Date.parse(failed.slotOffer!.answerByUtc) + 1;
    const link = await open(FIXTURE_FAILED_TOKEN, later);
    expect(link.slotOffer).toBeNull();
    expect(link.lastFailure).not.toBeNull();
  });
});

describe("SUI-03 updateRecipientLink (mock of PATCH /v1/recipient-links/:token)", () => {
  it("T12 picks one of the offered windows, then a re-pick replaces it", async () => {
    const now = Date.now();
    const link = await open(FIXTURE_FAILED_TOKEN, now);
    const [a, b] = link.slotOffer!.windows;
    const r = await updateRecipientLink(FIXTURE_FAILED_TOKEN, { slot: a! }, now);
    expect(r).toMatchObject({ status: "found", link: { chosenSlot: { startUtc: a!.startUtc } } });
    const again = await updateRecipientLink(FIXTURE_FAILED_TOKEN, { slot: b! }, now + 1000);
    expect(again).toMatchObject({
      status: "found",
      link: { chosenSlot: { startUtc: b!.startUtc } },
    });
    // the replay of the stored window changes nothing, even with a later time
    const replay = await updateRecipientLink(FIXTURE_FAILED_TOKEN, { slot: b! }, now + 5000);
    if (replay.status !== "found") throw new Error("replay");
    expect(replay.link.chosenSlot!.chosenAtUtc).toBe(new Date(now + 1000).toISOString());
  });

  it("T12 refuses a window that is not offered, and one when nothing is offered, writing nothing", async () => {
    const now = Date.now();
    const bad = { startUtc: "2026-01-01T08:00:00.000Z", endUtc: "2026-01-01T10:00:00.000Z" };
    expect(
      await updateRecipientLink(FIXTURE_FAILED_TOKEN, { locale: "ar", slot: bad }, now),
    ).toEqual({
      status: "refused",
      reason: "slotInvalid",
    });
    expect((await open(FIXTURE_FAILED_TOKEN, now)).locale).toBe("fr"); // all or nothing
    expect(await updateRecipientLink(FIXTURE_RECIPIENT_TOKEN, { slot: bad }, now)).toEqual({
      status: "refused",
      reason: "slotNotOffered",
    });
  });

  it("T50 the language changes the link and keeps the tracking number, the code and the amount", async () => {
    const before = await open(FIXTURE_RECIPIENT_TOKEN);
    const r = await updateRecipientLink(FIXTURE_RECIPIENT_TOKEN, { locale: "ar" });
    if (r.status !== "found") throw new Error("not found");
    expect(r.link.locale).toBe("ar");
    expect(r.link.trackingNumber).toBe(before.trackingNumber);
    expect(r.link.parcels).toEqual(before.parcels);
    expect(r.link.amountDueMillimes).toBe(before.amountDueMillimes);
  });

  it("D2 shares a position (only its time comes back) and corrects the landmark; both can be cleared or replaced", async () => {
    const now = Date.now();
    const r = await updateRecipientLink(
      FIXTURE_RECIPIENT_TOKEN,
      { position: { lat: 36.8, lng: 10.18, accuracyM: 12 }, landmark: "Porte verte" },
      now,
    );
    if (r.status !== "found") throw new Error("not found");
    expect(r.link.landmark).toBe("Porte verte");
    expect(r.link.positionSharedAtUtc).toBe(new Date(now).toISOString());
    // The times are blanked first: at 02:52:36.896 the answer holds "36.8" without any latitude.
    const answer = JSON.stringify(r.link).replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "");
    expect(answer).not.toContain("36.8");
    const cleared = await updateRecipientLink(FIXTURE_RECIPIENT_TOKEN, { landmark: "" });
    if (cleared.status !== "found") throw new Error("not found");
    expect(cleared.link.landmark).toBeNull();
  });

  it("an ended order refuses landmark, position and slot with orderEnded, but the language still changes", async () => {
    const position = { lat: 36.8, lng: 10.18, accuracyM: 12 };
    expect(await updateRecipientLink(FIXTURE_ENDED_TOKEN, { landmark: "x" })).toEqual({
      status: "refused",
      reason: "orderEnded",
    });
    expect(await updateRecipientLink(FIXTURE_ENDED_TOKEN, { position, locale: "en" })).toEqual({
      status: "refused",
      reason: "orderEnded",
    });
    expect((await open(FIXTURE_ENDED_TOKEN)).locale).toBe("fr");
    const ok = await updateRecipientLink(FIXTURE_ENDED_TOKEN, { locale: "en" });
    expect(ok).toMatchObject({ status: "found", link: { locale: "en" } });
  });

  it("an empty body, a bad value and an unknown token", async () => {
    expect(await updateRecipientLink(FIXTURE_RECIPIENT_TOKEN, {})).toEqual({
      status: "refused",
      reason: "invalid",
    });
    expect(
      await updateRecipientLink(FIXTURE_RECIPIENT_TOKEN, {
        position: { lat: 120, lng: 0, accuracyM: 1 },
      }),
    ).toEqual({ status: "refused", reason: "invalid" });
    expect(await updateRecipientLink("AAAAAAAAAAAAAAAAAAAAAA", { locale: "en" })).toEqual({
      status: "not-found",
    });
  });
});
