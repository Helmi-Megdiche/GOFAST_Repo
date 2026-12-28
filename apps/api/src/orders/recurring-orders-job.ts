import { Logger } from "@nestjs/common";
import { RECURRING_LEAD_MS, samePrice } from "@fastgo/domain";
import { sql } from "drizzle-orm";
import type { Redis } from "../auth/redis.ts";
import { type Db, pgCode } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import type { PricingService } from "../pricing/pricing.service.ts";
import { OrdersRepo } from "./orders.repo.ts";
import type { OrdersPort, OrdersService } from "./orders.service.ts";
import { orderBodyOf, quoteRequestOf, usableCopy, verifiedPhone } from "./recurring-body.ts";
import { agreedOf, type NoOrder, RecurringGone, RecurringRepo } from "./recurring.repo.ts";
import { recurringScope } from "./recurring.service.ts";
import { orderServices } from "./wiring.ts";
import { recordJobError } from "../errors/app-errors.ts";

/** How often the worker looks (PROVISIONAL): a day is made 24 h ahead, give or take this. */
export const RECURRING_EVERY_MS = 60_000;
/** Refusals that only say the world moved during the pass: the next pass decides again. */
const AGAIN = new Set(["quoteChanged", "slotInvalid"]);
const logger = new Logger("worker");

/** What the job needs, all on the APP login: the quote and the order are made as the customer, under the customer's RLS. */
export type RecurringServices = {
  orders: Pick<OrdersService, "create">;
  pricing: Pick<PricingService, "quote">;
  source: Pick<OrdersPort, "copySource" | "readAccount">;
  repo: RecurringRepo;
};

export function recurringServices(deps: {
  db: Db;
  redis: Redis;
  authSecret: string;
  now?: () => Date;
}): RecurringServices {
  const { service, pricing } = orderServices(deps);
  return {
    orders: service,
    pricing,
    source: new OrdersRepo(deps.db),
    repo: new RecurringRepo(deps.db),
  };
}

type Due = { id: string; company_id: string | null; actor_id: string; holder: boolean };

const actorOf = (d: Due): Actor =>
  d.company_id
    ? { userId: d.actor_id, accountId: d.company_id, role: "merchant" }
    : { userId: d.actor_id, accountId: d.actor_id, role: "individual" };

/**
 * CMD-11, R205, R206: one pass. `db` is the worker's login: it only lists what is due. Each recurring order is then handled on its
 * own: one that fails writes nothing and is tried again by the next pass, and never stops the others.
 */
export async function runRecurringOrders(
  db: Db,
  services: RecurringServices,
  now: () => Date = () => new Date(),
  warn: (line: string) => void = (line) => logger.warn(line),
  stopping: () => boolean = () => false,
): Promise<void> {
  const until = new Date(now().getTime() + RECURRING_LEAD_MS).toISOString();
  const due = await db.withWorker(
    async (tx) =>
      (await tx.execute(sql`select * from core.recurring_orders_due(${until}::timestamptz)`))
        .rows as Due[],
  );
  for (const d of due) {
    if (stopping()) return;
    try {
      await handle(services, d, now);
    } catch (error) {
      // the message is not logged: it could hold a phone or an address
      const code = pgCode(error) ?? (error instanceof ApiError ? error.code : "unknown");
      warn(JSON.stringify({ event: "worker_row_error", job: "recurring_orders", row: d.id, code }));
      recordJobError(error, "recurring_orders");
    }
  }
}

async function handle(s: RecurringServices, d: Due, now: () => Date): Promise<void> {
  const actor = actorOf(d);
  const r = await s.repo.row(actor, d.id);
  if (!r || r.stopped) return;
  const at = now();
  const day = r.next;
  const none = (state: NoOrder["state"], reason: string) =>
    s.repo.recordNoOrder(actor, r.id, day.day, { state, reason }, at);
  if (Date.parse(day.startAt) <= at.getTime()) return none("missed", "late");
  if (!d.holder) return none("waiting", "holderGone");
  try {
    const copy = usableCopy(await s.source.copySource(actor, r.sourceOrderId));
    const quote = await s.pricing.quote(
      quoteRequestOf(copy, day.startAt),
      actor.role === "merchant" ? { actor, company: actor.accountId } : null,
    );
    const price = agreedOf(quote.total_millimes, quote.announced_fees);
    // R205: a price or a fee that moved, up or down, needs a new yes.
    if (!samePrice(r.agreed, price)) return await none("waiting", "priceChanged");
    // R102: the phone of who agreed, as it is now
    const phone = verifiedPhone(await s.source.readAccount(actor));
    await s.orders.create(
      actor,
      orderBodyOf(copy, r, day, { id: quote.id, totalMillimes: quote.total_millimes }, phone),
      {
        scope: recurringScope(r.id, day.day),
        recurring: { id: r.id, day: day.day, agree: false },
      },
    );
  } catch (error) {
    // stopped, skipped, made, gone or agreed otherwise meanwhile: nothing is written
    if (error instanceof RecurringGone) return;
    if (!(error instanceof ApiError)) throw error;
    if (error.code === "KEY_REUSED") return;
    const reason = error.fields[0]?.reason;
    if (error.code !== "RULE_REFUSED" || !reason || AGAIN.has(reason)) throw error;
    await none("waiting", reason);
  }
}
