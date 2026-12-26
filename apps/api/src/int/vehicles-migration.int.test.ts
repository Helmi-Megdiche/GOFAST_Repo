import { randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../db/migrate.ts";
import { account } from "./cash-seed.ts";
import { startTestDb, type TestDb } from "./harness.ts";

// GES-03 (R302): 0142 on a database that already has drivers, their papers, applications and vehicle documents. All data is fake.

type Row = Record<string, unknown>;
/** A fixed time for R302, before and after. */
const AT = "2030-06-01T10:00:00Z";
let db: TestDb;
const q = async (text: string, values: unknown[] = []) =>
  (await db.superClient.query(text, values)).rows as Row[];
const one = async (text: string, values: unknown[] = []) => (await q(text, values))[0]!;

type Name = "all" | "oneDate" | "zoneOnly" | "applicant" | "documentOnly";
const drivers = {} as Record<Name, string>;
let application: string;
let zone: string;
const documents = {} as Record<"kept" | "removed" | "only" | "licence", string>;
let before: Record<string, unknown>;
let after: Record<string, unknown>;

const reasons = async () => {
  const out: Record<string, unknown> = {};
  // #679: one connection, so one query at a time.
  for (const [name, id] of Object.entries(drivers))
    out[name] = (await one("select core.driver_block_reasons($1, null, $2) as r", [id, AT])).r;
  return out;
};

async function profile(
  driver: string,
  kind: string | null,
  insurance: string | null,
  inspection: string | null,
  licence: string | null = null,
): Promise<void> {
  await q(
    `insert into core.driver_profiles (driver_id, vehicle_kind, insurance_until, inspection_until, licence_until)
     values ($1, $2, $3, $4, $5)`,
    [driver, kind, insurance, inspection, licence],
  );
}

async function document(kind: string, driver: string, removed = false): Promise<string> {
  const by = await account(db, "admin");
  const file = await one(
    `insert into core.files (storage_key, mime_type, size_bytes, sha256, scanned_at, created_at, file_name)
     values ($1, 'application/pdf', 10, $2, now(), now(), 'piece.pdf') returning id`,
    [`document/${randomUUID()}`, "a".repeat(64)],
  );
  const row = await one(
    `insert into core.documents (kind, driver_id, file_id, created_by, created_at, removed_at, removed_by)
     values ($1, $2, $3, $4, now(), case when $5 then now() end, case when $5 then $4::uuid end) returning id`,
    [kind, driver, file.id, by, removed],
  );
  return row.id as string;
}

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "fastgo-mig-"));
  for (const f of readdirSync(MIGRATIONS_DIR))
    if (f.startsWith("R__") || Number(f.slice(0, 4)) < 142)
      cpSync(join(MIGRATIONS_DIR, f), join(dir, f));
  db = await startTestDb({ migrationsDir: dir });
  for (const name of ["all", "oneDate", "zoneOnly", "applicant", "documentOnly"] as const)
    drivers[name] = await account(db, "driver");
  zone = (
    await one(
      "insert into core.zones (name, name_ar, name_en, governorate) values ('Alpha', 'ألفا', 'Alpha', 'Tunis') returning id",
    )
  ).id as string;
  for (const id of Object.values(drivers))
    await q("insert into core.driver_zones (driver_id, zone_id) values ($1, $2)", [id, zone]);

  await profile(drivers.all, "voiture", "2031-01-31", "2029-12-31", "2032-01-01");
  await profile(drivers.oneDate, null, "2031-02-28", null);
  await profile(drivers.zoneOnly, null, null, null, "2032-01-01");
  // the dates are typed, the kind only on the application
  await profile(drivers.applicant, null, "2031-03-31", "2031-04-30");
  application = (
    await one(
      `insert into core.driver_applications (reference, status, token_hash, started_at, full_name, phone_e164, vehicle_kind,
          submitted_at, decided_at, decided_by, driver_id)
       values ('CL-9001', 'accepted', $1, now(), 'Livreur Candidat', '+21620000123', 'scooter', now(), now(), $2, $3) returning id`,
      [randomUUID().replace(/-/g, "").repeat(2), await account(db, "logistics"), drivers.applicant],
    )
  ).id as string;

  documents.kept = await document("vehicle_document", drivers.all);
  documents.removed = await document("vehicle_document", drivers.all, true);
  documents.only = await document("vehicle_document", drivers.documentOnly);
  documents.licence = await document("driver_document", drivers.all);

  before = await reasons();
  await migrate(db.url("fastgo_migrator"));
  after = await reasons();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const vehicleOf = async (driver: string) =>
  (
    await q(
      `select id, name, plate, kind, application_id, retired_at, to_char(insurance_until, 'YYYY-MM-DD') as insurance,
              to_char(inspection_until, 'YYYY-MM-DD') as inspection from core.vehicles where driver_id = $1`,
      [driver],
    )
  )[0];
const made = (kind: string | null, insurance: string | null, inspection: string | null) => ({
  id: expect.any(String),
  name: null,
  plate: null,
  kind,
  application_id: null,
  retired_at: null,
  insurance,
  inspection,
});

describe("GES-03 R302 0142 on a database with drivers and their papers", () => {
  it("GES-03: a driver with a vehicle value, an accepted application or a vehicle document gets a vehicle with the same papers", async () => {
    expect(await vehicleOf(drivers.all)).toEqual(made("voiture", "2031-01-31", "2029-12-31"));
    expect(await vehicleOf(drivers.oneDate)).toEqual(made(null, "2031-02-28", null));
    expect(await vehicleOf(drivers.zoneOnly)).toBeUndefined();
    expect(await vehicleOf(drivers.applicant)).toEqual({
      ...made("scooter", "2031-03-31", "2031-04-30"),
      application_id: application,
    });
    expect(await vehicleOf(drivers.documentOnly)).toEqual(made(null, null, null));
    expect((await one("select count(*)::int as n from core.vehicles")).n).toBe(4);
    expect(
      await q(
        "select to_char(licence_until, 'YYYY-MM-DD') as l from core.driver_profiles where driver_id = $1",
        [drivers.zoneOnly],
      ),
    ).toEqual([{ l: "2032-01-01" }]);
  });

  it("GES-03 DR31: the vehicle documents, a removed one too, point to the vehicle; the driver document is untouched", async () => {
    const link = async (id: string) =>
      one("select driver_id, vehicle_id from core.documents where id = $1", [id]);
    for (const [doc, driver] of [
      [documents.kept, drivers.all],
      [documents.removed, drivers.all],
      [documents.only, drivers.documentOnly],
    ] as const)
      expect(await link(doc)).toEqual({
        driver_id: null,
        vehicle_id: (await vehicleOf(driver))!.id,
      });
    expect(await link(documents.licence)).toEqual({ driver_id: drivers.all, vehicle_id: null });
  });

  it("T14 R302: each driver is blocked for the same reasons before and after, those with no vehicle as noVehicle (0201)", () => {
    expect(after).toEqual({
      ...before,
      zoneOnly: (before.zoneOnly as string[]).flatMap((r) =>
        r === "insuranceExpired" ? ["noVehicle"] : r === "inspectionExpired" ? [] : [r],
      ),
    });
    // the seed does tell the cases apart
    expect(before.all).toContain("inspectionExpired");
    expect(before.all).not.toContain("insuranceExpired");
    expect(before.applicant).not.toEqual(expect.arrayContaining(["insuranceExpired"]));
    expect(before.zoneOnly).toEqual(
      expect.arrayContaining(["insuranceExpired", "inspectionExpired"]),
    );
  });
});
