import { recordJobError } from "../errors/app-errors.ts";
import { Logger } from "@nestjs/common";
import { sql } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import { PROVISIONAL } from "../provisional.ts";
import type { FcmSender } from "./fcm.ts";
import { type PushMoment, pushMessage } from "./message.ts";
import type { PushResult, PushSender } from "./sender.ts";

export const PUSH_TOPICS = ["push.departure", "push.arrived", "push.delivered"] as const;
export const PUSH_EVERY_MS = 2_000;
const MAX_ROWS = 20;
const MAX_ATTEMPTS = 3;

type Row = {
  id: string;
  topic: string;
  attempts: number;
  created_at: string;
  payload: { order_id?: string; subscription_id?: string; at?: string };
};
/** Web push (FE-13) and the Android app (APP-04); either may be missing (its settings are not given). */
export type PushSenders = { web?: PushSender; app?: FcmSender };
type Found = (
  | { kind: "browser"; endpoint: string; p256dh: string; auth: string }
  | { kind: "app"; endpoint: string }
) & {
  locale: string;
  tracking_number: string;
  status: string;
};

const logger = new Logger("worker");

/**
 * One pass over the notifications of the outbox (FE-13), at most 20. Unlike `runOutboxPass` no transaction is open while it sends: the rows are
 * claimed first (`processed_at` set, payload emptied, a try counted) and committed, then sent; a failed one is reopened with its payload
 * while it has a try left. A crash in between loses one notification at most and never sends it twice: it is best effort, and no SMS depends on it.
 * The rows of one browser go one after the other, oldest first, so a later moment is not shown before an earlier one; after a failure the ones
 * behind it are reopened untried. Returns how many rows were closed. The log holds counts and HTTP statuses only.
 */
export async function runPushOutbox(
  db: Db,
  senders: PushSenders,
  now: () => Date = () => new Date(),
  warn: (line: string) => void = (line) => logger.warn(line),
): Promise<number> {
  // a processed row holds no payload (the policy of 0006), so the claim takes it out and a retry writes it back
  const claimed = await db.withWorker(
    async (tx) =>
      (
        await tx.execute(sql`
          with due as (
            select id, payload, created_at from core.outbox
             where topic = any(${sql.param(PUSH_TOPICS)}::text[]) and processed_at is null
             order by created_at, id limit ${MAX_ROWS} for update skip locked)
          update core.outbox o set attempts = o.attempts + 1, processed_at = ${now()}, payload = '{}'::jsonb
            from due where o.id = due.id
          returning o.id, o.topic, o.attempts, due.payload, due.created_at::text as created_at`)
      ).rows as Row[],
  );
  claimed.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  const perBrowser = new Map<string, Row[]>();
  for (const row of claimed) {
    const key = row.payload.subscription_id ?? row.id;
    perBrowser.set(key, [...(perBrowser.get(key) ?? []), row]);
  }

  let closed = 0;
  const failures: number[] = [];
  const reopen = (row: Row, attempts: number) =>
    db.withWorker((tx) =>
      tx.execute(
        sql`update core.outbox set processed_at = null, attempts = ${attempts}, payload = ${JSON.stringify(row.payload)}::jsonb
             where id = ${row.id}`,
      ),
    );

  const send = (found: Found, moment: PushMoment, ttl: number): Promise<PushResult> | null => {
    const message = pushMessage(found.locale, moment, found.status, found.tracking_number);
    if (found.kind === "app")
      return senders.app?.send({ token: found.endpoint, data: message, ttl }) ?? null;
    return (
      senders.web?.send({
        endpoint: found.endpoint,
        keys: { p256dh: found.p256dh, auth: found.auth },
        payload: JSON.stringify(message),
        ttl,
      }) ?? null
    );
  };

  /** `false`: it failed and is to be tried again, so the later rows of this browser wait. */
  const deliver = async (row: Row): Promise<boolean> => {
    const moment = row.topic.slice("push.".length) as PushMoment;
    const { order_id: order, subscription_id: subscription, at } = row.payload;
    const left = Math.floor(
      (Date.parse(at ?? "") + PROVISIONAL.pushLifeSeconds[moment] * 1000 - now().getTime()) / 1000,
    );
    let status = 0;
    // too old to show (or unreadable: `left` is NaN)
    if (left >= 1) {
      try {
        const found = await db.withWorker(
          async (tx) =>
            (
              await tx.execute(
                sql`select core.push_payload(${order ?? null}::uuid, ${subscription ?? null}::uuid) as p`,
              )
            ).rows[0]!.p as Found | null,
        );
        // no sender for its kind: closed unsent
        const result = found && (await send(found, moment, left));
        if (result) {
          if (result.outcome === "failed") {
            status = result.status;
            throw new Error("push failed");
          }
          if (result.outcome === "gone")
            await db.withWorker((tx) =>
              tx.execute(sql`select core.drop_push_subscription(${subscription}::uuid)`),
            );
        }
      } catch (error) {
        // nothing of the error is logged: it could hold the endpoint. The error tracker writes no message (#32).
        recordJobError(error, "push");
        failures.push(status);
        if (row.attempts < MAX_ATTEMPTS) {
          await reopen(row, row.attempts);
          return false;
        }
      }
    }
    closed += 1;
    return true;
  };

  const done = await Promise.allSettled(
    [...perBrowser.values()].map(async (rows) => {
      let waiting = false;
      for (const row of rows) {
        if (waiting) await reopen(row, row.attempts - 1);
        else waiting = !(await deliver(row));
      }
    }),
  );
  if (failures.length > 0)
    warn(
      JSON.stringify({ event: "worker_push_failed", count: failures.length, statuses: failures }),
    );
  // every send of the pass has ended (stop() waits for them); then a database error goes to the loop
  const broken = done.find((r) => r.status === "rejected");
  if (broken) throw broken.reason;
  return closed;
}
