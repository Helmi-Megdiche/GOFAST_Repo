import { Logger } from "@nestjs/common";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { SmsSender } from "../auth/sms.ts";
import { Db } from "../db/index.ts";
import { runTrackingSms, TRACKING_SMS_TOPIC } from "../orders/tracking-sms.ts";
import { startTestDb, type TestDb } from "./harness.ts";
import { startWorkerLoops, WORKER_EVERY, type WorkerEvery } from "../worker-loops.ts";

// #188: a database error inside the row loop of the tracking SMS job. Before the fix the error was swallowed, the
// transaction was left aborted, the next statement failed (25P02), and the whole pass rolled back, rows whose SMS was
// already sent included: they were sent again on the next pass.

const WEB = "https://app.gofast.example";
let db: TestDb;
let worker: Db;
const q = (text: string, values: unknown[] = []) => db.superClient.query(text, values);

class CaptureSms extends SmsSender {
  sent: string[] = [];
  override async send(phone: string): Promise<void> {
    this.sent.push(phone);
  }
}

beforeAll(async () => {
  db = await startTestDb();
  // The worker's own limits, short here: a lock not given in 300 ms is 55P03 (#139).
  worker = new Db(db.url("fastgo_worker"), 2, undefined, 5_000, {
    lockTimeoutMs: 300,
    statementTimeoutMs: 10_000,
  });
}, 240_000);
afterAll(async () => {
  await worker?.close();
  await db?.stop();
});

let seq = 0;
/** An order with its recipient (fake phone), and its tracking SMS row in the outbox. Returns the row id, the order and the phone. */
async function queued(payload?: Record<string, unknown>) {
  seq += 1;
  const phone = `+2162088${String(1000 + seq)}`;
  const account = (
    await q(
      `insert into core.accounts (kind, role, full_name, phone_e164) values ('customer', 'individual', 'Client Test', $1) returning id`,
      [`+2162077${String(1000 + seq)}`],
    )
  ).rows[0].id as string;
  const addr = async () =>
    (
      await q(
        `insert into core.addresses (owner_account_id, line, archived_at) values ($1, 'Rue Test', now()) returning id`,
        [account],
      )
    ).rows[0].id as string;
  const pickup = await addr();
  const recipient = (
    await q(
      `insert into core.recipients (owner_account_id, name, phone_e164, address_id, archived_at)
       values ($1, 'Destinataire Test', $2, $3, now()) returning id`,
      [account, phone, await addr()],
    )
  ).rows[0].id as string;
  const order = (
    await q(
      `insert into core.orders (tracking_number, owner_account_id, created_by, service, payment_mode, freight_payer, total_millimes,
                                pickup_address_id, recipient_id)
       values ($1, $2, $2, 'standard', 'cashPickup', 'sender', 5000, $3, $4) returning id`,
      [`FG-S${String(seq).padStart(3, "0")}-0000`, account, pickup, recipient],
    )
  ).rows[0].id as string;
  const row = (
    await q(
      `insert into core.outbox (topic, payload, created_at) values ($1, $2, now() + make_interval(secs => $3)) returning id`,
      [TRACKING_SMS_TOPIC, JSON.stringify(payload ?? { order_id: order }), seq],
    )
  ).rows[0].id as string;
  return { row, order, phone };
}
const outbox = async (id: string) =>
  (
    await q(
      "select attempts, processed_at is not null as closed, payload from core.outbox where id = $1",
      [id],
    )
  ).rows[0] as { attempts: number; closed: boolean; payload: Record<string, unknown> };
/** One pass, with the warn lines it wrote. */
async function pass(sender: SmsSender) {
  const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
  try {
    const closed = await runTrackingSms(worker, sender, WEB).catch((e: unknown) => e);
    return { closed, lines: warn.mock.calls.map((c) => String(c[0])) };
  } finally {
    warn.mockRestore();
  }
}

describe("#188: a database error in the row loop of the tracking SMS job", () => {
  it("does not undo the rows already sent (no second SMS); the bad row is logged once (job, row, code; no phone, no text) and left open", async () => {
    await q("delete from core.outbox");
    const good = await queued();
    // a database error on that row only: the order id is not a uuid (22P02 on the cast)
    const bad = await queued({ order_id: "not-a-uuid" });
    const sender = new CaptureSms();
    const first = await pass(sender);
    expect(first.closed).toBe(1);
    expect(sender.sent).toEqual([good.phone]);
    expect(await outbox(good.row)).toMatchObject({ attempts: 1, closed: true, payload: {} });
    expect(await outbox(bad.row)).toMatchObject({ attempts: 1, closed: false });
    expect(first.lines.map((l) => JSON.parse(l))).toEqual([
      { event: "worker_row_error", job: "sms", row: bad.row, code: "22P02" },
    ]);
    expect(first.lines.join("\n")).not.toContain("+216");
    // the next pass does not send the good row again
    await pass(sender);
    expect(sender.sent).toEqual([good.phone]);
    // and the bad row is given up after the last try, like a failed send: closed and emptied
    await pass(sender);
    expect(await outbox(bad.row)).toMatchObject({ attempts: 3, closed: true, payload: {} });
  });

  it("a lock not given in time (55P03) stops the pass with the #139 line, counts no try, and the row is sent on the next pass", async () => {
    await q("delete from core.outbox");
    const row = await queued();
    const holder = new pg.Client({ connectionString: db.url("postgres") });
    await holder.connect();
    const sender = new CaptureSms();
    try {
      await holder.query("begin");
      // what a migration does: no one may read the table until it commits
      await holder.query("lock table core.recipients in access exclusive mode");
      const stopped = await pass(sender);
      expect(stopped.closed).toBe(0);
      expect(stopped.lines.map((l) => JSON.parse(l))).toEqual([
        { event: "worker_db_limit", job: "sms", code: "55P03" },
      ]);
      expect(sender.sent).toEqual([]);
      expect(await outbox(row.row)).toMatchObject({ attempts: 0, closed: false });
    } finally {
      await holder.query("rollback");
      await holder.end();
    }
    const next = await pass(sender);
    expect([next.closed, sender.sent]).toEqual([1, [row.phone]]);
  });
});

describe("R406 R903 GH-335: the send of the tracking SMS", () => {
  it("holds no lock on the order: an edit's lock is given while the SMS is being sent", async () => {
    await q("delete from core.outbox");
    const { order } = await queued();
    const locks: string[] = [];
    class Locking extends SmsSender {
      override async send(): Promise<void> {
        // what editOrder takes, on another connection
        locks.push(
          await q("select 1 from core.orders where id = $1 for no key update nowait", [order]).then(
            () => "given",
            (e: { code: string }) => e.code,
          ),
        );
      }
    }
    expect((await pass(new Locking())).closed).toBe(1);
    expect(locks).toEqual(["given"]);
  });
});

describe("R904: a held SMS provider", () => {
  it("R904: a held pass mints no recipient link; the SMS leaves once the hold ends", async () => {
    await q("delete from core.outbox");
    const row = await queued();
    const links = async () =>
      (await q("select 1 from core.recipient_links where order_id = $1", [row.order])).rowCount;
    let held = true;
    class Holding extends CaptureSms {
      override held(): boolean {
        return held;
      }
    }
    const sender = new Holding();
    // every other loop far away
    const every = Object.fromEntries(
      Object.keys(WORKER_EVERY).map((key) => [key, 1_000_000]),
    ) as unknown as WorkerEvery;
    let passes = 0;
    const loops = startWorkerLoops(
      worker,
      {
        sender,
        mailer: { send: vi.fn() },
        publicWebUrl: WEB,
        onPass: (job) => void (job === "notices" && (passes += 1)),
      },
      { ...every, smsMs: 20 },
    );
    try {
      await vi.waitFor(() => expect(passes).toBeGreaterThan(2), 10_000);
      expect(await links()).toBe(0);
      expect(await outbox(row.row)).toMatchObject({ attempts: 0, closed: false });
      held = false;
      await vi.waitFor(() => expect(sender.sent).toEqual([row.phone]), 10_000);
    } finally {
      await loops.stop();
    }
    expect(await links()).toBe(1);
  });
});
