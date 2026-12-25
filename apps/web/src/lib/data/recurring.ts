import {
  FAILED_PICKUP_FEE_MILLIMES,
  NEW_ATTEMPT_FEE_MILLIMES,
  nextRecurringDay,
  RETURN_FEE_MILLIMES,
} from "@fastgo/domain";
import { now } from "../order/clock";
import { getAccountOrder, getOrderCopy } from "./account-orders";
import { mockDelay } from "./delay";
import { readTable, writeRow } from "./mock-db";
import type { RecurringCreateInput, RecurringPort, RecurringView, RecurringWrite } from "./ports";
import type { Session } from "./session";

/**
 * CMD-11 on the mock: what is activated is listed, skipped and stopped. No worker runs here, so no
 * day ever waits and no order is made.
 */
const TABLE = "fg.mock.recurring";

type Row = { accountId: string; sourceId: string; createdAt: number; view: RecurringView };

const done: RecurringWrite<null> = { status: "ok", value: null };

const rowsOf = (session: Session) =>
  Object.values(readTable<Row>(TABLE)).filter((row) => row.accountId === session.accountId);

const rowOf = (session: Session, id: string) => rowsOf(session).find((row) => row.view.id === id);

const nextOf = (input: Pick<RecurringView, "weekdays" | "pickupStart" | "pickupEnd">, at: number) =>
  nextRecurringDay(input, at);

function save(row: Row, view: Partial<RecurringView>): RecurringWrite<null> {
  writeRow<Row>(TABLE, row.view.id, { ...row, view: { ...row.view, ...view } });
  return done;
}

async function create(session: Session, input: RecurringCreateInput, key: string) {
  await mockDelay();
  // The same key writes once (R202).
  if (rowOf(session, key)) return done;
  const code = input.sourceOrderId;
  const order = getAccountOrder(session, code);
  if ("notFound" in order) return { status: "refused", reason: "unavailable" } as const;
  const { weekdays, pickupStart, pickupEnd } = input;
  const view: RecurringView = {
    id: key,
    trackingNumber: order.code,
    recipientName: order.recipient.name,
    weekdays: [...weekdays].sort((a, b) => a - b),
    pickupStart,
    pickupEnd,
    service: order.service,
    paymentMode: input.paymentMode,
    agreedTotalMillimes: input.acceptedTotalMillimes,
    agreedFees: {
      retryFeeMillimes: NEW_ATTEMPT_FEE_MILLIMES,
      returnFeeMillimes: RETURN_FEE_MILLIMES,
      travelFeeMillimes: FAILED_PICKUP_FEE_MILLIMES,
    },
    nextDay: nextOf(input, now()),
    waiting: [],
    recentDays: [],
    stopped: false,
  };
  writeRow<Row>(TABLE, key, {
    accountId: session.accountId,
    sourceId: code,
    createdAt: now(),
    view,
  });
  return done;
}

export function mockRecurringPort(): RecurringPort {
  return {
    async list(session) {
      await mockDelay();
      return rowsOf(session)
        .sort(
          (a, b) => Number(a.view.stopped) - Number(b.view.stopped) || b.createdAt - a.createdAt,
        )
        .map((row) => row.view);
    },

    async getCopy(session, id) {
      const row = rowOf(session, id);
      const found = row ? await getOrderCopy(session, row.sourceId) : null;
      if (found?.status !== "found") throw new Error("no source order");
      return found.copy;
    },

    // The mock addresses an order by its number: it serves as the id too.
    async getSource(session, code) {
      const found = await getOrderCopy(session, code);
      const order = getAccountOrder(session, code);
      if (found.status !== "found" || "notFound" in order) return { status: "notFound" };
      return {
        status: "found",
        source: { orderId: order.code, status: order.status, copy: found.copy },
      };
    },

    create,

    async stop(session, id) {
      await mockDelay();
      const row = rowOf(session, id);
      return row ? save(row, { stopped: true, nextDay: null }) : { status: "conflict" };
    },

    async skip(session, id, day) {
      await mockDelay();
      const row = rowOf(session, id);
      const next = row?.view.nextDay;
      if (!row || next?.day !== day) return { status: "conflict" };
      return save(row, {
        nextDay: nextOf(row.view, Date.parse(next.startAt)),
        recentDays: [
          {
            day,
            startAt: next.startAt,
            state: "skipped" as const,
            reason: null,
            trackingNumber: null,
          },
          ...row.view.recentDays,
        ].slice(0, 10),
      });
    },

    orderDay: async () => ({ status: "conflict" }),
  };
}
