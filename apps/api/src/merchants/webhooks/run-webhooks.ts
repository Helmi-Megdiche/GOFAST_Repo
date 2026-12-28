import { recordJobError } from "../../errors/app-errors.ts";
import { Logger } from "@nestjs/common";
import type { components } from "@fastgo/contract";
import { sql } from "drizzle-orm";
import { decryptSecret } from "../../auth/totp.ts";
import { type Db, pgCode } from "../../db/index.ts";
import { PROVISIONAL } from "../../provisional.ts";
import type { SendResult, WebhookSender } from "./sender.ts";
import { webhookHeaders } from "./signature.ts";

export const WEBHOOKS_EVERY_MS = 2_000;

type Row = {
  id: string;
  webhook_id: string;
  order_id: string;
  type: "order.status_changed" | "order.weight_price_changed";
  tracking_number: string;
  reference: string | null;
  /** Null for `order.weight_price_changed`. */
  status: string | null;
  previous_status: string | null;
  occurred_at: string;
  attempts: number;
  url: string;
  mode: "live" | "test";
  secret_sealed: Buffer;
  /** The last send of its webhook failed. */
  failing: boolean;
};

const logger = new Logger("worker");

/** The same bytes at every try: everything comes from the stored row. */
const bodyOf = (row: Row): string => {
  const timestamp = new Date(row.occurred_at).toISOString();
  const order = {
    order_id: row.order_id,
    tracking_number: row.tracking_number,
    reference: row.reference,
  };
  const test = row.mode === "test";
  return JSON.stringify(
    (row.type === "order.weight_price_changed"
      ? { type: row.type, timestamp, data: { ...order, test } }
      : {
          type: row.type,
          timestamp,
          data: {
            ...order,
            status: row.status as components["schemas"]["OrderStatus"],
            previous_status: row.previous_status as components["schemas"]["OrderStatus"] | null,
            test,
          },
        }) satisfies components["schemas"]["WebhookEvent"],
  );
};

export type WebhookRunner = {
  /** Claims what is due and starts sending it. Ends when the claim does, not the sends: a slow shop delays nobody's next claim. */
  tick(): Promise<void>;
  /** Waits for the sends in flight, at most the timeout of one send. */
  idle(): Promise<void>;
};

/**
 * The webhooks (PRO-07), at least once, with no transaction open while it sends.
 *
 * 1. Claim: of each (webhook, order), only the OLDEST pending event, when due, so the events of an order arrive in order; a few per webhook,
 *    dealt in turns, none for a webhook that still has a send in flight here, and one at a time after a failure, so a busy, slow or dead
 *    shop holds few of the places. All the failing webhooks together get at most half of the places: many dead shops never stop the others. The claim counts the try and moves `next_attempt_at` to the next one: that is the lease, so a crash
 *    after it means a later send with the same `webhook-id`, never a lost event. `skip locked`, and the conditions read again on the
 *    locked row, keep two workers off the same row.
 * 2. Send them all at once.
 * 3. Record, one transaction per row. An event is dropped after its last try.
 *
 * The log holds counts, HTTP statuses, database codes and a webhook id: never a URL or a secret.
 */
export function webhookRunner(
  db: Db,
  sender: WebhookSender,
  key: Buffer,
  now: () => Date = () => new Date(),
  warn: (line: string) => void = (line) => logger.warn(line),
  onSent: () => void = () => {},
): WebhookRunner {
  const delays = PROVISIONAL.webhookRetrySeconds;
  const tries = delays.length + 1;
  /** Sends in flight, by webhook. */
  const busy = new Map<string, number>();
  /** Of them, the ones of a webhook that was failing. */
  let failingInFlight = 0;
  const batches = new Set<Promise<void>>();

  const claim = (stamp: string, room: number, failingRoom: number) =>
    db.withWorker(async (tx) => {
      // the last try was claimed and never recorded (a crash)
      await tx.execute(sql`
        update core.webhook_deliveries set state = 'failed', done_at = ${stamp}::timestamptz
         where state = 'pending' and attempts >= ${tries} and next_attempt_at <= ${stamp}::timestamptz`);
      const r = await tx.execute(sql`
        with head as (
          select distinct on (webhook_id, order_id) id, webhook_id, seq, next_attempt_at
            from core.webhook_deliveries
           where state = 'pending' and webhook_id <> all(${sql.param([...busy.keys()])}::uuid[])
           order by webhook_id, order_id, seq),
        ranked as (
          select h.id, h.seq, h.next_attempt_at, w.last_ok is false as failing,
                 row_number() over (partition by h.webhook_id order by h.next_attempt_at, h.seq) as turn
            from head h join core.webhooks w on w.id = h.webhook_id
           where h.next_attempt_at <= ${stamp}::timestamptz),
        placed as (
          select r.*, row_number() over (partition by r.failing order by r.turn, r.next_attempt_at, r.seq) as place
            from ranked r
           where r.turn <= case when r.failing then 1 else ${PROVISIONAL.webhookBatchPerHook}::integer end),
        due as (
          select d.id from core.webhook_deliveries d join placed r on r.id = d.id
           where (not r.failing or r.place <= ${failingRoom}::integer)
             and d.state = 'pending' and d.next_attempt_at <= ${stamp}::timestamptz and d.attempts < ${tries}
           order by r.turn, r.next_attempt_at, r.seq
           limit ${room}
             for update of d skip locked)
        update core.webhook_deliveries d
           set attempts = d.attempts + 1,
               next_attempt_at = ${stamp}::timestamptz
                 + make_interval(secs => coalesce((${sql.param(delays)}::integer[])[d.attempts + 1], ${delays[0]!}))
          from due, core.webhooks w
         where d.id = due.id and w.id = d.webhook_id
        returning d.id, d.webhook_id, d.order_id, d.type, d.tracking_number, d.reference, d.status, d.previous_status, d.occurred_at::text as occurred_at,
                  d.attempts, w.url, w.mode, w.secret_sealed, w.last_ok is false as failing`);
      return r.rows as Row[];
    });

  const record = (row: Row, stamp: string, { ok, status }: SendResult) =>
    db.withWorker(async (tx) => {
      // the webhook first, as a delete locks it: no deadlock. A result of an older send never replaces a newer one.
      await tx.execute(sql`
        update core.webhooks set last_at = ${stamp}::timestamptz, last_ok = ${ok}, last_status = ${status}
         where id = ${row.webhook_id} and (last_at is null or last_at <= ${stamp}::timestamptz)`);
      const done = now().toISOString();
      if (ok)
        await tx.execute(sql`
          update core.webhook_deliveries set state = 'sent', done_at = ${done}::timestamptz
           where id = ${row.id} and state = 'pending'`);
      else if (row.attempts >= tries)
        await tx.execute(sql`
          update core.webhook_deliveries set state = 'failed', done_at = ${done}::timestamptz
           where id = ${row.id} and state = 'pending' and attempts = ${row.attempts}`);
    });

  const sendAll = async (rows: Row[], stamp: string) => {
    const failures: (number | null)[] = [];
    const unreadable = new Set<string>();
    const unrecorded: string[] = [];
    await Promise.all(
      rows.map(async (row) => {
        try {
          let result: SendResult = { ok: false, status: null };
          let secret: Buffer | undefined;
          try {
            secret = decryptSecret(row.secret_sealed, key, row.webhook_id);
          } catch {
            unreadable.add(row.webhook_id);
          }
          if (secret) {
            const body = bodyOf(row);
            result = await sender.send(row.url, webhookHeaders(secret, row.id, now(), body), body);
          }
          if (result.ok) onSent();
          else failures.push(result.status);
          await record(row, stamp, result);
        } catch (error) {
          // not recorded: the lease ends and it is sent again, with the same id
          recordJobError(error, "webhooks");
          unrecorded.push(pgCode(error) ?? "unknown");
        } finally {
          if (row.failing) failingInFlight -= 1;
          const left = busy.get(row.webhook_id)! - 1;
          if (left > 0) busy.set(row.webhook_id, left);
          else busy.delete(row.webhook_id);
        }
      }),
    );
    for (const webhook of unreadable)
      warn(JSON.stringify({ event: "worker_webhook_unreadable_secret", webhook }));
    if (failures.length > 0)
      warn(
        JSON.stringify({
          event: "worker_webhook_failed",
          count: failures.length,
          statuses: failures,
        }),
      );
    if (unrecorded.length > 0)
      warn(JSON.stringify({ event: "worker_webhook_unrecorded", codes: unrecorded }));
  };

  return {
    async tick() {
      const flying = [...busy.values()].reduce((sum, n) => sum + n, 0);
      const room = Math.min(PROVISIONAL.webhookBatch, PROVISIONAL.webhooksInFlight - flying);
      if (room <= 0) return;
      const stamp = now().toISOString();
      const failingRoom = Math.min(
        Math.ceil(room / 2),
        Math.floor(PROVISIONAL.webhooksInFlight / 2) - failingInFlight,
      );
      const rows = await claim(stamp, room, failingRoom);
      if (rows.length === 0) return;
      for (const row of rows) {
        busy.set(row.webhook_id, (busy.get(row.webhook_id) ?? 0) + 1);
        if (row.failing) failingInFlight += 1;
      }
      const batch = sendAll(rows, stamp).finally(() => batches.delete(batch));
      batches.add(batch);
    },
    async idle() {
      await Promise.all(batches);
    },
  };
}

/** One claim and its sends, to the end. Returns how many were sent. */
export async function runWebhooks(
  db: Db,
  sender: WebhookSender,
  key: Buffer,
  now?: () => Date,
  warn?: (line: string) => void,
): Promise<number> {
  let sent = 0;
  const runner = webhookRunner(db, sender, key, now, warn, () => (sent += 1));
  await runner.tick();
  await runner.idle();
  return sent;
}

/** PRO-07: erases the events older than `webhookDaysKept`, also one still waiting (a worker with no key) (login `fastgo_worker`). Returns how many. */
export async function purgeWebhookDeliveries(
  db: Db,
  now: () => Date = () => new Date(),
): Promise<number> {
  const before = new Date(now().getTime() - PROVISIONAL.webhookDaysKept * 86_400_000);
  return db.withWorker(async (tx) => {
    const r = await tx.execute(
      sql`delete from core.webhook_deliveries where created_at < ${before.toISOString()}::timestamptz returning id`,
    );
    return r.rows.length;
  });
}
