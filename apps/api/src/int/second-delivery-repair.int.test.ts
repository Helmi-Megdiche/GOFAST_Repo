import { cpSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../db/migrate.ts";
import { startTestDb, type TestDb } from "./harness.ts";

// #436, 0097: a database that already holds delivery missions stuck before the fix (accepted or arrived, nothing in transit), with their
// cash not recorded, and codes of parcels already back at the depot. Fake names, fake phones.
let db: TestDb;
const q = (text: string, values: unknown[] = []) => db.superClient.query(text, values);
const one = async (text: string, values: unknown[] = []) => (await q(text, values)).rows[0];
const T = "2026-12-01T12:00:00.000Z";
const ids: Record<string, { order: string; mission: string; parcels: string[]; driver: string }> =
  {};
let seq = 0;

/** As the superuser: an order with these parcels, a delivery mission in `status`, and a last event of the order at T. */
async function stuck(name: string, status: string, orderStatus: string, parcels: string[]) {
  seq += 1;
  const id = async (text: string, values: unknown[]) => (await one(text, values)).id as string;
  const driver = await id(
    `insert into core.accounts (kind, role, full_name) values ('staff', 'driver', 'Livreur Test') returning id`,
    [],
  );
  const owner = await id(
    `insert into core.accounts (kind, role, full_name) values ('customer', 'individual', 'Client Test') returning id`,
    [],
  );
  const zone = (await one("select id from core.zones limit 1")).id as string;
  const address = await id(
    `insert into core.addresses (owner_account_id, line, zone_id) values ($1, 'Rue du Test', $2) returning id`,
    [owner, zone],
  );
  const recipient = await id(
    `insert into core.recipients (owner_account_id, name, phone_e164, address_id) values ($1, 'Destinataire Test', $2, $3) returning id`,
    [owner, `+2162088${String(1000 + seq)}`, address],
  );
  const order = await id(
    `insert into core.orders (tracking_number, owner_account_id, created_by, service, payment_mode, freight_payer, total_millimes, pickup_address_id, recipient_id)
     values ($1, $2, $2, 'standard', 'cashDelivery', 'recipient', 10000, $3, $4) returning id`,
    [`FG-R${String(seq).padStart(3, "0")}-0000`, owner, address, recipient],
  );
  const made: string[] = [];
  for (const [i, s] of parcels.entries())
    made.push(
      await id(
        `insert into core.parcels (order_id, size, weight_declared_g, proof_level, position, status)
         values ($1, 'small', 500, 'codeOrPhotoWithPosition', $2, $3) returning id`,
        [order, i + 1, s],
      ),
    );
  await q("update core.orders set status = $2 where id = $1", [order, orderStatus]);
  const mission = await id(
    `insert into core.missions (order_id, driver_id, kind, status, offered_at, accepted_at, arrived_at)
     values ($1, $2, 'delivery', $3::text, '2026-12-01T08:00:00Z',
             case when $3::text <> 'proposed' then '2026-12-01T09:00:00Z'::timestamptz end,
             case when $3::text = 'arrived' then '2026-12-01T10:00:00Z'::timestamptz end) returning id`,
    [order, driver, status],
  );
  await q(
    `insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, occurred_at, reason_note)
     values ($1, 'parcel', $2, 'in_transit', $3, $4, 'fixture')`,
    [order, made.at(-1), parcels.at(-1), T],
  );
  ids[name] = { order, mission, parcels: made, driver };
}
const mission = (name: string) =>
  one("select status, end_reason, finished_at from core.missions where id = $1", [
    ids[name]!.mission,
  ]);
const cash = async (name: string) =>
  (
    await q(
      "select driver_id, kind, collected_millimes::int as millimes, collected_at from gestion.cash_entries where mission_id = $1",
      [ids[name]!.mission],
    )
  ).rows;

beforeAll(async () => {
  const before = mkdtempSync(join(tmpdir(), "fastgo-mig-"));
  for (const f of readdirSync(MIGRATIONS_DIR))
    if (f.startsWith("R__") || (/^\d{4}_/.test(f) && f.slice(0, 4) < "0097"))
      cpSync(join(MIGRATIONS_DIR, f), join(before, f));
  db = await startTestDb({ migrationsDir: before });
  await q(
    `insert into core.zones (name, name_ar, name_en, governorate) values ('Alpha', 'ألفا', 'Alpha', 'Tunis') on conflict do nothing`,
  );
  await stuck("lostAll", "arrived", "lost", ["lost"]);
  await stuck("handedThenLost", "accepted", "partially_delivered", ["handed_over", "lost"]);
  await stuck("onTheRoad", "arrived", "in_transit", ["lost", "in_transit"]);
  await stuck("offer", "proposed", "picked_up", ["taken"]);
  await stuck("atDepot", "finished", "in_transit", ["at_depot"]);
  await q(
    "insert into core.delivery_codes (parcel_id, code_hash, expires_at) values ($1, 'x', '2026-12-31'), ($2, 'y', '2026-12-31')",
    [ids.atDepot!.parcels[0], ids.onTheRoad!.parcels[1]],
  );
  await migrate(db.url("fastgo_migrator"), MIGRATIONS_DIR);
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

describe("#436 0097: the missions already stuck", () => {
  it("#436 an accepted or arrived delivery with nothing in transit is finished at the order's last event, by the system", async () => {
    for (const name of ["lostAll", "handedThenLost"]) {
      expect(await mission(name)).toEqual({
        status: "finished",
        end_reason: null,
        finished_at: new Date(T),
      });
      const events = (
        await q(
          "select to_status, actor_id from core.status_events where subject_id = $1 and subject_type = 'mission'",
          [ids[name]!.mission],
        )
      ).rows;
      expect(events).toEqual([{ to_status: "finished", actor_id: null }]);
    }
  });

  it("#436 T27 the freight of the parcel already handed over reaches the driver's cash session; nothing for a mission that delivered nothing", async () => {
    expect(await cash("handedThenLost")).toEqual([
      {
        driver_id: ids.handedThenLost!.driver,
        kind: "freight",
        millimes: 10_000,
        collected_at: new Date(T),
      },
    ]);
    expect(await cash("lostAll")).toEqual([]);
  });

  it("a mission with a parcel in transit and an offer are left as they were; the code of a parcel at the depot is gone", async () => {
    expect((await mission("onTheRoad")).status).toBe("arrived");
    expect((await mission("offer")).status).toBe("proposed");
    expect((await q("select parcel_id from core.delivery_codes")).rows).toEqual([
      { parcel_id: ids.onTheRoad!.parcels[1] },
    ]);
  });
});
