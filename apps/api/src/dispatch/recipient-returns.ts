import { Logger } from "@nestjs/common";
import { sql } from "drizzle-orm";
import {
  DELIVERY_ATTEMPTS_MAX,
  nextOrderOutcome,
  type OrderStatus,
  type ParcelStatus,
} from "@fastgo/domain";
import { BUSY_CODES, type Db, pgCode } from "../db/index.ts";
import type { WorkerWarn } from "../orders/tracking-sms.ts";
import { PROVISIONAL } from "../provisional.ts";

export const RECIPIENT_RETURN_EVERY_MS = 5 * 60_000;
const logger = new Logger("worker");
const LIMIT_CODES = new Set<string>([...BUSY_CODES, "57014"]);

type Candidate = { parcel_id: string; order_id: string; order_status: OrderStatus };
type Snapshot = { order_status: OrderStatus; parcels: { id: string; status: ParcelStatus }[] };

/**
 * SUI-04, R503: a parcel that failed, has a try left, and whose recipient did not answer within `recipientAnswerHours` (no chosen window) goes
 * back (`returning`), through the SQL of the staff return (`core.move_parcel_apply`) with the system as actor. The due test is repeated under
 * the order lock in the definer, so a parcel staff moved meanwhile, or that got a window, is left alone and a second pass does nothing.
 * One savepoint per parcel; a database limit stops the pass (the next retries). Returns how many parcels were moved.
 */
export async function runRecipientReturns(
  db: Db,
  now: () => Date = () => new Date(),
  warn: WorkerWarn = (line) => logger.warn(line),
): Promise<number> {
  return db.withWorker(async (tx) => {
    const at = now();
    const hours = PROVISIONAL.recipientAnswerHours;
    const rows = (
      await tx.execute(
        sql`select * from core.recipient_return_candidates(${at}::timestamptz, ${hours}::integer, ${DELIVERY_ATTEMPTS_MAX}::integer, 50)`,
      )
    ).rows as Candidate[];
    let moved = 0;
    for (const c of rows) {
      try {
        const ok = await tx.transaction(async (sp) => {
          // the locks first, then the outcome from the state under them: a parcel or an order that moved meanwhile cannot skew it
          const snap = (
            (
              await sp.execute(
                sql`select core.recipient_return_snapshot(${c.parcel_id}::uuid) as s`,
              )
            ).rows[0] as { s: Snapshot | null }
          ).s;
          if (!snap) return false;
          const after = snap.parcels.map((p) => (p.id === c.parcel_id ? "returning" : p.status));
          const orderTo = nextOrderOutcome(snap.order_status, after).status;
          const r = await sp.execute(
            sql`select core.recipient_return_parcel(${c.parcel_id}::uuid, ${snap.order_status}, ${orderTo}, ${at}::timestamptz, ${hours}::integer, ${DELIVERY_ATTEMPTS_MAX}::integer) as ok`,
          );
          return (r.rows[0] as { ok: boolean }).ok;
        });
        if (ok) moved += 1;
      } catch (error) {
        const code = pgCode(error) ?? "unknown";
        if (LIMIT_CODES.has(code)) {
          warn(JSON.stringify({ event: "worker_db_limit", job: "recipient_returns", code }));
          break;
        }
        warn(
          JSON.stringify({
            event: "worker_row_error",
            job: "recipient_returns",
            row: c.parcel_id,
            code,
          }),
        );
      }
    }
    return moved;
  });
}
