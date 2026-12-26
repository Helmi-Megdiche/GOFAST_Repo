import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asApp, codeOf } from "./cash-seed.ts";
import { startDelivery, type Env } from "./driver-delivery-setup.ts";

// Slice ZC8 (GES-03, screens AL20 and AL03): the driver reads their own vehicle and papers. Fake names, plates and phones.

const DAY = 86_400_000;

let h: Env;
/* eslint-disable @typescript-eslint/no-explicit-any */
type Driver = Awaited<ReturnType<Env["driver"]>>;

beforeAll(async () => {
  h = await startDelivery({ documents: true });
}, 240_000);
afterAll(async () => {
  await h?.stop();
});

const get = async (headers: Record<string, string>, url = "/v1/driver/vehicle") => {
  const r = await h.app.inject({ method: "GET", url, remoteAddress: "10.28.0.1", headers });
  return { status: r.statusCode, body: r.json() as any, text: r.body };
};
const bearer = (d: Driver) => ({ authorization: `Bearer ${d.bearer}` });
const mine = async (d: Driver) => {
  const r = await get(bearer(d));
  expect(r.status, r.text).toBe(200);
  return r.body;
};

const tunis = (ms: number) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Tunis" }).format(ms);
/** The Tunis day `n` days from the API's clock. */
const day = (n = 0) => tunis(h.clock.now + n * DAY);

type Dates = { licence?: string | null; insurance?: string | null; inspection?: string | null };
async function licence(d: Driver, until: string | null): Promise<void> {
  await h.q(
    `insert into core.driver_profiles (driver_id, licence_until) values ($1, $2)
     on conflict (driver_id) do update set licence_until = excluded.licence_until`,
    [d.id, until],
  );
}
/** A driver with a vehicle (made as superuser) and the three dates. */
async function equipped(plate: string | null, dates: Dates, kind: string | null = "moto") {
  const d = await h.driver();
  const vehicle = (
    await h.one(
      `insert into core.vehicles (driver_id, name, kind, plate, insurance_until, inspection_until, created_at)
       values ($1, $2, $3, $4, $5, $6, now()) returning id`,
      [d.id, `Interne ${randomUUID()}`, kind, plate, dates.insurance, dates.inspection],
    )
  ).id as string;
  await licence(d, dates.licence ?? null);
  return { ...d, vehicle };
}
const ok = (paper: string, n: number) => ({
  paper,
  state: "ok",
  until: day(n),
  days_left: n,
  to_renew: n <= 30,
  blocks_missions: false,
});
const missing = (paper: string) => ({
  paper,
  state: "missing",
  until: null,
  days_left: null,
  to_renew: false,
  blocks_missions: paper !== "licence",
});

describe("ZC8 GES-03 AL20: the signed-in driver's vehicle and papers", () => {
  it("ZC8 GES-03 gives a driver their own vehicle and dates only, whatever is asked", async () => {
    const d = await equipped("101 TU 1001", {
      licence: day(200),
      insurance: day(100),
      inspection: day(60),
    });
    const other = await equipped(
      "202 TU 2002",
      { licence: day(201), insurance: day(101), inspection: day(61) },
      "voiture",
    );
    const want = {
      vehicle: { kind: "moto", plate: "101 TU 1001" },
      papers: [ok("licence", 200), ok("insurance", 100), ok("inspection", 60)],
    };
    const r = await get(bearer(d));
    expect(r.status, r.text).toBe(200);
    expect(r.body).toEqual(want);
    for (const theirs of ["202 TU 2002", day(201), day(101), day(61), other.id, other.vehicle])
      expect(r.text).not.toContain(theirs);
    // Nothing the caller sends names another driver: refused, or ignored.
    for (const q of [`driver_id=${other.id}`, `id=${other.vehicle}`]) {
      const asked = await get(bearer(d), `/v1/driver/vehicle?${q}`);
      if (asked.status === 200) expect(asked.body).toEqual(want);
      else expect(asked.status).toBe(400);
    }
    expect((await get(bearer(d), `/v1/driver/vehicle/${other.vehicle}`)).status).toBe(404);
  });

  it("ZC8 GES-03 R302 a driver without a vehicle: no vehicle, insurance and inspection missing and blocking, the licence shown", async () => {
    const d = await h.driver();
    expect(await mine(d)).toEqual({
      vehicle: null,
      papers: [missing("licence"), missing("insurance"), missing("inspection")],
    });
    await licence(d, day(-1));
    expect((await mine(d)).papers[0]).toEqual({
      paper: "licence",
      state: "expired",
      until: day(-1),
      days_left: -1,
      to_renew: true,
      blocks_missions: false,
    });
  });

  it("ZC8 GES-03 a vehicle with nothing typed yet has a null kind and plate and missing papers", async () => {
    const d = await equipped(null, {}, null);
    expect(await mine(d)).toEqual({
      vehicle: { kind: null, plate: null },
      papers: [missing("licence"), missing("insurance"), missing("inspection")],
    });
  });

  it.each([
    [31, "ok", false, false],
    [30, "ok", true, false],
    [0, "ok", true, false],
    [-1, "expired", true, true],
  ])(
    "ZC8 GES-03 R302 %i days left: state %s, to renew %s, blocks %s (never the licence), as dispatch judges",
    async (n, state, renew, blocks) => {
      const d = await equipped(`${300 + n} TU 3000`, {
        licence: day(n),
        insurance: day(n),
        inspection: day(n),
      });
      const body = await mine(d);
      expect(body.papers).toEqual(
        ["licence", "insurance", "inspection"].map((paper) => ({
          paper,
          state,
          until: day(n),
          days_left: n,
          to_renew: renew,
          blocks_missions: paper !== "licence" && blocks,
        })),
      );
      await agrees(d, body);
    },
  );

  it("ZC8 GES-03 R302 the day is the Tunis day of the API's clock: 23:30 UTC is already tomorrow", async () => {
    const before = h.clock.now;
    try {
      // 40 days ahead, so that neither the database's now() nor the machine's date can answer (RV-08).
      const utc = new Date(before + 40 * DAY).toISOString().slice(0, 10);
      h.clock.now = Date.parse(`${utc}T23:30:00Z`);
      const tomorrow = day();
      expect(tomorrow > utc).toBe(true);
      const d = await equipped("404 TU 4004", {
        licence: tomorrow,
        insurance: utc,
        inspection: tomorrow,
      });
      const body = await mine(d);
      expect(body.papers).toEqual([
        ok("licence", 0),
        {
          paper: "insurance",
          state: "expired",
          until: utc,
          days_left: -1,
          to_renew: true,
          blocks_missions: true,
        },
        ok("inspection", 0),
      ]);
      await agrees(d, body);
    } finally {
      h.clock.now = before;
    }
  });

  it("ZC8 GES-03 DR19 the library's papers and the vehicle's internal name never reach the driver", async () => {
    const d = await equipped("505 TU 5005", { insurance: day(90), inspection: day(90) });
    const logistics = await h.staff("logistics");
    const paper = async (kind: string, column: string, of: string) => {
      const file = (
        await h.one(
          `insert into core.files (storage_key, mime_type, size_bytes, sha256, scanned_at)
           values ($1, 'application/pdf', 2000, $2, now()) returning id`,
          [`document/${randomUUID()}`, "b".repeat(64)],
        )
      ).id as string;
      return (
        await h.one(
          `insert into core.documents (kind, ${column}, file_id, expires_on, created_by, created_at)
           values ($1, $2, $3, $4, $5, now()) returning id`,
          [kind, of, file, day(12), logistics.id],
        )
      ).id as string;
    };
    const ids = [
      await paper("vehicle_document", "vehicle_id", d.vehicle),
      await paper("driver_document", "driver_id", d.id),
    ];
    // They are really in the library, for Logistique.
    const library = await get({ cookie: `session=${logistics.cookie}` }, "/v1/documents?limit=100");
    expect(library.status, library.text).toBe(200);
    expect(library.body.items.map((i: any) => i.id)).toEqual(expect.arrayContaining(ids));

    const name = (await h.one("select name from core.vehicles where id = $1", [d.vehicle])).name;
    const r = await get(bearer(d));
    expect(r.body).toEqual({
      vehicle: { kind: "moto", plate: "505 TU 5005" },
      papers: [missing("licence"), ok("insurance", 90), ok("inspection", 90)],
    });
    for (const hidden of [...ids, name, d.vehicle, day(12)]) expect(r.text).not.toContain(hidden);
    // The staff routes: 403 for the driver's web session, and the app's bearer is not accepted there at all (401).
    const web = await h.session(d.id, true, { deviceId: d.device, bearer: false });
    for (const url of ["/v1/vehicles", `/v1/vehicles/${d.vehicle}`, "/v1/documents"]) {
      expect((await get({ cookie: `session=${web.cookie}` }, url)).status, url).toBe(403);
      expect((await get(bearer(d), url)).status, url).toBe(401);
    }
  });

  it("ZC8 GES-03 refuses no session (401) and staff (403)", async () => {
    const r = await get({});
    expect([r.status, r.body.error.code]).toEqual([401, "AUTH_REQUIRED"]);
    for (const role of ["agent", "operations", "logistics", "management", "admin"]) {
      const s = await h.staff(role);
      expect((await get({ cookie: `session=${s.cookie}` })).status, role).toBe(403);
    }
  });

  it("ZC8 GES-03 RV-19 the definer reads the stored account: not a driver, or no user, is refused", async () => {
    const agent = await h.staff("agent");
    for (const who of [{ user: agent.id, role: "driver" }, null])
      expect(
        await codeOf(asApp(h.testDb, who, "select core.own_vehicle_papers(now(), 30)", [])),
      ).toBe("42501");
  });

  it("ZC8 GES-03 a vehicle given to another driver, then retired, is no longer shown", async () => {
    const d = await equipped("606 TU 6006", { insurance: day(90), inspection: day(90) });
    const next = await h.driver();
    await h.q("update core.vehicles set driver_id = $2 where id = $1", [d.vehicle, next.id]);
    expect((await mine(d)).vehicle).toBeNull();
    expect((await mine(next)).vehicle).toEqual({ kind: "moto", plate: "606 TU 6006" });
    await h.q("update core.vehicles set driver_id = null, retired_at = now() where id = $1", [
      d.vehicle,
    ]);
    expect((await mine(next)).vehicle).toBeNull();
  });
});

/** `blocks_missions` says what `core.driver_block_reasons` (R302, what dispatch reads) says of the same driver at the same instant. */
async function agrees(d: Driver, body: any): Promise<void> {
  const reasons = (
    await h.one("select core.driver_block_reasons($1, null, $2) as r", [
      d.id,
      new Date(h.clock.now).toISOString(),
    ])
  ).r as string[];
  expect(body.papers.slice(1).map((p: any) => p.blocks_missions)).toEqual([
    reasons.includes("noVehicle") || reasons.includes("insuranceExpired"),
    reasons.includes("noVehicle") || reasons.includes("inspectionExpired"),
  ]);
}
