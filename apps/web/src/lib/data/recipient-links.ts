import type { Locale } from "@fastgo/i18n";
import {
  FINAL_ORDER_STATES,
  FINAL_PARCEL_STATES,
  RECIPIENT_LINK_AFTER_DELIVERY_MS,
} from "@fastgo/domain";
import { mockCashReceipts, type CashReceipt } from "./cash-receipts";
import { mockDelay } from "./delay";
import { readTable, writeRow } from "./mock-db";
import {
  ACCOUNT_ORDERS,
  DELIVERY_CODES,
  RECIPIENT_LINKS,
  STATUS_EVENTS,
  type AccountOrder,
  type DeliveryCode,
  type FailureReason,
  type StatusEvent,
} from "./order-model";
import {
  deliveredAt,
  ratingOf,
  recipientRatingView,
  writeRating,
  type RecipientRatingView,
} from "./rating";
import { computeSlotOffer, type SlotOffer, type SlotWindow } from "./recipient-slots";
import { MOCK_DELIVERY_ATTEMPTS_MAX } from "./mock-rules";
import type { OrderStatus, ParcelStatus } from "./states";

/** The recipient's view of the delivery (SUI-02, R406): their own data only. Codes, millimes and ISO dates; the page owns every word. */
export type RecipientLinkView = {
  trackingNumber: string;
  status: OrderStatus;
  etaUtc: string | null;
  /** SUI-01, R503: the start of the window that `etaUtc` ends; absent or null when it is no window. */
  etaFromUtc?: string | null;
  history: { status: OrderStatus; atUtc: string }[];
  locale: Locale;
  /** The company name of a merchant sender, null otherwise. */
  senderName: string | null;
  /** What the recipient pays in cash at the door; 0 when nothing is due. */
  amountDueMillimes: number;
  address: string;
  landmark: string | null;
  /** The order's delivery instructions, "" when none. */
  instructions: string;
  parcels: {
    position: number;
    status: ParcelStatus;
    deliveryCode: string | null;
    /** R501: its last try failed, it goes back to the sender. */
    noTryLeft: boolean;
  }[];
  /** SUI-03 (D4): the latest failed delivery of a parcel still `delivery_failed`, null when none. */
  lastFailure: { reason: FailureReason; atUtc: string } | null;
  /** SUI-03, R503 (D3): the windows to pick from now, null when there is nothing to pick. */
  slotOffer: SlotOffer | null;
  /** SUI-03, R503: the window already picked, with when. */
  chosenSlot: (SlotWindow & { chosenAtUtc: string }) | null;
  /** SUI-03 (D2): when a position was last shared; the position itself never comes back. */
  positionSharedAtUtc: string | null;
  /** ESP-07: null until a parcel is delivered; `stars` is what the recipient gave. */
  rating: RecipientRatingView | null;
  /** LIV-08: the cash this recipient gave the driver, never what the sender paid. */
  cashReceipts: CashReceipt[];
};

export type { SlotOffer, SlotWindow };

/** What the recipient changes (SUI-03): at least one property. */
export type RecipientLinkUpdate = {
  locale?: Locale;
  landmark?: string;
  position?: { lat: number; lng: number; accuracyM: number };
  slot?: SlotWindow;
  /** ESP-07: one to five stars, the one change after the order has ended. */
  rating?: number;
};

export type RecipientUpdateResult =
  | { status: "found"; link: RecipientLinkView }
  | { status: "not-found" }
  | { status: "unavailable" }
  /** 400, 409 `orderEnded` / `alreadyRated` / `notDelivered` or 422 `slot...`: nothing was written. */
  | {
      status: "refused";
      reason:
        | "invalid"
        | "orderEnded"
        | "slotNotOffered"
        | "slotInvalid"
        | "alreadyRated"
        | "notDelivered";
    };

export type RecipientLinkResult =
  | { status: "found"; link: RecipientLinkView }
  /** Unknown, expired and closed links are one answer: the page never says why. */
  | { status: "not-found" }
  /** Api only: 429, 5xx or a cut. */
  | { status: "unavailable" };

/** Row of fg.mock.recipientLinks, keyed by the token (ADR-3). */
export type RecipientLinkRow = {
  orderCode: string;
  locale: Locale;
  expiresAt: string | null;
  /** Corrected landmark; undefined keeps the order's own (none in the mock). */
  landmark?: string;
  /** Never read back by the link; the mock keeps it so a test can see it was stored (staff routes are not in the mock). */
  position?: { lat: number; lng: number; accuracyM: number; sharedAt: string };
  chosenSlot?: SlotWindow & { chosenAtUtc: string };
  /** Fixtures only: the failure time of the covered parcels, so a scenario stays "recent" (otherwise the event times). */
  failureAt?: string;
};

function systemRandomBytes(n: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(n));
}

/**
 * The recipient link token: 16 random bytes as 22 base64url characters. Random only, so it never
 * contains the tracking code and cannot be guessed from it.
 */
export function mintRecipientToken(
  randomBytes: (n: number) => Uint8Array = systemRandomBytes,
): string {
  const bytes = randomBytes(16);
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  let out = "";
  for (let i = 0; i < 15; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out +=
      alphabet[(n >> 18) & 63]! +
      alphabet[(n >> 12) & 63]! +
      alphabet[(n >> 6) & 63]! +
      alphabet[n & 63]!;
  }
  // The 16th byte: 8 bits, two characters (the last 4 bits are padding zeros).
  const last = bytes[15]!;
  return out + alphabet[last >> 2]! + alphabet[(last & 3) << 4]!;
}

/** Creates the recipient link of an order (no expiry until the order is final) and returns its token. */
export function mintRecipientLink(orderCode: string, locale: Locale, fixedToken?: string): string {
  const links = readTable<RecipientLinkRow>(RECIPIENT_LINKS);
  let token = fixedToken ?? mintRecipientToken();
  while (links[token]) token = mintRecipientToken();
  writeRow<RecipientLinkRow>(RECIPIENT_LINKS, token, { orderCode, locale, expiresAt: null });
  return token;
}

/**
 * R406: once the order is final, its recipient link works for RECIPIENT_LINK_AFTER_DELIVERY_MS more.
 * Sets `expiresAt` on the order's link row, if there is one. `at` is epoch milliseconds.
 */
export function expireRecipientLink(orderCode: string, at: number): void {
  const links = readTable<RecipientLinkRow>(RECIPIENT_LINKS);
  for (const [token, row] of Object.entries(links)) {
    if (row.orderCode !== orderCode) continue;
    writeRow(RECIPIENT_LINKS, token, {
      ...row,
      expiresAt: new Date(at + RECIPIENT_LINK_AFTER_DELIVERY_MS).toISOString(),
    });
  }
}

async function liveRow(token: string, now: number) {
  // loaded here: the fixtures import this file to mint their links, a static import would be a cycle
  const { seedOrderFixtures } = await import("./fixtures/orders");
  seedOrderFixtures();
  const row = readTable<RecipientLinkRow>(RECIPIENT_LINKS)[token];
  if (!row || (row.expiresAt !== null && Date.parse(row.expiresAt) <= now)) return null;
  const order = readTable<AccountOrder>(ACCOUNT_ORDERS)[row.orderCode];
  return order ? { row, order } : null;
}

/** The parcels `delivery_failed` of the order with the time of their latest failure (R502). */
async function failedParcels(row: RecipientLinkRow) {
  const { parcelsOf } = await import("./account-orders");
  const events = Object.values(readTable<StatusEvent>(STATUS_EVENTS));
  return parcelsOf(row.orderCode)
    .filter((p) => p.status === "delivery_failed")
    .map((p) => {
      const times = events
        .filter(
          (e) =>
            e.subjectType === "parcel" && e.subjectId === p.id && e.toStatus === "delivery_failed",
        )
        .map((e) => Date.parse(e.occurredAt));
      const at = row.failureAt ? Date.parse(row.failureAt) : Math.max(0, ...times);
      return { parcel: p, at };
    });
}

async function viewOf(
  row: RecipientLinkRow,
  order: AccountOrder,
  now: number,
): Promise<RecipientLinkView> {
  const { orderHistory, parcelsOf } = await import("./account-orders");
  const parcels = parcelsOf(order.code).filter((p) => p.status !== "canceled");
  const codes = readTable<DeliveryCode>(DELIVERY_CODES);
  // What is still to pay at the door (as the API view): the COD of the parcels not over, the freight while the order is not over
  // and no receipt has it.
  const over = (status: string) =>
    FINAL_PARCEL_STATES.some((s) => s === status) || status === "returning";
  // R501: nobody brings a parcel whose last try failed.
  const dead = (p: (typeof parcels)[number]) =>
    p.status === "delivery_failed" && p.attempts >= MOCK_DELIVERY_ATTEMPTS_MAX;
  const cod = parcels.reduce(
    (sum, p) => sum + (over(p.status) || dead(p) ? 0 : (p.codMillimes ?? 0)),
    0,
  );
  const receipts = mockCashReceipts(order, parcelsOf(order.code));
  const freight =
    order.freightPayer === "recipient" &&
    !FINAL_ORDER_STATES.includes(order.status) &&
    parcels.some((p) => p.status === "handed_over" || (!over(p.status) && !dead(p))) &&
    !receipts.some((r) => r.freightMillimes > 0)
      ? order.totalMillimes
      : 0;
  const failed = await failedParcels(row);
  // Latest failure; on a tie the parcel with the higher position.
  const latest = [...failed].sort((a, b) => a.at - b.at || a.parcel.index - b.parcel.index).at(-1);
  const covered = failed.filter((f) => f.parcel.attempts < MOCK_DELIVERY_ATTEMPTS_MAX);
  return {
    trackingNumber: order.code,
    status: order.status,
    etaUtc: order.etaUtc,
    history: orderHistory(order.code),
    locale: row.locale,
    senderName: null,
    amountDueMillimes: cod + freight,
    address: order.recipient.address,
    landmark: row.landmark ? row.landmark : null,
    instructions: "",
    parcels: parcels.map((p) => {
      const code = codes[p.id];
      const live =
        code && !over(p.status) && (code.expiresAt === null || Date.parse(code.expiresAt) > now);
      const noTryLeft = dead(p);
      return {
        position: p.index,
        status: p.status,
        deliveryCode: live && !noTryLeft ? code.code : null,
        noTryLeft,
      };
    }),
    lastFailure: latest
      ? {
          reason: latest.parcel.failure?.reason ?? "other",
          atUtc: new Date(latest.at).toISOString(),
        }
      : null,
    slotOffer: computeSlotOffer(
      covered.map((f) => f.at),
      now,
    ),
    chosenSlot: row.chosenSlot ?? null,
    positionSharedAtUtc: row.position?.sharedAt ?? null,
    rating: recipientRatingView(order),
    cashReceipts: receipts.filter((r) => r.paidBy === "recipient"),
  };
}

/** Mock of GET /v1/recipient-links/:token. The same rules as the API: a link past its expiry is a not-found, a final or expired code is null. */
export async function lookupRecipientLink(
  token: string,
  now: number = Date.now(),
): Promise<RecipientLinkResult> {
  await mockDelay();
  const live = await liveRow(token, now);
  if (!live) return { status: "not-found" };
  return { status: "found", link: await viewOf(live.row, live.order, now) };
}

const LOCALES: readonly string[] = ["fr", "ar", "en"];
const sameWindow = (a: SlotWindow, b: SlotWindow) =>
  Date.parse(a.startUtc) === Date.parse(b.startUtc) &&
  Date.parse(a.endUtc) === Date.parse(b.endUtc);

/**
 * Mock of PATCH /v1/recipient-links/:token (SUI-03). Same order of checks as the contract: the body, the token, then `landmark`,
 * `position`, `slot` (409 orderEnded; for the slot the replay first, then 422 slotNotOffered / slotInvalid), then `rating`
 * (ESP-07: 409 notDelivered / alreadyRated). Nothing is written
 * unless every field is accepted. A replay (a value equal to the stored one) writes nothing and answers the link.
 */
export async function updateRecipientLink(
  token: string,
  update: RecipientLinkUpdate,
  now: number = Date.now(),
): Promise<RecipientUpdateResult> {
  await mockDelay();
  const keys = Object.keys(update).filter(
    (k) => (update as Record<string, unknown>)[k] !== undefined,
  );
  const { locale, landmark, position, slot, rating } = update;
  const valid =
    keys.length > 0 &&
    keys.every((k) => ["locale", "landmark", "position", "slot", "rating"].includes(k)) &&
    (locale === undefined || LOCALES.includes(locale)) &&
    (landmark === undefined || landmark.length <= 300) &&
    (position === undefined ||
      (Math.abs(position.lat) <= 90 &&
        Math.abs(position.lng) <= 180 &&
        position.accuracyM >= 0 &&
        position.accuracyM <= 100_000)) &&
    (slot === undefined || (Date.parse(slot.startUtc) > 0 && Date.parse(slot.endUtc) > 0)) &&
    (rating === undefined || (Number.isInteger(rating) && rating >= 1 && rating <= 5));
  if (!valid) return { status: "refused", reason: "invalid" };
  const live = await liveRow(token, now);
  if (!live) return { status: "not-found" };
  const { row, order } = live;
  const ended = FINAL_ORDER_STATES.includes(order.status);
  if ((landmark !== undefined || position !== undefined || slot !== undefined) && ended)
    return { status: "refused", reason: "orderEnded" };
  let next: RecipientLinkRow = { ...row };
  if (locale !== undefined) next.locale = locale;
  if (landmark !== undefined) next.landmark = landmark;
  if (position !== undefined) {
    const prev = row.position;
    const same =
      prev &&
      prev.lat === position.lat &&
      prev.lng === position.lng &&
      prev.accuracyM === position.accuracyM;
    // Replay by state, like the API: the same position again keeps its time.
    if (!same) next.position = { ...position, sharedAt: new Date(now).toISOString() };
  }
  if (slot !== undefined && !(row.chosenSlot && sameWindow(row.chosenSlot, slot))) {
    const offer = (await viewOf(row, order, now)).slotOffer;
    if (!offer) return { status: "refused", reason: "slotNotOffered" };
    if (!offer.windows.some((w) => sameWindow(w, slot)))
      return { status: "refused", reason: "slotInvalid" };
    next = {
      ...next,
      chosenSlot: {
        startUtc: slot.startUtc,
        endUtc: slot.endUtc,
        chosenAtUtc: new Date(now).toISOString(),
      },
    };
  }
  let store = false;
  if (rating !== undefined) {
    const stored = ratingOf(order.code);
    if (stored) {
      if (stored.by !== "recipient" || stored.stars !== rating)
        return { status: "refused", reason: "alreadyRated" };
    } else if (deliveredAt(order) === null) {
      return { status: "refused", reason: "notDelivered" };
    } else store = true;
  }
  writeRow<RecipientLinkRow>(RECIPIENT_LINKS, token, next);
  if (store)
    writeRating(order.code, {
      by: "recipient",
      authorId: null,
      stars: rating!,
      tags: [],
      comment: "",
      ratedAtUtc: new Date(now).toISOString(),
    });
  return { status: "found", link: await viewOf(next, order, now) };
}
