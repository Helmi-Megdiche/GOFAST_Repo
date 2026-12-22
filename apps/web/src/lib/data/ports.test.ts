import { describe, expect, it } from "vitest";
import {
  addressBookPort,
  claimsPort,
  contactPort,
  homePort,
  ordersPort,
  pricingPort,
  profilePort,
} from "./index";
import { createMockOrders, createMockPricing } from "./mock-adapters";
import { createApiOrders } from "../api/orders";
import { createApiPricing } from "../api/pricing";
import { createApiClient } from "../api/client";
import type { OrdersPort, PricingPort } from "./ports";

describe("adapter selection and the shared interface (#20)", () => {
  it("defaults to the mock for every domain", () => {
    expect(ordersPort("").kind).toBe("mock");
    expect(ordersPort(undefined).kind).toBe("mock");
    expect(pricingPort("").kind).toBe("mock");
  });

  it("pricing alone leaves orders on the mock, and auth with orders leaves pricing on the mock", () => {
    expect(ordersPort("").kind).toBe("mock");
    expect(pricingPort("").kind).toBe("mock");
  });

  it("orders on the flag selects the api adapter; an unknown name fails", () => {
    expect(ordersPort("auth,orders,pricing").kind).toBe("api");
    expect(pricingPort("auth,orders,pricing").kind).toBe("api");
    expect(() => ordersPort("order")).toThrow(/order/);
  });

  it("both adapters satisfy one interface type", () => {
    const api = createApiClient({ baseUrl: "http://web.test" });
    const orders: OrdersPort[] = [createMockOrders(), createApiOrders(api)];
    const pricing: PricingPort[] = [createMockPricing(), createApiPricing(api)];
    expect(orders).toHaveLength(2);
    expect(pricing).toHaveLength(2);
  });
});

describe("homePort and the account flag (GH-149)", () => {
  it("is the mock unless account is on the flag", () => {
    expect(homePort("").kind).toBe("mock");
    expect(homePort("auth,orders,pricing").kind).toBe("mock");
    expect(homePort("auth,orders,pricing,account").kind).toBe("api");
  });
});

describe("profilePort and the account flag (20-d)", () => {
  it("is the mock unless account is on the flag", () => {
    expect(profilePort("").kind).toBe("mock");
    expect(profilePort("auth,orders,pricing").kind).toBe("mock");
    expect(profilePort("auth,orders,pricing,account").kind).toBe("api");
  });

  it("the api adapter offers nothing it has no route for; the mock offers everything", () => {
    const api = profilePort("auth,orders,pricing,account");
    for (const flag of [api.googleAvailable, api.invoicesAvailable]) {
      expect(flag).toBe(false);
    }
    // ESP-01 (CLX3): the e-mail has its routes (/v1/me/email-checks, PUT /v1/me/email).
    expect(api.emailAvailable).toBe(true);
    // ESP-06 (GH-33): the claims are on the API (/v1/tickets); the invoices stay hidden.
    expect(api.claimsAvailable).toBe(true);
    // 20-e: the address book is on the API (8 routes under /v1/me). GH-160: DELETE /v1/me closes the account.
    expect(api.addressBookAvailable).toBe(true);
    expect(api.closeAvailable).toBe(true);
    const mock = profilePort("");
    expect(mock.addressBookAvailable && mock.invoicesAvailable && mock.claimsAvailable).toBe(true);
    expect(mock.closeAvailable).toBe(true);
  });
});

describe("claimsPort and the account flag (ESP-06)", () => {
  it("is the mock unless account is on the flag", () => {
    expect(claimsPort("").kind).toBe("mock");
    expect(claimsPort("auth,orders,pricing").kind).toBe("mock");
    expect(claimsPort("auth,orders,pricing,account").kind).toBe("api");
  });

  it("the mock offers attachments, the api L1 contract has none (RV-28)", () => {
    expect(claimsPort("").attachmentsAvailable).toBe(true);
    expect(claimsPort("").messageProblem("x".repeat(5000))).toBeNull();
    expect(claimsPort("auth,orders,pricing,account").attachmentsAvailable).toBe(false);
  });
});

describe("addressBookPort and the account flag (20-e)", () => {
  it("is the mock unless account is on the flag", () => {
    expect(addressBookPort("").kind).toBe("mock");
    expect(addressBookPort("auth,orders,pricing").kind).toBe("mock");
    expect(addressBookPort("auth,orders,pricing,account").kind).toBe("api");
  });
});

describe("packagingPriced (#20)", () => {
  it("the mock serves the example table", () => {
    const mock = createMockPricing();
    expect(typeof mock.packagingPriced("express", "small")).toBe("boolean");
  });
});

describe("contactPort follows the orders flag (FE-06, GH-33)", () => {
  it("is the mock unless orders is on the flag, so the deployed set (auth,orders,pricing,account) uses the api", () => {
    expect(contactPort("").kind).toBe("mock");
    expect(contactPort(undefined).kind).toBe("mock");
    expect(contactPort("auth,orders,pricing").kind).toBe("api");
    expect(contactPort("auth,orders,pricing,account").kind).toBe("api");
    expect(() => contactPort("contact")).toThrow(/contact/);
  });
});
