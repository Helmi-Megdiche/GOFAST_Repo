import { beforeEach, describe, expect, it } from "vitest";
import { RECIPIENT_LINK_AFTER_DELIVERY_MS } from "@fastgo/domain";
import { useMemoryStorage } from "../storage";
import { readTable, writeRow } from "./mock-db";
import { ACCOUNT_ORDERS, PARCELS, RECIPIENT_LINKS, type AccountOrder } from "./order-model";
import { FIXTURE_RECIPIENT_TOKEN } from "./fixtures/tracking";
import {
  expireRecipientLink,
  lookupRecipientLink,
  mintRecipientLink,
  mintRecipientToken,
} from "./recipient-links";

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
    expect(r.link.parcels).toEqual([{ position: 1, status: "in_transit", deliveryCode: "4827" }]);
    expect(Object.keys(r.link).sort()).toEqual(
      [
        "address",
        "amountDueMillimes",
        "etaUtc",
        "history",
        "instructions",
        "landmark",
        "locale",
        "parcels",
        "senderName",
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
    expect(returning.amountDueMillimes).toBe(8000);
    expect(returning.parcels[0]!.deliveryCode).toBeNull();
    writeRow(PARCELS, parcels[0]!.id, { ...parcels[0]!, status: "handed_over", codMillimes: 5000 });
    writeRow(ACCOUNT_ORDERS, order.code, {
      ...order,
      status: "delivered",
      freightPayer: "recipient",
      totalMillimes: 8000,
    });
    expect((await open()).amountDueMillimes).toBe(0);
  });
});
