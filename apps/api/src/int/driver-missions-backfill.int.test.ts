import { cpSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../db/migrate.ts";
import { startTestDb, type TestDb } from "./harness.ts";

// GH-205 DA3, review round 1 (Answer): a database that already holds missions made BEFORE 0033 (no accepted_at, no refusal_reason).
// Dev data only: no staging or production database exists on 14 Dec 2026. 0033 gives every accepted or arrived mission (or one with an
// arrival) its acceptance time, `least(offered_at, coalesce(arrived_at, offered_at))`, and adds the refusal CHECK NOT VALID because an old
// refused row has no reason and the reason is free text with no list to fill it from.
let db: TestDb;
let upTo0033 = ""; // R__* and files up to 0033 only: a later migration must not change what this test proves
const q = (text: string, values: unknown[] = []) => db.superClient.query(text, values);
const T0 = "2026-12-01T10:00:00.000Z";
const at = (min: number) => new Date(Date.parse(T0) + min * 60_000).toISOString();
const ids: Record<string, string> = {};
let seq = 0;

/** The OLD shape, as the superuser (no RLS): one order per mission (0028 allows one active pickup per order). */
async function oldMission(
  name: string,
  status: string,
  offered: number,
  arrived: number | null,
  extra = "",
) {
  seq += 1;
  const zone = (await q("select id from core.zones limit 1")).rows[0]?.id as string | undefined;
  const owner = (
    await q(
      `insert into core.accounts (kind, role, full_name) values ('customer', 'individual', 'Client Test') returning id`,
    )
  ).rows[0].id as string;
  const address = (
    await q(
      `insert into core.addresses (owner_account_id, line, zone_id) values ($1, 'Rue du Test', $2) returning id`,
      [owner, zone ?? null],
    )
  ).rows[0].id as string;
  const recipient = (
    await q(
      `insert into core.recipients (owner_account_id, name, phone_e164, address_id) values ($1, 'Destinataire Test', $2, $3) returning id`,
      [owner, `+2162077${String(1000 + seq)}`, address],
    )
  ).rows[0].id as string;
  const order = (
    await q(
      `insert into core.orders (tracking_number, owner_account_id, created_by, service, payment_mode, freight_payer, total_millimes, pickup_address_id, recipient_id, pickup_slot_start, pickup_slot_end)
       values ($1, $2, $2, 'standard', 'cashPickup', 'sender', 10000, $3, $4, '2026-11-20T08:00:00Z', '2026-11-20T10:00:00Z') returning id`,
      [`FG-B${String(seq).padStart(3, "0")}-0000`, owner, address, recipient],
    )
  ).rows[0].id as string;
  ids[name] = (
    await q(
      `insert into core.missions (order_id, kind, status, offered_at, arrived_at ${extra ? ", end_reason, finished_at" : ""})
       values ($1, 'pickup', $2, $3, ${arrived === null ? "null" : `'${at(arrived)}'`} ${extra ? `, ${extra}` : ""}) returning id`,
      [order, status, at(offered)],
    )
  ).rows[0].id as string;
}
const row = async (name: string) =>
  (
    await q(
      "select status, accepted_at, arrived_at, refusal_reason from core.missions where id = $1",
      [ids[name]],
    )
  ).rows[0];

beforeAll(async () => {
  const before = mkdtempSync(join(tmpdir(), "fastgo-mig-"));
  for (const f of readdirSync(MIGRATIONS_DIR))
    if (f.startsWith("R__") || (/^\d{4}_/.test(f) && f.slice(0, 4) < "0033"))
      cpSync(join(MIGRATIONS_DIR, f), join(before, f));
  upTo0033 = mkdtempSync(join(tmpdir(), "fastgo-mig-0033-"));
  for (const f of readdirSync(MIGRATIONS_DIR))
    if (f.startsWith("R__") || (/^\d{4}_/.test(f) && f.slice(0, 4) <= "0033"))
      cpSync(join(MIGRATIONS_DIR, f), join(upTo0033, f));
  db = await startTestDb({ migrationsDir: before });
  await oldMission("accepted", "accepted", 0, null);
  await oldMission("arrivedAfterOffer", "arrived", 0, 20);
  await oldMission("arrivedBeforeOffer", "arrived", 30, 10); // an arrival time before the offer: the arrival is the earlier one
  await oldMission("finishedWithArrival", "finished", 0, 15, `'driverRemoved', '${at(40)}'`);
  await oldMission("refused", "refused", 0, null);
  await oldMission("proposed", "proposed", 0, null);
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

describe("GH-205 DA3 0033: missions made before it", () => {
  it("BEFORE 0033: the old rows are really there, without accepted_at or a refusal reason (the columns do not exist yet)", async () => {
    const cols = (
      await q(
        "select column_name from information_schema.columns where table_schema = 'core' and table_name = 'missions' and column_name in ('accepted_at', 'refusal_reason')",
      )
    ).rows;
    expect(cols).toEqual([]);
    expect((await q("select count(*)::int as n from core.missions")).rows[0].n).toBe(6);
  });

  it("applies 0033 to them without an error", async () => {
    expect(await migrate(db.url("fastgo_migrator"), upTo0033)).toEqual([
      "0033_driver_missions.sql",
    ]);
  });

  it("an accepted or arrived mission gets `least(offered_at, coalesce(arrived_at, offered_at))`; one with an arrival too", async () => {
    expect((await row("accepted")).accepted_at.toISOString()).toBe(at(0));
    expect((await row("arrivedAfterOffer")).accepted_at.toISOString()).toBe(at(0));
    const early = await row("arrivedBeforeOffer");
    expect(early.accepted_at.toISOString()).toBe(at(10));
    expect(early.arrived_at.toISOString()).toBe(at(10));
    expect((await row("finishedWithArrival")).accepted_at.toISOString()).toBe(at(0));
  });

  it("a proposed or refused mission is left as it was: no acceptance time, and the old refusal has no reason", async () => {
    expect(await row("proposed")).toMatchObject({ accepted_at: null, refusal_reason: null });
    expect(await row("refused")).toMatchObject({ accepted_at: null, refusal_reason: null });
  });

  it("the two acceptance CHECKs are validated; the refusal CHECK is NOT VALID (a later migration validates it), and still binds new rows", async () => {
    const c = (
      await q(
        "select conname, convalidated from pg_constraint where conname in ('missions_accepted_at', 'missions_arrived_after_accept', 'missions_refusal_reason') order by conname",
      )
    ).rows;
    expect(c).toEqual([
      { conname: "missions_accepted_at", convalidated: true },
      { conname: "missions_arrived_after_accept", convalidated: true },
      { conname: "missions_refusal_reason", convalidated: false },
    ]);
    const m = ids.proposed!;
    // a NEW refusal without a reason is refused; with one it passes; the old row is not touched by the check until it is updated
    await expect(
      q("update core.missions set status = 'refused' where id = $1", [m]),
    ).rejects.toMatchObject({ code: "23514" });
    await q(
      "update core.missions set status = 'refused', refusal_reason = 'indisponible' where id = $1",
      [m],
    );
    // validating now would fail on the old refused row: that is why it is NOT VALID
    await expect(
      q("alter table core.missions validate constraint missions_refusal_reason"),
    ).rejects.toMatchObject({ code: "23514" });
  });
});
