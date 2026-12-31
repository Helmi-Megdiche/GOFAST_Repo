import { readFileSync } from "node:fs";
import type { FastifyRequest } from "fastify";
import { describe, expect, it, vi } from "vitest";
import { ApiError } from "../../http/errors.ts";
import { scopeOf } from "../../http/idempotency.ts";
import type { Actor } from "../../http/session.ts";
import { loadOperations } from "../../http/spec.ts";
import { PROVISIONAL } from "../../provisional.ts";
import { ApiKeysService } from "./api-keys.service.ts";
import { ApiKeyResolver, apiKeyHash } from "./partner-keys.ts";
import {
  type PartnerOrderIn,
  PartnerOrdersService,
  partnerField,
} from "./partner-orders.service.ts";
import { brandText } from "@fastgo/i18n/brand";

const PARTNER_OPERATIONS = [
  "answerPartnerWeightPrice",
  "createPartnerOrder",
  "createPartnerWebhook",
  "deletePartnerWebhook",
  "getPartnerOrder",
  "listPartnerOrders",
  "listPartnerWebhooks",
];
const KEY = `fg_live_${"a1".repeat(32)}`;

describe("PRO-07 the contract's partnerKey scheme", () => {
  // Read outside the test: on a loaded runner the whole contract can take more than the 5 s of a test.
  const operations = loadOperations();
  it("PRO-07: marks the partner routes and no other", () => {
    const marked = [...operations.values()].filter((o) => o.partnerKey);
    expect(marked.map((o) => o.operationId).sort()).toEqual(PARTNER_OPERATIONS);
  });
});

describe("RV-07 the limits written in the texts", () => {
  it.each(["fr", "ar", "en"])("PRO-07: %s gives the values the server applies", (locale) => {
    const file = new URL(
      `../../../../../packages/i18n/src/messages/${locale}.json`,
      import.meta.url,
    );
    const { apiDocs, apiKeys } = JSON.parse(brandText(readFileSync(file, "utf8")));
    const numbers = (text: string) =>
      (text.replace(/<[^>]*>/g, "").match(/\d+/g) ?? []).map(Number);
    const P = PROVISIONAL;
    expect(numbers(apiDocs.limits.rate)).toContain(P.partnerRequests.limit);
    expect(P.partnerRequests.windowMs).toBe(60_000);
    expect(numbers(apiDocs.limits.wrongKeys)).toEqual(
      expect.arrayContaining([P.partnerMisses.limit, P.partnerMisses.windowMs / 60_000]),
    );
    expect(numbers(apiDocs.limits.keys)).toEqual([P.apiKeysPerCompany]);
    expect(numbers(apiKeys.tooMany)).toEqual([P.apiKeysPerCompany]);
    expect(numbers(apiDocs.limits.test)).toEqual([P.testOrderDays]);
    expect(numbers(apiDocs.modes.test)).toEqual(
      expect.arrayContaining([P.testOrderDays, P.testOrdersKept]),
    );
  });
});

const request = (mode?: "live" | "test") =>
  ({
    operation: { operationId: "createPartnerOrder", replay: "key", method: "POST", path: "/p" },
    headers: { "idempotency-key": "k1" },
    actor: { userId: "u", accountId: "c", role: "merchant", apiKeyMode: mode },
  }) as unknown as FastifyRequest;

describe("PRO-07 EX13 the idempotency scope", () => {
  it("PRO-07: a test key never meets a live key, and the company stays first", () => {
    expect(scopeOf(request("live"))).toBe("c|POST /p|k1");
    expect(scopeOf(request("test"))).toBe("c|POST /p|test|k1");
  });
});

const resolver = (
  over: { holder?: boolean; allowed?: boolean; mode?: "live" | "test"; approved?: boolean } = {},
) => {
  const port = {
    holderOf: vi.fn(async () =>
      (over.holder ?? true)
        ? { companyId: "c", accountId: "u", mode: over.mode ?? ("test" as const) }
        : null,
    ),
    contractApproved: vi.fn(async () => over.approved ?? false),
  };
  const limiter = {
    hit: vi.fn(async () => ({ allowed: over.allowed ?? true, count: 1, retryAfterMs: 2500 })),
  };
  const keys = { mac: (_: string, v: string) => `mac(${v.length})` };
  return { port, limiter, keys, subject: new ApiKeyResolver({ port, limiter, keys }) };
};

describe("PRO-07 EX13 the key of a partner request", () => {
  it("PRO-07: asks the database for the hash only, and answers the company's merchant", async () => {
    const r = resolver();
    await expect(r.subject.resolve(`Bearer ${KEY}`, "10.0.0.1")).resolves.toEqual({
      userId: "u",
      accountId: "c",
      role: "merchant",
      apiKeyMode: "test",
    });
    expect(r.port.holderOf).toHaveBeenCalledWith(apiKeyHash(KEY), expect.any(Date));
    expect(JSON.stringify([r.port.holderOf.mock.calls, r.limiter.hit.mock.calls])).not.toContain(
      KEY.slice(8),
    );
  });

  it("SEC3 R104 PRO-07: a live key works only while the company has an approved contract", async () => {
    const live = resolver({ mode: "live", approved: true });
    await expect(live.subject.resolve(`Bearer ${KEY}`, "ip")).resolves.toMatchObject({
      apiKeyMode: "live",
    });
    await expect(
      resolver({ mode: "live" }).subject.resolve(`Bearer ${KEY}`, "ip"),
    ).rejects.toMatchObject({
      code: "RULE_REFUSED",
      fields: [{ name: "account", reason: "contractRequired" }],
    });
    const test = resolver();
    await expect(test.subject.resolve(`Bearer ${KEY}`, "ip")).resolves.toMatchObject({
      apiKeyMode: "test",
    });
    expect(test.port.contractApproved).not.toHaveBeenCalled();
  });

  it("PRO-07: no header is not counted; a malformed one is counted and never looked up", async () => {
    const r = resolver();
    await expect(r.subject.resolve(undefined, "ip")).resolves.toBeNull();
    expect(r.limiter.hit).not.toHaveBeenCalled();
    for (const header of [KEY, `Bearer ${KEY} `, `Bearer${KEY}`, `Bearer ${KEY}0`, "Basic x"])
      await expect(r.subject.resolve(header, "ip")).resolves.toBeNull();
    expect(r.port.holderOf).not.toHaveBeenCalled();
    expect(r.limiter.hit).toHaveBeenCalledTimes(5);
  });

  it("PRO-07: the case of the scheme name does not matter (RFC 9110)", async () => {
    const r = resolver();
    await expect(r.subject.resolve(`bearer ${KEY}`, "ip")).resolves.toMatchObject({
      accountId: "c",
    });
    expect(r.port.holderOf).toHaveBeenCalledWith(apiKeyHash(KEY), expect.any(Date));
  });

  it("PRO-07: after too many wrong keys, the next wrong one is 429", async () => {
    const r = resolver({ holder: false, allowed: false });
    await expect(r.subject.resolve(`Bearer ${KEY}`, "ip")).rejects.toMatchObject({
      code: "TOO_MANY_ATTEMPTS",
      retryAfterSeconds: 3,
    });
    expect(r.limiter.hit).toHaveBeenCalledWith(
      expect.stringContaining("partner-miss"),
      PROVISIONAL.partnerMisses.limit,
      PROVISIONAL.partnerMisses.windowMs,
    );
  });

  it("SEC1 PRO-07: wrong keys count by the /64 network of an IPv6 address", async () => {
    const r = resolver({ holder: false });
    const mac = vi.spyOn(r.keys, "mac");
    await r.subject.resolve(`Bearer ${KEY}`, "2001:db8:1:2::1");
    await r.subject.resolve(`Bearer ${KEY}`, "2001:db8:1:2:3::4");
    expect(mac.mock.calls).toEqual([
      ["partner-miss", "2001:db8:1:2::/64"],
      ["partner-miss", "2001:db8:1:2::/64"],
    ]);
  });

  it("PRO-07: above the requests of a minute, 429", async () => {
    const r = resolver({ allowed: false });
    await expect(r.subject.resolve(`Bearer ${KEY}`, "ip")).rejects.toMatchObject({
      code: "TOO_MANY_ATTEMPTS",
      retryAfterSeconds: 3,
    });
  });
});

describe("PRO-07 the names of the refused fields", () => {
  it.each([
    ["departure", "pickup.city"],
    ["arrival", "recipient.city"],
    ["parcels", "parcels"],
    ["parcel.parcels", "parcels"],
    ["parcel.parcels.0.weight_g", "parcels.0.weight_g"],
    ["parcels.1.weight_g", "parcels.1.weight_g"],
    ["parcel.cod_millimes", "parcels"],
    ["parcel.cod_millimes.2", "parcels.2.cod_millimes"],
    ["parcel.content", "content"],
    ["sender.address.text", "pickup.address"],
    ["sender.address.landmark", "pickup.landmark"],
    ["sender.slot", "pickup.start_at"],
    ["pickup_start_at", "pickup.start_at"],
    ["recipient.address.text", "recipient.address"],
    ["recipient.address.landmark", "recipient.landmark"],
    ["recipient.name", "recipient.name"],
    ["payment_mode", "payment_mode"],
    ["account", "account"],
  ])("PRO-07: %s is said as %s", (name, to) => {
    expect(partnerField({ name, reason: "r" })).toEqual({ name: to, reason: "r" });
  });

  it.each(["sender.phone", "phone_check_id"])("PRO-07: %s is the unverified phone", (name) => {
    expect(partnerField({ name, reason: "phoneRequired" })).toEqual({
      name: "account",
      reason: "phoneNotVerified",
    });
  });
});

const ORDER = {
  id: "o1",
  tracking_number: "GF-1",
  status: "received",
  service: "standard",
  payment_mode: "cashPickup",
  total_millimes: 7000,
  cod_total_millimes: 0,
  recipient: { name: "Sami Test" },
  created_at: "2026-12-24T10:00:00.000Z",
  eta_at: null,
  parcels: [],
};
// without the fields the guard fills with their defaults
const BODY = {
  service: "standard" as const,
  parcel_type: "small" as const,
  parcels: [{ weight_g: 1000 }],
  content: "Livres",
  payment_mode: "cashPickup" as const,
  pickup: {
    address: "1 Rue Test",
    city: "Alpha",
    start_at: "2026-12-26T08:00:00.000Z",
    end_at: "2026-12-26T10:00:00.000Z",
  },
  recipient: { name: "Sami Test", phone: "+21620999101", address: "2 Rue Test", city: "Alpha" },
} as unknown as PartnerOrderIn;
const actor = (apiKeyMode?: "live" | "test"): Actor => ({
  userId: "u",
  accountId: "c",
  role: "merchant",
  apiKeyMode,
});

const service = (create: () => Promise<never>, approved = true) => {
  let made = false;
  const orders = {
    check: vi.fn(),
    create: vi.fn(async () => {
      made = true;
      return create();
    }),
    findCreated: vi.fn(async () => (made ? (ORDER as never) : null)),
    list: vi.fn(),
    get: vi.fn(),
    answerWeightPrice: vi.fn(),
  };
  const subject = new PartnerOrdersService({
    senders: {
      pickupPin: async () => null,
      sender: async () => ({
        active: true,
        suspended: false,
        phone: "+21620000000",
        companyName: "Boutique Fictive",
      }),
    },
    orders,
    pricing: {
      quote: async () => ({ id: "q", total_millimes: 7000, announced_fees: {} }) as never,
      listServices: async () =>
        ({ zones: [{ id: "z", name: "Alpha", name_ar: "ألفا", name_en: "Alpha" }] }) as never,
    },
    tests: { byScope: vi.fn(), get: vi.fn(), record: vi.fn(), list: vi.fn() },
    contractApproved: async () => approved,
    announced: async (_, ids) =>
      new Map(
        ids.map((id) => [id, { surcharges: [], announced_fees: {} as never, reference: null }]),
      ),
  });
  return { subject, orders };
};

describe("PRO-07 EX13 a partner order", () => {
  it("PRO-07: the same call that ran twice (a lost lease) answers the order made, not KEY_REUSED", async () => {
    // the other run made the order with its own quote: the order service sees another body on the scope
    const s = service(async () => {
      throw new ApiError("KEY_REUSED");
    });
    await expect(s.subject.create(actor("live"), BODY, "scope")).resolves.toMatchObject({
      id: "o1",
      test: false,
    });
  });

  it("SEC3 R104: with no approved contract a live order is refused, whoever brings it, and nothing is made", async () => {
    const s = service(async () => undefined as never, false);
    // no order was made with this call before
    s.orders.findCreated.mockResolvedValue(null as never);
    await expect(s.subject.create(actor("live"), BODY, "scope")).rejects.toMatchObject({
      code: "RULE_REFUSED",
      fields: [{ name: "account", reason: "contractRequired" }],
    });
    expect(s.orders.create).not.toHaveBeenCalled();
  });

  it("EX13: an actor with no key mode (a session) makes nothing", async () => {
    const s = service(async () => undefined as never);
    await expect(s.subject.create(actor(), BODY, "scope")).rejects.toMatchObject({
      code: "ACCESS_DENIED",
    });
    expect(s.orders.create).not.toHaveBeenCalled();
  });
});

describe("PRO-07 a new key", () => {
  it.each(["   ", "a\u0000b"])("PRO-07: the name %j is a 400 and no key is made", async (name) => {
    const create = vi.fn();
    const keys = new ApiKeysService({ port: { create, list: vi.fn(), revoke: vi.fn() } });
    await expect(keys.create(actor(), { name, mode: "test" })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      fields: [{ name: "name", reason: "invalid" }],
    });
    expect(create).not.toHaveBeenCalled();
  });
});
