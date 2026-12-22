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
        credit: async () => null,
        surchargesOfOrders: async (_a: unknown, ids: string[], at: string) =>
          ids.join() === "o1" && at === start ? [NIGHT] : null,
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
