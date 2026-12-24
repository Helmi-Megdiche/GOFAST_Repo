import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { account, asApp } from "./cash-seed.ts";
import { type Env, startDelivery } from "./driver-delivery-setup.ts";

// XA10 (GES-05, R402, R701): a pickup or a delivery made offline in month M and sent once M is closed, through the real driver routes. The cash
// is accepted: it keeps the time of the collection and is booked on the first day of M+1; the stored balances of M do not move. The months are
// relative to the harness clock: the events are two days before the end of M, the sync on the 2nd of M+1. Fake names, fake phones.

const GOOD = "4821";
type D = { id: string; bearer: string };
type Mission = Awaited<ReturnType<Env["delivery"]>> & { d: D };

let env: Env;
/** The first days of M and of M+1, and the last day of M, as `YYYY-MM-DD`. */
let month: string;
let nextMonth: string;
let lastDay: string;
let closed: Record<string, number>;
const late = {} as {
  pickup: Mission;
  freight: Mission;
  cod: Mission;
  photo: Mission;
  partial: Mission;
};
/** When each was done on the phone. */
const done = {} as Record<keyof typeof late, string>;

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** An `arrived` delivery mission of a fresh driver, paid in cash at delivery. */
async function arrived(total: number, cods: number[] = [0]): Promise<Mission> {
  const d: D = await env.driver();
  const merchant = cods.some((c) => c > 0);
  const m = await env.arrivedWithCodes(d, cods.length, { merchant, cods });
  await env.q(
    "update core.orders set payment_mode = 'cashDelivery', total_millimes = $2 where id = $1",
    [m.order, total],
  );
  // A member of the company, so that its order is invoiced (0063: none without one).
  if (merchant)
    await env.q(
      `insert into core.company_members (company_id, account_id, role)
         select owner_company_id, $2, 'admin' from core.orders where id = $1`,
      [m.order, await account(env.testDb, "merchant")],
    );
  for (const p of m.parcels) await env.setCode(p, GOOD);
  return { d, ...m };
}
/** An `arrived` pickup mission, paid in cash at pickup. */
async function arrivedPickup(total: number): Promise<Mission> {
  const d: D = await env.driver();
  const m = await env.delivery(d.id, {
    orderStatus: "assigned",
    parcelStatus: "to_collect",
    missionStatus: "arrived",
  });
  await env.q("update core.missions set kind = 'pickup' where id = $1", [m.mission]);
  await env.q(
    "update core.orders set payment_mode = 'cashPickup', total_millimes = $2 where id = $1",
    [m.order, total],
  );
  return { d, ...m };
}
const offline = (occurredAt: string) =>
  env.proofBody(GOOD, { occurred_at: occurredAt, proof: { checked_offline: true } });

/** The balances of every entry up to the last day of M, and those the closing stored. */
const derived = async () =>
  Object.fromEntries(
    (
      await env.q(
        "select account, sum(debit - credit)::text as v from gestion.accounting_lines('-infinity', $1::date) group by account",
        [lastDay],
      )
    ).rows.map((r) => [r.account as string, Number(r.v)]),
  );
const stored = async () =>
  Object.fromEntries(
    (
      await env.q(
        `select b.account, b.balance::text as v from gestion.accounting_closing_balances b
           join gestion.accounting_closings c on c.id = b.closing_id where c.month = $1::date and c.reopened_at is null`,
        [month],
      )
    ).rows.map((r) => [r.account as string, Number(r.v)]),
  );

const cash = async (m: Mission) =>
  (
    await env.q(
      `select id, kind, collected_millimes::int as collected, collected_at, to_char(accounting_on, 'YYYY-MM-DD') as accounting_on
         from gestion.cash_entries where mission_id = $1 order by (kind = 'freight') desc, collected_millimes desc`,
      [m.mission],
    )
  ).rows;
const invoices = async (m: Mission) =>
  (await env.q("select id, issued_at from gestion.invoices where source_order_id = $1", [m.order]))
    .rows;
/** Everything a second send could add or change. */
const written = async (m: Mission) => ({
  cash: await cash(m),
  invoices: await invoices(m),
  payments: (
    await env.q(
      `select p.* from gestion.payments p join gestion.invoices i on i.id = p.invoice_id where i.source_order_id = $1 order by p.entered_at`,
      [m.order],
    )
  ).rows,
  events: (
    await env.one("select count(*)::int as n from core.status_events where order_id = $1", [
      m.order,
    ])
  ).n as number,
  mission: await env.one("select status, finished_at from core.missions where id = $1", [
    m.mission,
  ]),
});

/** What every late sync must leave: the mission ended, the cash booked in M+1, the invoice (if any) in M+1, M unmoved. */
async function booked(
  m: Mission,
  doneAt: string,
  expected: [string, number][],
  invoiced: boolean,
): Promise<void> {
  expect(
    (await env.one("select status from core.missions where id = $1", [m.mission])).status,
  ).toBe("finished");
  const entries = await cash(m);
  expect(entries.map((e) => [e.kind, e.collected])).toEqual(expected);
  for (const e of entries) {
    expect((e.collected_at as Date).toISOString()).toBe(doneAt);
    expect(day((e.collected_at as Date).getTime()) <= lastDay).toBe(true);
    expect(e.accounting_on).toBe(nextMonth);
    const lines = await env.q(
      `select distinct to_char(day, 'YYYY-MM-DD') as day from gestion.accounting_lines($1::date, $1::date + 40) where entry_id = $2`,
      [month, `${e.kind === "cod" ? "codCollected" : "freightCollected"}:${e.id}`],
    );
    expect(lines.rows).toEqual([{ day: nextMonth }]);
  }
  const bills = await invoices(m);
  expect(bills).toHaveLength(invoiced ? 1 : 0);
  if (invoiced) {
    expect(day((bills[0]!.issued_at as Date).getTime()) >= nextMonth).toBe(true);
    const paid = await env.q(
      `select amount_millimes::int as amount, to_char(accounting_on, 'YYYY-MM-DD') as accounting_on
         from gestion.payments where invoice_id = $1 and source = 'cashSession'`,
      [bills[0]!.id],
    );
    expect(paid.rows).toEqual([{ amount: expected[0]![1], accounting_on: nextMonth }]);
  }
  expect(await stored()).toEqual(closed);
  expect(await derived()).toEqual(closed);
}

beforeAll(async () => {
  env = await startDelivery();
  // Two days before the end of the month that is five days ahead: after the database's now(), and far from both edges of M.
  const near = new Date(Date.now() + 5 * 86_400_000);
  const end = Date.UTC(near.getUTCFullYear(), near.getUTCMonth() + 1, 1);
  month = day(Date.UTC(near.getUTCFullYear(), near.getUTCMonth(), 1));
  nextMonth = day(end);
  lastDay = day(end - 86_400_000);
  env.clock.now = end - 2 * 86_400_000 + 9 * 3_600_000;

  // Sent the same day: M has entries and an invoice of its own.
  const onTime = await arrived(8_000);
  expect((await env.proof(onTime.d, onTime.parcels[0]!, env.proofBody(GOOD))).statusCode).toBe(200);

  late.pickup = await arrivedPickup(10_000);
  late.freight = await arrived(12_000);
  late.cod = await arrived(7_000, [30_000]);
  late.photo = await arrived(9_000);
  late.partial = await arrived(11_000, [20_000, 15_000]);
  env.clock.now += 10 * 60_000;
  for (const key of Object.keys(late) as (keyof typeof late)[]) done[key] = env.iso();

  env.clock.now = end + 86_400_000 + 9 * 3_600_000;
  const accountant = await account(env.testDb, "accountant");
  await asApp(
    env.testDb,
    { user: accountant, role: "accountant" },
    "select gestion.close_accounting_month($1::date, true, true, $2::timestamptz)",
    [month, env.iso()],
  );
  closed = await stored();
}, 240_000);
afterAll(async () => {
  await env?.stop();
});

describe("GES-05 XA10 cash collected offline in a month that is closed before it is sent", () => {
  it("GES-05 the closed month holds what was sent in time", async () => {
    expect(closed.driverCash).toBe(8_000);
    expect(await derived()).toEqual(closed);
  });

  /** Sends `send`, checks what it left, sends it again. */
  async function sync(
    m: Mission,
    send: () => Promise<{ statusCode: number; json: () => unknown }>,
    check: () => Promise<void>,
  ) {
    const first = await send();
    expect([first.statusCode, first.json()]).toEqual([200, expect.anything()]);
    await check();
    const before = await written(m);
    const again = await send();
    expect(again.statusCode, JSON.stringify(again.json())).toBe(200);
    expect(await written(m)).toEqual(before);
    await check();
  }

  it("GES-05 R701 a late pickedUp with cash at pickup", async () => {
    const m = late.pickup;
    const barcodes = (
      await env.q("select barcode from core.parcels where order_id = $1", [m.order])
    ).rows.map((r) => r.barcode as string);
    const body = {
      event_id: randomUUID(),
      occurred_at: done.pickup,
      type: "pickedUp",
      parcels: barcodes,
    };
    await sync(
      m,
      () => env.event(m.d, m.mission, body),
      () => booked(m, done.pickup, [["freight", 10_000]], false),
    );
  });

  it("GES-05 R402 a late offline code proof with the freight at delivery", async () => {
    const m = late.freight;
    const body = offline(done.freight);
    await sync(
      m,
      () => env.proof(m.d, m.parcels[0]!, body),
      () => booked(m, done.freight, [["freight", 12_000]], true),
    );
  });

  it("GES-05 R402 a late offline code proof of a merchant parcel with COD", async () => {
    const m = late.cod;
    const body = offline(done.cod);
    await sync(
      m,
      () => env.proof(m.d, m.parcels[0]!, body),
      () =>
        booked(
          m,
          done.cod,
          [
            ["freight", 7_000],
            ["cod", 30_000],
          ],
          true,
        ),
    );
  });

  it("GES-05 a late photo proof with the freight at delivery", async () => {
    const m = late.photo;
    const body = {
      event_id: randomUUID(),
      occurred_at: done.photo,
      client_sent_at: env.iso(),
      position: { lat: 36.8, lng: 10.18, accuracy_m: 10 },
      proof: { kind: "photo", photo_id: await env.photo(m.d.id, m.mission) },
    };
    await sync(
      m,
      () => env.proof(m.d, m.parcels[0]!, body),
      () => booked(m, done.photo, [["freight", 9_000]], true),
    );
  });

  it("GES-05 R501 a late partial delivery: one parcel handed over, one failed", async () => {
    const m = late.partial;
    const proof = offline(done.partial);
    const handed = await env.proof(m.d, m.parcels[0]!, proof);
    expect([handed.statusCode, handed.json().proof_status]).toEqual([200, "verified"]);
    const failedAt = new Date(Date.parse(done.partial) + 60_000).toISOString();
    const body = {
      event_id: randomUUID(),
      occurred_at: failedAt,
      type: "deliveryFailed",
      parcels: [
        {
          parcel_id: m.parcels[1]!,
          reason_code: "recipientAbsent",
          photo_id: await env.photo(m.d.id, m.mission),
          offline_failed_attempts: 0,
        },
      ],
    };
    await sync(
      m,
      () => env.event(m.d, m.mission, body),
      () =>
        booked(
          m,
          failedAt,
          [
            ["freight", 11_000],
            ["cod", 20_000],
          ],
          false,
        ),
    );
  });

  it("GES-05 cash of an older month sent late does not ask for that month once M is reopened", async () => {
    // A collection of about two months before M, received now: it is booked in M+1.
    const old = new Date(Date.parse(`${month}T12:00:00Z`) - 45 * 86_400_000).toISOString();
    const c = await env.one(
      `insert into gestion.cash_entries (session_id, driver_id, mission_id, order_id, parcel_id, segment, kind, expected_millimes, collected_millimes, collected_at)
         select e.session_id, e.driver_id, e.mission_id, e.order_id, $2, e.segment, 'cod', 1000, 1000, $3
           from gestion.cash_entries e where e.mission_id = $1 limit 1
         returning to_char(accounting_on, 'YYYY-MM-DD') as accounting_on`,
      [late.freight.mission, late.freight.parcels[0]!, old],
    );
    expect(c.accounting_on).toBe(nextMonth);
    const manager = await account(env.testDb, "management");
    await asApp(
      env.testDb,
      { user: manager, role: "management" },
      "select gestion.reopen_accounting_month($1::date, 'Erreur', $2::timestamptz)",
      [month, env.iso()],
    );
    expect(
      (await env.one("select to_char(gestion.accounting_next_month(), 'YYYY-MM-DD') as v")).v,
    ).toBe(month);
  });
});
