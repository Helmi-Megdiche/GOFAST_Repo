import { returningCount } from "@/lib/order/progress";
import { exceedsWeightTolerance, normalizeTrackingCode, weightToleranceG } from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import { findById } from "./accounts";
import { amountDueMillimes } from "./amount-due";
import {
  cancelOption,
  mockCancelOffer,
  mockCancelRecord,
  type CancelOffer,
  type CancelRecord,
} from "./cancel-option";
import { mockDelay } from "./delay";
import type { SurchargePart } from "./invoice-model";
import { seedOrderFixtures } from "./fixtures/orders";
import {
  closesAt,
  deliveredAt,
  orderRatingView,
  ratingOf,
  writeRating,
  RATING_COMMENT_MAX,
  type OrderRatingView,
  type RateOrderResult,
  type RatingInput,
} from "./rating";
import { mockCashReceipts, type CashReceipt } from "./cash-receipts";
import { consumeFailNext, readTable, writeRow } from "./mock-db";
import {
  ACCOUNT_ORDERS,
  PARCELS,
  STATUS_EVENTS,
  type AccountOrder,
  type FailureReason,
  type Parcel,
  type StatusEvent,
} from "./order-model";
import { NetworkError, ORDER_SLIP_EXAMPLE_PATH } from "./orders";
import {
  buildOrdersPage,
  periodOf,
  trackingSearched,
  type ListOptions,
  type OrderFilter,
  type OrderRow,
  type OrdersPage,
  type OrdersQuery,
} from "./orders-page";
import type { HomeDashboard, OrderCopyResult } from "./ports";
import type { Session } from "./session";
import { MOCK_WEIGHT_TOLERANCE } from "./mock-rules";
import {
  activePickupMission,
  FINAL_ORDER_STATES,
  type OrderStatus,
  type ParcelStatus,
} from "./states";

/**
 * Readers of the account orders table (ADR-1, R405). The orders of an account are scoped by
 * `session.accountId`: another account's order answers exactly like an unknown code. Every reader
 * seeds the fixture orders first (once per device).
 */

/** The account's orders, newest first. */
export function listAccountOrders(session: Session): StoredOrder[] {
  seedOrderFixtures();
  return Object.values(readTable<StoredOrder>(ACCOUNT_ORDERS))
    .filter((order) => order.ownerAccountId === session.accountId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.code.localeCompare(a.code));
}

export function getAccountOrder(session: Session, code: string): StoredOrder | { notFound: true } {
  seedOrderFixtures();
  const order = readTable<StoredOrder>(ACCOUNT_ORDERS)[normalizeTrackingCode(code)];
  return order && order.ownerAccountId === session.accountId ? order : { notFound: true };
}

/** The parcels of an order, in index order. The caller has already checked the order is hers. */
export function parcelsOf(orderCode: string): Parcel[] {
  seedOrderFixtures();
  return Object.values(readTable<Parcel>(PARCELS))
    .filter((parcel) => parcel.orderCode === orderCode)
    .sort((a, b) => a.index - b.index);
}

/** The order's own events (not its parcels' or missions'), oldest first. */
export function orderHistory(orderCode: string): { status: OrderStatus; atUtc: string }[] {
  seedOrderFixtures();
  return Object.values(readTable<StatusEvent>(STATUS_EVENTS))
    .filter((event) => event.subjectType === "order" && event.subjectId === orderCode)
    .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt))
    .map((event) => ({ status: event.toStatus as OrderStatus, atUtc: event.occurredAt }));
}

// ── Async readers of the client space (C01 to C03). Codes, millimes and ISO dates only. ──────────

export { ORDERS_PAGE_SIZE, monthOf } from "./orders-page";
export type { OrderFilter, OrderRow, OrdersPage, OrdersQuery };

/** What C01 calls "en cours": every order that is not over, including a failed pickup the client may still act on. */
const isOpen = (status: OrderStatus) => !FINAL_ORDER_STATES.includes(status);

const rowOf = (order: StoredOrder): OrderRow => {
  const parcels = parcelsOf(order.code);
  return {
    ...(order.weightPrice?.status === "pending" ? { priceToAnswer: true } : {}),
    ...(parcels.some((p) => p.status === "delivery_failed") ? { deliveryFailed: true } : {}),
    returning: returningCount(parcels.map((p) => p.status)),
    code: order.code,
    recipientName: order.recipient.name,
    service: order.service,
    status: order.status,
    createdAt: order.createdAt,
    totalMillimes: order.totalMillimes,
    codTotalMillimes: codTotal(parcels),
  };
};

const codTotal = (parcels: Parcel[]) => parcels.reduce((sum, p) => sum + (p.codMillimes ?? 0), 0);

/** Mock of GET /v1/orders: the account's orders, filtered and paged. `consumeFailNext("listOrders")` cuts it. */
export async function listOrders(
  session: Session,
  query: OrdersQuery,
  options: ListOptions = {},
): Promise<OrdersPage> {
  await mockDelay();
  if (consumeFailNext("listOrders")) throw new NetworkError();
  const all = listAccountOrders(session).map(rowOf);
  if (!options.bounded || query.filter === "deliveryFailed")
    return buildOrdersPage(all, query, options);
  const period = periodOf(query.month, new Date());
  const rows = all.filter((row) => period.includes(row.createdAt));
  const code = trackingSearched(query.q);
  const found = rows.some((row) => row.code === code)
    ? undefined
    : all.find((row) => row.code === code);
  return buildOrdersPage(rows, query, { pageSize: options.pageSize, found });
}

/** Mock of GET /v1/orders?weight_price=pending: the codes of the orders whose new price waits. */
export async function listPricesToAnswer(session: Session): Promise<string[]> {
  await mockDelay();
  if (consumeFailNext("listOrders")) throw new NetworkError();
  return listAccountOrders(session)
    .filter((order) => order.weightPrice?.status === "pending")
    .map((order) => order.code);
}

/** Mock of POST /v1/orders/{id}/weight-price (R208): the answer to the total that was shown. */
export async function answerWeightPrice(
  session: Session,
  code: string,
  decision: WeightPriceDecision,
  totalMillimes: number,
): Promise<WeightPriceResult> {
  await mockDelay();
  const order = getAccountOrder(session, code);
  if ("notFound" in order) return { status: "notFound" };
  const price = order.weightPrice;
  if (!price || price.status === "accepted" || price.totalMillimes !== totalMillimes)
    return { status: "changed" };
  writeRow<StoredOrder>(ACCOUNT_ORDERS, order.code, {
    ...order,
    ...(decision === "accept" ? { totalMillimes } : {}),
    weightPrice: {
      ...price,
      status: decision === "accept" ? "accepted" : "refused",
      answeredAt: new Date().toISOString(),
    },
  });
  return { status: "answered" };
}

/** Mock of PUT /v1/orders/{id}/rating (ESP-07). The same values again answer as the first time. */
export async function rateOrder(
  session: Session,
  code: string,
  input: RatingInput,
): Promise<RateOrderResult> {
  await mockDelay();
  if (consumeFailNext("rateOrder")) throw new NetworkError();
  const order = getAccountOrder(session, code);
  if ("notFound" in order) return { status: "notFound" };
  const now = Date.now();
  const tags = [...new Set(input.tags)].sort();
  const comment = input.comment.trim().slice(0, RATING_COMMENT_MAX);
  const row = ratingOf(order.code);
  if (row) {
    const same =
      row.by === "customer" &&
      row.stars === input.stars &&
      row.comment === comment &&
      row.tags.join() === tags.join();
    if (!same) return { status: "refused", reason: "alreadyRated" };
    return { status: "rated", rating: orderRatingView(order, now) };
  }
  const ended = deliveredAt(order);
  if (ended === null) return { status: "refused", reason: "notDelivered" };
  if (closesAt(ended) <= now) return { status: "refused", reason: "ratingClosed" };
  writeRating(order.code, {
    by: "customer",
    authorId: session.accountId,
    stars: input.stars,
    tags,
    comment,
    ratedAtUtc: new Date(now).toISOString(),
  });
  return { status: "rated", rating: orderRatingView(order, now) };
}

/** Mock of the data behind C01 (ESP-03). */
export async function getDashboard(session: Session): Promise<HomeDashboard> {
  await mockDelay();
  if (consumeFailNext("listOrders")) throw new NetworkError();
  const all = listAccountOrders(session);
  return {
    firstName: (findById(session.accountId)?.name ?? "").split(" ")[0] ?? "",
    inProgress: all
      .filter((order) => isOpen(order.status))
      .map((order) => ({
        ...rowOf(order),
        etaUtc: order.etaUtc,
        parcelCount: parcelsOf(order.code).filter((p) => p.status !== "canceled").length,
      })),
    lastDeliveries: all
      .filter((order) => FINAL_ORDER_STATES.includes(order.status) && order.status !== "canceled")
      .slice(0, 3)
      .map(rowOf),
    amountDueMillimes: amountDueMillimes(session.accountId),
  };
}

export type TimelineEntry =
  | { kind: "order"; status: OrderStatus; atUtc: string }
  | { kind: "deliveryFailed"; parcelIndex: number; reason: FailureReason | null; atUtc: string };

export type ParcelView = {
  index: number;
  barcode: string;
  size: Parcel["size"];
  fragile: boolean;
  status: ParcelStatus;
  attempts: number;
  weightDeclaredG: number;
  weightMeasuredG: number | null;
  /** Cash to collect at the door for this parcel; 0 when none. */
  codMillimes: number;
  /** R208: the gap tolerated for this parcel, by its order's rule. */
  weightToleranceG: number;
  /** R208: the measured weight is above the declared weight plus the tolerance. */
  weightOverTolerance: boolean;
  failureReason: FailureReason | null;
  /** SUI-05: the proof of delivery, once the parcel is handed over. */
  proof: {
    capturedAt: string;
    codeVerified: boolean;
    /** The photo, then the signature. Empty for a proof by code, and once the images are erased. */
    images: { kind: "photo" | "signature"; src: string }[];
  } | null;
};

/** R208: the price a merchant accepts before the delivery, as the order screens read it. */
export type WeightPriceView = {
  status: "pending" | "refused" | "accepted";
  previousTotalMillimes: number;
  totalMillimes: number;
  askedAt: string;
  /** Null while pending. */
  answeredAt: string | null;
};

/** The stored order: only a fixture sets a new price, the mock weighs nothing. */
export type StoredOrder = AccountOrder & {
  weightPrice?: WeightPriceView;
  surcharges?: SurchargePart[];
};

export type WeightPriceDecision = "accept" | "refuse";

/** `changed`: the price that waited is not this one any more, or none waits: read the order again. */
export type WeightPriceResult = { status: "answered" | "changed" | "running" | "notFound" };

export type PriceLineView = Omit<AccountOrder["priceLines"][number], "millimes"> & {
  millimes: number | null;
};

export type OrderDetail = {
  code: string;
  createdAt: string;
  service: AccountOrder["service"];
  status: OrderStatus;
  etaUtc: string | null;
  /** SUI-01, R503: the start of the window that `etaUtc` ends; absent or null when it is no window. */
  etaFromUtc?: string | null;
  lossReported: boolean;
  /** SUI-05: the proofs of the handed over parcels could not be read. */
  proofsFailed: boolean;
  /** Names and addresses only: a phone is never shown in the client space (privacy rule). */
  sender: { name: string; address: string | null };
  recipient: { name: string; address: string | null };
  /** The price fixed at creation (R204, R206), never priced again. */
  totalMillimes: number;
  /** `millimes` is null for a VAT or stamp line the server has not confirmed yet (shown as [PRIX]). */
  priceLines: PriceLineView[];
  /** R207: the names of the `surcharge` line; absent when it has none. */
  surcharges?: SurchargePart[];
  /** CMD-10: the promo code of the discount line. Absent on the mock and without a code. */
  promoCode?: string;
  /** Cash on delivery of the whole order; 0 when there is none. */
  codTotalMillimes: number;
  paymentMode: AccountOrder["paymentMode"];
  cancel: CancelRecord | null;
  /** What a cancel would do now, with the amount to name. */
  cancelOffer: CancelOffer;
  parcels: ParcelView[];
  /** R208: the new price of a merchant's heavier parcel; null when none was asked. */
  weightPrice: WeightPriceView | null;
  timeline: TimelineEntry[];
  /** ESP-07: asked only once the order is delivered; null otherwise, or when the read failed. */
  rating: OrderRatingView | null;
  /** LIV-08: the cash the driver entered for this order, oldest first. Null: the read failed. */
  cashReceipts: CashReceipt[] | null;
  /** CMD-06: the slip in the page's language. Null hides the button, never an empty link. */
  slipHref: ((locale: Locale) => string) | null;
};

export type OrderDetailResult = { status: "found"; order: OrderDetail } | { status: "notFound" };

/** Mock of GET /v1/orders/{code}. Another account's order answers exactly like an unknown code. */
export async function getOrderDetail(session: Session, code: string): Promise<OrderDetailResult> {
  await mockDelay();
  if (consumeFailNext("getOrder")) throw new NetworkError();
  const order = getAccountOrder(session, code);
  if ("notFound" in order) return { status: "notFound" };
  const parcels = parcelsOf(order.code);
  const failures = Object.values(readTable<StatusEvent>(STATUS_EVENTS)).filter(
    (event) =>
      event.subjectType === "parcel" &&
      event.toStatus === "delivery_failed" &&
      parcels.some((p) => p.id === event.subjectId),
  );
  const timeline: TimelineEntry[] = [
    ...orderHistory(order.code).map((e): TimelineEntry => ({ kind: "order", ...e })),
    ...failures.map((event): TimelineEntry => {
      const parcel = parcels.find((p) => p.id === event.subjectId)!;
      return {
        kind: "deliveryFailed",
        parcelIndex: parcel.index,
        reason: event.reason ?? null,
        atUtc: event.occurredAt,
      };
    }),
  ].sort((a, b) => a.atUtc.localeCompare(b.atUtc));
  return {
    status: "found",
    order: {
      code: order.code,
      createdAt: order.createdAt,
      service: order.service,
      status: order.status,
      etaUtc: order.etaUtc,
      lossReported: order.lossReported,
      proofsFailed: false,
      sender: { name: order.sender.name, address: order.sender.address },
      recipient: { name: order.recipient.name, address: order.recipient.address },
      totalMillimes: order.totalMillimes,
      priceLines: order.priceLines,
      ...(order.surcharges?.length ? { surcharges: order.surcharges } : {}),
      codTotalMillimes: codTotal(parcels),
      paymentMode: order.paymentMode,
      cancel: mockCancelRecord(order.cancel),
      weightPrice: order.weightPrice ?? null,
      cancelOffer: mockCancelOffer(cancelOption(order, activePickupMission(order.code))),
      parcels: parcels.map((p) => ({
        index: p.index,
        barcode: p.barcode,
        size: p.size,
        fragile: p.fragile,
        codMillimes: p.codMillimes ?? 0,
        status: p.status,
        attempts: p.attempts,
        weightDeclaredG: p.weightDeclaredG,
        weightMeasuredG: p.weightMeasuredG,
        weightToleranceG: weightToleranceG(p.weightDeclaredG, MOCK_WEIGHT_TOLERANCE),
        weightOverTolerance: exceedsWeightTolerance(
          p.weightDeclaredG,
          p.weightMeasuredG,
          weightToleranceG(p.weightDeclaredG, MOCK_WEIGHT_TOLERANCE),
        ),
        failureReason: p.failure?.reason ?? null,
        // The mock keeps no picture: none is invented.
        proof: p.proof ? { capturedAt: p.proof.capturedAt, codeVerified: true, images: [] } : null,
      })),
      timeline,
      rating:
        order.status === "delivered" || order.status === "partially_delivered"
          ? orderRatingView(order, Date.now())
          : null,
      cashReceipts: mockCashReceipts(order, parcels),
      slipHref: () => ORDER_SLIP_EXAMPLE_PATH,
    },
  };
}

/** Mock of GET /v1/orders/{id}/copy: from what the mock keeps of an order, the rest empty. */
export async function getOrderCopy(session: Session, code: string): Promise<OrderCopyResult> {
  await mockDelay();
  if (consumeFailNext("getOrder")) throw new NetworkError();
  const order = getAccountOrder(session, code);
  if ("notFound" in order) return { status: "notFound" };
  const parcels = parcelsOf(order.code);
  const address = (text: string) => ({ text, landmark: "", pin: null, zoneId: null });
  const declared = parcels.flatMap((p) => p.declaredValueMillimes ?? []);
  return {
    status: "found",
    copy: {
      sender: {
        name: order.sender.name,
        phone: order.sender.phone ?? "",
        address: address(order.sender.address),
      },
      recipient: {
        name: order.recipient.name,
        phone: order.recipient.phone,
        address: address(order.recipient.address),
        instructions: "",
        smsLanguage: order.recipientLocale,
      },
      parcel: {
        type: parcels[0]?.size ?? "small",
        weightsG: parcels.map((p) => p.weightDeclaredG),
        content: "",
        // The mock splits the order's value between its parcels.
        declaredValueMillimes: declared.length ? declared.reduce((a, b) => a + b, 0) : null,
        fragile: parcels.some((p) => p.fragile),
        packaging: order.priceLines.some((l) => l.kind === "packaging" && l.millimes > 0),
        codMillimes: parcels.map((p) => p.codMillimes ?? 0),
      },
      service: order.service,
    },
  };
}
