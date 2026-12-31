/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it } from "vitest";
import { ApiError } from "../../http/errors.ts";
import type { Actor } from "../../http/session.ts";
import { OrderImportsService } from "./imports.service.ts";

const actor = { role: "merchant", userId: "u-1", accountId: "c-1" } as unknown as Actor;
const fields = {} as never;

describe("MER5 review S2: the per-user cap of imports", () => {
  it("answers 429 with Retry-After before the file is read", async () => {
    let read = false;
    const service = new OrderImportsService({
      port: {
        sender: async () => {
          read = true;
          return null;
        },
      } as never,
      orders: {} as never,
      pricing: {} as never,
      limit: async () => ({ allowed: false, retryAfterMs: 1500 }),
    });
    const error = await service.create(actor, fields, [], "scope").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe("TOO_MANY_ATTEMPTS");
    expect((error as ApiError).retryAfterSeconds).toBe(2);
    expect(read).toBe(false);
  });

  it("lets the import through under the cap (then the file rules apply: no file is 400 `required`)", async () => {
    const service = new OrderImportsService({
      port: {} as never,
      orders: {} as never,
      pricing: {} as never,
      limit: async () => ({ allowed: true, retryAfterMs: 0 }),
    });
    const error = await service.create(actor, fields, [], "scope").catch((e: unknown) => e);
    expect((error as ApiError).code).toBe("VALIDATION_FAILED");
  });
});

describe("T38 ADM4: a retry after a crash keeps the surcharges its first orders paid", () => {
  const NIGHT = { code: "night" as const, millimes: 700, ceiling_millimes: 700 };
  const RAIN = { code: "rain" as const, millimes: 900, ceiling_millimes: 900 };
  const file = Buffer.from(
    "Nom;Téléphone;Adresse;Ville;Contenu;Poids_kg;Cod_tnd;Repère;Instructions\r\nSami Test;20999101;1 Rue Test;alpha;Livres;1;;;",
    "utf8",
  );
  const upload = { name: "c.csv", size: file.length, bytes: file, sha256: "a".repeat(64) };

  it.each([
    ["nothing was created", false, [RAIN]],
    ["a line was created", true, [NIGHT]],
  ])("T38: when %s", async (_, createdBefore, expected) => {
    const start = new Date(Date.now() + 86_400_000).toISOString();
    let recorded: unknown;
    const service = new OrderImportsService({
      port: {
        sender: async () => ({
          active: true,
          suspended: false,
          phone: "+21620999000",
          companyName: "Test",
        }),
        pickupPin: async () => null,
        credit: async () => null,
        surchargesOfOrders: async (_a: unknown, ids: string[], at: string) =>
          ids.join() === "o1" && at === start ? [NIGHT] : null,
        feesOfOrders: async () => null,
        alreadyOrdered: async () => [],
        record: async (_a: unknown, report: { surcharges: unknown }) => {
          recorded = report.surcharges;
        },
        read: async () => ({}),
      } as never,
      orders: {
        findCreated: async () =>
          createdBefore ? { id: "o1", tracking_number: "T", total_millimes: 1 } : null,
      } as never,
      pricing: {
        listServices: async () => ({
          zones: [{ id: "z", name: "Autre", name_ar: "Autre", name_en: "Autre" }],
        }),
        surchargesFor: async (at: string) => (at === start ? [RAIN] : []),
        announcedFees: async () => ({
          retry_fee_millimes: 0,
          return_fee_millimes: 0,
          travel_fee_millimes: 0,
        }),
      } as never,
    });
    await service.create(
      actor,
      {
        service: "standard",
        parcel_type: "small",
        payment_mode: "cashPickup",
        pickup_address: "12 Rue Test",
        pickup_zone_id: "z",
        pickup_start_at: start,
        pickup_end_at: new Date(Date.parse(start) + 3_600_000).toISOString(),
      } as never,
      [upload as never],
      "scope",
    );
    expect(recorded).toEqual(expected);
  });
});

describe("R805 BOR8: the import of a suspended company", () => {
  it.each(["true", "false"])(
    "R805: dry_run %s is 422 accountSuspended on `account`",
    async (dry) => {
      const start = new Date(Date.now() + 86_400_000).toISOString();
      const file = Buffer.from(
        "Nom;Téléphone;Adresse;Ville;Contenu;Poids_kg;Cod_tnd;Repère;Instructions\r\nSami Test;20999101;1 Rue Test;alpha;Livres;1;;;",
        "utf8",
      );
      const service = new OrderImportsService({
        port: {
          sender: async () => ({
            active: true,
            suspended: true,
            phone: "+21620999000",
            companyName: "Test",
          }),
          read: async () => null,
        } as never,
        orders: { findCreated: async () => null } as never,
        pricing: { listServices: async () => ({ zones: [{ id: "z" }] }) } as never,
      });
      const error = await service
        .create(
          actor,
          {
            service: "standard",
            parcel_type: "small",
            payment_mode: "cashPickup",
            pickup_address: "12 Rue Test",
            pickup_zone_id: "z",
            pickup_start_at: start,
            pickup_end_at: new Date(Date.parse(start) + 3_600_000).toISOString(),
            dry_run: dry,
          } as never,
          [{ name: "c.csv", size: file.length, bytes: file, sha256: "a".repeat(64) } as never],
          "scope",
        )
        .catch((e: unknown) => e);
      expect((error as ApiError).fields).toEqual([{ name: "account", reason: "accountSuspended" }]);
    },
  );
});

describe("RA13 R504 R505: the fees a file announces and keeps", () => {
  const OLD = { retry_fee_millimes: 100, return_fee_millimes: 200, travel_fee_millimes: 300 };
  const NEW = { retry_fee_millimes: 111, return_fee_millimes: 222, travel_fee_millimes: 300 };
  const file = Buffer.from(
    "Nom;Téléphone;Adresse;Ville;Contenu;Poids_kg;Cod_tnd;Repère;Instructions\r\nSami Test;20999101;1 Rue Test;Autre;Livres;1;;;\r\nNour Test;20999102;2 Rue Test;Autre;Livres;1;;;",
    "utf8",
  );
  const upload = { name: "c.csv", size: file.length, bytes: file, sha256: "a".repeat(64) };

  /** Line 2 has an order already when `made`; every quote made now carries NEW. */
  const run = (made: boolean, over: Record<string, unknown> = {}) => {
    const start = new Date(Date.now() + 86_400_000).toISOString();
    const seen: { report?: any; creates: number } = { creates: 0 };
    let asked = 0;
    const service = new OrderImportsService({
      port: {
        sender: async () => ({
          active: true,
          suspended: false,
          phone: "+21620999000",
          companyName: "Test",
        }),
        pickupPin: async () => null,
        surchargesOfOrders: async () => [],
        feesOfOrders: async (_a: unknown, ids: string[]) => (ids.join() === "o1" ? OLD : null),
        alreadyOrdered: async () => [],
        record: async (_a: unknown, report: unknown) => {
          seen.report = report;
        },
        read: async () => ({}),
      } as never,
      orders: {
        findCreated: async () =>
          made && asked++ === 0 ? { id: "o1", tracking_number: "T", total_millimes: 10 } : null,
        check: async () => {},
        create: async () => {
          seen.creates += 1;
          return { id: "o2", tracking_number: "U", total_millimes: 10 };
        },
      } as never,
      pricing: {
        listServices: async () => ({
          zones: [{ id: "z", name: "Autre", name_ar: "Autre", name_en: "Autre" }],
        }),
        surchargesFor: async () => [],
        announcedFees: async () => OLD,
        quote: async () => ({ id: "q", total_millimes: 10, announced_fees: NEW }),
      } as never,
    });
    const done = service.create(
      actor,
      {
        service: "standard",
        parcel_type: "small",
        payment_mode: "cashPickup",
        pickup_address: "12 Rue Test",
        pickup_zone_id: "z",
        pickup_start_at: start,
        pickup_end_at: new Date(Date.parse(start) + 3_600_000).toISOString(),
        ...over,
      } as never,
      [upload as never],
      "scope",
    );
    return { done, seen };
  };

  it("RA13 R504 R505: a retry after a crash keeps the first orders' fees and refuses the rest once", async () => {
    const { done, seen } = run(true, {
      accepted_total_millimes: 999,
      accepted_retry_fee_millimes: 100,
      accepted_return_fee_millimes: 200,
      accepted_travel_fee_millimes: 300,
    });
    await done;
    expect(seen.report.fees).toEqual(OLD);
    expect(seen.creates).toBe(0);
    expect(seen.report.lines.map((l: any) => [l.status, l.errors])).toEqual([
      ["created", []],
      ["refused", [{ name: "order", reason: "quoteChanged" }]],
    ]);
  });

  it("RA13 R504 R505: a fee approved while the file is priced refuses it, with no accepted field sent", async () => {
    const { done, seen } = run(false);
    const error = (await done.catch((e: unknown) => e)) as ApiError;
    expect(error.fields).toEqual([
      { name: "accepted_retry_fee_millimes", reason: "quoteChanged" },
      { name: "accepted_return_fee_millimes", reason: "quoteChanged" },
    ]);
    expect(seen.creates).toBe(0);
    expect(seen.report).toBeUndefined();
  });

  it("RA13 R504 R505: the dry run ignores the accepted fields and never refuses for fees", async () => {
    const { done, seen } = run(false, { dry_run: "true", accepted_retry_fee_millimes: 5 });
    await done;
    expect(seen.report.fees).toEqual(OLD);
    expect(seen.report.lines.map((l: any) => l.status)).toEqual(["valid", "valid"]);
  });
});

describe("R202 GH-438: a rerun of an import whose report is already recorded", () => {
  const file = Buffer.from(
    "Nom;Téléphone;Adresse;Ville;Contenu;Poids_kg;Cod_tnd;Repère;Instructions\r\nSami Test;20999101;1 Rue Test;alpha;Livres;1;;;",
    "utf8",
  );
  const upload = { name: "c.csv", size: file.length, bytes: file, sha256: "a".repeat(64) };

  it("R202: answers that report and makes no order, also for a line that could pass now", async () => {
    const now = new Date("2026-12-10T09:00:00Z");
    const report = { id: "r", created_at: "2026-12-10T08:00:00.000Z" };
    let ordersAsked = 0;
    const service = new OrderImportsService({
      now: () => now,
      port: {
        sender: async () => ({ active: true, suspended: false, phone: "+21620999000" }),
        read: async () => report,
      } as never,
      orders: {
        findCreated: async () => {
          ordersAsked += 1;
          return null;
        },
        create: async () => {
          ordersAsked += 1;
          return {};
        },
      } as never,
      pricing: { listServices: async () => ({ zones: [{ id: "z" }] }) } as never,
    });
    const answer = await service.create(
      actor,
      {
        service: "standard",
        parcel_type: "small",
        payment_mode: "cashPickup",
        pickup_address: "12 Rue Test",
        pickup_zone_id: "z",
        pickup_start_at: "2026-12-11T09:00:00Z",
        pickup_end_at: "2026-12-11T10:00:00Z",
      } as never,
      [upload as never],
      "scope",
    );
    expect(answer).toBe(report);
    expect(ordersAsked).toBe(0);
  });
});
