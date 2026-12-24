import { Logger } from "@nestjs/common";
import type { components } from "@fastgo/contract";
import { sql } from "drizzle-orm";
import { decryptSecret } from "../../auth/totp.ts";
import type { Db } from "../../db/index.ts";
import { PROVISIONAL } from "../../provisional.ts";
import type { WebhookSender } from "./sender.ts";
import { webhookHeaders } from "./signature.ts";

export const WEBHOOKS_EVERY_MS = 2_000;

type Row = {
  id: string;
  webhook_id: string;
  order_id: string;
  tracking_number: string;
  status: string;
  previous_status: string | null;
  occurred_at: string;
  attempts: number;
  url: string;
  mode: "live" | "test";
  secret_sealed: Buffer;
};

const logger = new Logger("worker");

/** The same bytes at every try: everything comes from the stored row. */
const bodyOf = (row: Row): string =>
  JSON.stringify({
    type: "order.status_changed",
    timestamp: new Date(row.occurred_at).toISOString(),
    data: {
      order_id: row.order_id,
      tracking_number: row.tracking_number,
      status: row.status as components["schemas"]["OrderStatus"],
      previous_status: row.previous_status as components["schemas"]["OrderStatus"] | null,
      test: row.mode === "test",
    },
  } satisfies components["schemas"]["WebhookEvent"]);

/**
 * One pass of the webhooks (PRO-07), at least once, with no transaction open while it sends.
 *
 * 1. Claim: of each (webhook, order), only the OLDEST pending event, when due, so the events of an order arrive in order; a few per webhook,
 *    dealt in turns, so that a busy or dead shop does not starve the others. The claim counts the try and moves `next_attempt_at` to the next
 *    one: that is the lease, so a crash after it means a later send with the same `webhook-id`, never a lost event. `skip locked`, and the
 *    conditions read again on the locked row, keep two workers off the same row.
 * 2. Send them all at once.
 * 3. Record, one transaction per row. An event is dropped after its last try.
 *
 * Returns how many were sent. The log holds counts, HTTP statuses and a webhook id: never a URL or a secret.
 */
export async function runWebhooks(
  db: Db,
  sender: WebhookSender,
  key: Buffer,
  now: () => Date = () => new Date(),
  warn: (line: string) => void = (line) => logger.warn(line),
): Promise<number> {
  const delays = PROVISIONAL.webhookRetrySeconds;
  const tries = delays.length + 1;
  const at = now();
  const stamp = at.toISOString();
  const claimed = await db.withWorker(async (tx) => {
    // the last try was claimed and never recorded (a crash)
    await tx.execute(sql`
      update core.webhook_deliveries set state = 'failed', done_at = ${stamp}::timestamptz
       where state = 'pending' and attempts >= ${tries} and next_attempt_at <= ${stamp}::timestamptz`);
    const r = await tx.execute(sql`
      with head as (
        select distinct on (webhook_id, order_id) id, webhook_id, seq, next_attempt_at
          from core.webhook_deliveries where state = 'pending'
         order by webhook_id, order_id, seq),
      ranked as (
        select id, seq, next_attempt_at, row_number() over (partition by webhook_id order by next_attempt_at, seq) as turn
          from head where next_attempt_at <= ${stamp}::timestamptz),
      due as (
        select d.id from core.webhook_deliveries d join ranked r on r.id = d.id
         where r.turn <= ${PROVISIONAL.webhookBatchPerHook}
           and d.state = 'pending' and d.next_attempt_at <= ${stamp}::timestamptz and d.attempts < ${tries}
         order by r.turn, r.next_attempt_at, r.seq
         limit ${PROVISIONAL.webhookBatch}
           for update of d skip locked)
      update core.webhook_deliveries d
         set attempts = d.attempts + 1,
             next_attempt_at = ${stamp}::timestamptz
               + make_interval(secs => coalesce((${sql.param(delays)}::integer[])[d.attempts + 1], ${delays[0]!}))
        from due, core.webhooks w
       where d.id = due.id and w.id = d.webhook_id
      returning d.id, d.webhook_id, d.order_id, d.tracking_number, d.status, d.previous_status, d.occurred_at::text as occurred_at,
                d.attempts, w.url, w.mode, w.secret_sealed`);
    return r.rows as Row[];
  });

  const failures: (number | null)[] = [];
  const unreadable = new Set<string>();
  let sent = 0;
  const deliver = async (row: Row) => {
    let result: { ok: boolean; status: number | null } = { ok: false, status: null };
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
    const { ok, status } = result;
    if (ok) sent += 1;
    else failures.push(status);
    await db.withWorker(async (tx) => {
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
  };

  const done = await Promise.allSettled(claimed.map(deliver));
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
  // every send of the pass has ended (stop() waits for them); then a database error goes to the loop
  const broken = done.find((r) => r.status === "rejected");
  if (broken) throw broken.reason;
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
