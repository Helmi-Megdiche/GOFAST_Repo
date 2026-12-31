import { now } from "../order/clock";
import { NetworkError } from "../api/errors";
import {
  DELIVERY_CODE_DIGITS,
  cashOrderBlocked,
  addressPriceKey,
  isQuoteValid,
  priceKey,
  type PriceLine,
  isSlotInFuture,
  proofLevelFor,
  isValidTrackingCode,
  normalizeTrackingCode,
  randomTrackingCode,
  type RandomBytes,
  splitWhole,
  digest,
} from "@fastgo/domain";
import { fingerprint, type OrderRequest } from "../order/request";
import { servicesOffered } from "../order/steps";
import { readJson, removeKey } from "../storage";
import { isClosedSession, isVerifiedPhoneForSession, returnBalanceMillimes } from "./accounts";
import { mockDelay } from "./delay";
import { FIXTURE_ORDER_CODES } from "./fixtures/orders";
import {
  consumeFailNext,
  FAIL_NEXT_ORDER_REQUEST_KEY,
  FAIL_NEXT_ORDER_RESPONSE_KEY,
  readTable,
  writeRow,
} from "./mock-db";
import {
  ACCOUNT_ORDERS,
  DELIVERY_CODES,
  PARCELS,
  STATUS_EVENTS,
  type DeliveryCode,
  type Parcel,
  type StatusEvent,
} from "./order-model";
import type { StoredOrder as AccountRow } from "./account-orders";
import { isTargetVerified } from "./otp";
import { writeOutbox } from "./outbox";
import { saveRecipient } from "./address-book";
import { mintRecipientLink } from "./recipient-links";
import { canPayOnAccount, getSession } from "./session";
import { MOCK_CODE_VALUE_THRESHOLD_MILLIMES } from "./mock-rules";

/** Mock of POST /v1/orders with an Idempotency-Key header (R202, R203). */
export type OrderError =
  | "idempotencyConflict"
  | "outOfZone"
  | "phoneNotVerified"
  | "quoteExpired"
  // CMD-10, api: the code of the quote was stopped or used up since.
  | "promoInvalid"
  | "quoteNotAccepted"
  | "serviceUnavailable"
  | "paymentNotAllowed"
  | "contractLimit"
  | "codNeedsContract"
  | "tooManyUnconfirmed"
  | "tooManyToRecipient"
  | "invoiceOverdue"
  | "creditLimitExceeded"
  | "accountClosed"
  // BOR8, api: staff suspended this customer.
  | "accountSuspended"
  // CMD-03, api: a guest whose sender phone has a full account.
  | "accountExists"
  | "returnFeeDue"
  | "freightPayerNotAccepted"
  | "slotPast"
  | "termsRequired"
  | "orderInvalid"
  | "accountNotAllowed";

export type CreateOrderResult =
  | { status: "created"; code: string; replay: boolean }
  /** `keyUnchecked` (api): answered before the key was looked up, so it says nothing about it. */
  | { status: "refused"; error: OrderError; keyUnchecked?: true };

/** Moved to lib/api/errors (#20); re-exported so existing imports keep the same class. */
export { NetworkError };

type StoredOrder = {
  code: string;
  idempotencyKey: string;
  fingerprint: string;
  createdAt: string;
  pickup: { startUtc: string; endUtc: string };
  /** Shown on W16 only ("Amel B. a reçu son lien"). Never returned by public tracking. */
  recipientName: string;
};

const ORDERS = "fg.mock.orders";
const KEYS = "fg.mock.idempotency";

/** Codes already used, including the fixtures: a code is never given twice (R203). */
function issuedCodes(): Set<string> {
  return new Set([...FIXTURE_ORDER_CODES, ...Object.keys(readTable<StoredOrder>(ORDERS))]);
}

export function uniqueTrackingCode(randomBytes?: RandomBytes): string {
  const issued = issuedCodes();
  for (;;) {
    const code = randomTrackingCode(randomBytes);
    if (!issued.has(code)) return code;
  }
}

function check(request: OrderRequest, at: number): OrderError | null {
  if (request.sender.zone.status !== "in-zone" || request.recipient.zone.status !== "in-zone")
    return "outOfZone";
  const phone = request.sender.phone;
  if (
    !isTargetVerified({ channel: "sms", value: phone }, "order") &&
    !isVerifiedPhoneForSession(phone)
  ) {
    return "phoneNotVerified";
  }
  if (!servicesOffered(request.sender.zone, request.recipient.zone).includes(request.service.code))
    return "serviceUnavailable";
  if (!isQuoteValid(request.quote, at)) return "quoteExpired";
  const zone = request.recipient.zone;
  const current = priceKey({
    service: request.service.code,
    parcelType: request.parcel.type,
    parcels: request.parcel.weightsG.map((weightG) => ({ weightG })),
    fragile: request.parcel.fragile,
    packaging: request.parcel.packaging,
    zone: zone.zone,
    from: addressPriceKey({ text: request.sender.address, pin: request.sender.pin }),
    to: addressPriceKey({ text: request.recipient.address, pin: request.recipient.pin }),
  });
  if (current !== priceKey(request.quote.input)) return "quoteExpired";
  if (request.acceptedQuoteId !== request.quote.id) return "quoteNotAccepted";
  if (request.payment === "account" && !canPayOnAccount(getSession())) return "paymentNotAllowed";
  // R605: a balance for returned parcels blocks the next orders paid in cash (the domain's rule, as the API: GH-182).
  if (cashOrderBlocked(request.payment, returnBalanceMillimes(getSession()?.accountId ?? null)))
    return "returnFeeDue";
  // R607: a port dû order needs the sender's acceptance of the terms (W15).
  if (FREIGHT_PAYER[request.payment] === "recipient" && !request.freightPayerAccepted)
    return "freightPayerNotAccepted";
  if (!isSlotInFuture(request.sender.slot, at)) return "slotPast";
  if (request.service.code === "scheduled" && !isSlotInFuture(request.service.slot, at))
    return "slotPast";
  if (!request.termsAccepted) return "termsRequired";
  return null;
}

/** The Prompt 3 alias key and the generic failNext key both work; both are consumed. */
function consumeFailNextWithAlias(op: string, aliasKey: string): boolean {
  const alias = readJson(aliasKey) === true;
  if (alias) removeKey(aliasKey);
  return consumeFailNext(op) || alias;
}

/** DELIVERY_CODE_DIGITS random digits, rejection-sampled so every code is equally likely. */
function randomDeliveryCode(): string {
  const modulus = 10 ** DELIVERY_CODE_DIGITS;
  const limit = Math.floor(2 ** 32 / modulus) * modulus; // the largest multiple of modulus in a Uint32
  for (;;) {
    const [n] = crypto.getRandomValues(new Uint32Array(1));
    if (n! < limit) return String(n! % modulus).padStart(DELIVERY_CODE_DIGITS, "0");
  }
}

const FREIGHT_PAYER = {
  cashDelivery: "recipient",
  cashPickup: "sender",
  account: "sender",
} as const;

/**
 * Writes the account order, its parcels with their delivery codes, the first status events, the
 * recipient link and the "trackingLink" SMS in the outbox (ESP-00, R203 R406 R903 R607).
 */
function writeAccountOrder(code: string, request: OrderRequest, at: number): void {
  const session = getSession();
  const iso = new Date(at).toISOString();
  // The person who orders (a team member for a merchant), not the account that owns the order.
  const actor = session?.userId ?? "guest";
  const recipientLocale = request.recipient.smsLanguage;
  const { count, declaredValueMillimes } = request.parcel;
  const weights = request.parcel.weightsG;
  const values =
    declaredValueMillimes == null
      ? Array.from({ length: count }, () => null)
      : splitWhole(declaredValueMillimes, count);
  const strongerProofRequested = false;

  const order: AccountRow = {
    code,
    ownerAccountId: session?.accountId ?? null,
    createdByUserId: session?.userId ?? null,
    createdAt: iso,
    service: request.service.code,
    sender: {
      name: request.sender.name,
      phone: request.sender.phone,
      address: request.sender.address,
      city: null,
    },
    recipient: {
      name: request.recipient.name,
      phone: request.recipient.phone,
      address: request.recipient.address,
      city: null,
    },
    pickupPointId: null,
    recipientLocale,
    status: "received",
    lossReported: false,
    totalMillimes: request.quote.totalMillimes,
    priceLines: Object.entries(request.quote.lines).map(([kind, line]) => ({
      kind: kind as PriceLine,
      unitMillimes: line.unitMillimes,
      count: line.count,
      millimes: line.totalMillimes,
    })),
    surcharges: request.quote.surcharges.map(({ code, amountMillimes }) => ({
      code,
      millimes: amountMillimes,
    })),
    paymentMode: request.payment,
    // R607: the recipient pays the freight on delivery only for "cashDelivery", and the sender
    // accepted the port dû terms on W15 (createOrder refuses the order without it).
    freightPayer: FREIGHT_PAYER[request.payment],
    freightPayerAccepted: request.freightPayerAccepted,
    strongerProofRequested,
    cancel: null,
    etaUtc: null,
  };
  writeRow(ACCOUNT_ORDERS, code, order);
  writeEvent("order", code, null, "received", actor, iso);

  for (let i = 0; i < count; i++) {
    const parcel: Parcel = {
      id: `${code}-p${i + 1}`,
      orderCode: code,
      index: i + 1,
      barcode: `${code}-${i + 1}`,
      size: request.parcel.type,
      weightDeclaredG: weights[i]!,
      weightMeasuredG: null,
      declaredValueMillimes: values[i]!,
      codMillimes: null,
      fragile: request.parcel.fragile,
      proofLevel: proofLevelFor(
        { fragile: request.parcel.fragile, codMillimes: null },
        { totalDeclaredValueMillimes: declaredValueMillimes, strongerProofRequested },
        MOCK_CODE_VALUE_THRESHOLD_MILLIMES,
      ),
      attempts: 0,
      status: "to_collect",
      failure: null,
      proof: null,
    };
    writeRow(PARCELS, parcel.id, parcel);
    writeEvent("parcel", parcel.id, null, "to_collect", actor, iso);
    writeRow<DeliveryCode>(DELIVERY_CODES, parcel.id, {
      parcelId: parcel.id,
      code: randomDeliveryCode(),
      failedAttempts: 0,
      expiresAt: null,
    });
  }

  // CMD-02: "Enregistrer ce destinataire" is kept only now that the order exists, one per phone.
  // Mock only: the api does NOT dedup (its `recipient.save` adds a row each time), so this dedup
  // must not be relied on by anything that also runs on the api (the book screen has none).
  if (session && request.recipient.save) {
    saveRecipient(session, {
      name: request.recipient.name,
      phone: request.recipient.phone,
      address: request.recipient.address,
      landmark: request.recipient.landmark,
      locale: recipientLocale,
    });
  }

  const linkToken = mintRecipientLink(code, recipientLocale);
  writeOutbox({
    ownerAccountId: session?.accountId ?? null,
    orderCode: code,
    channel: "sms",
    template: "trackingLink",
    params: {
      senderName: request.sender.name,
      senderPhone: request.sender.phone,
      trackingCode: code,
      linkToken,
    },
    locale: recipientLocale,
  });
}

function writeEvent(
  subjectType: StatusEvent["subjectType"],
  subjectId: string,
  fromStatus: string | null,
  toStatus: string,
  actorId: string,
  occurredAt: string,
): void {
  const id = crypto.randomUUID();
  writeRow<StatusEvent>(STATUS_EVENTS, id, {
    id,
    subjectType,
    subjectId,
    fromStatus,
    toStatus,
    actorId,
    occurredAt,
  });
}

type KeyRow = { fingerprint: string; code: string };

/** The answer for a key already stored: the same order again, or a conflict if the request differs. */
function replayOf(
  idempotencyKey: string,
  print: string,
  marked: KeyRow | null,
): CreateOrderResult | null {
  const known = readTable<KeyRow>(KEYS)[idempotencyKey] ?? marked;
  if (!known) return null;
  if (known.fingerprint !== print) return { status: "refused", error: "idempotencyConflict" };
  return { status: "created", code: known.code, replay: true };
}

export async function createOrder(
  request: OrderRequest,
  idempotencyKey: string,
  randomBytes?: RandomBytes,
): Promise<CreateOrderResult> {
  await mockDelay();
  if (consumeFailNextWithAlias("createOrder.request", FAIL_NEXT_ORDER_REQUEST_KEY)) {
    throw new NetworkError();
  }
  return withOrderLock(async () => {
    const marked = await markedOrder(idempotencyKey);
    let mark: Promise<void> | undefined;
    try {
      return createOrderNow(request, idempotencyKey, marked, randomBytes, (row) => {
        mark = markOrder(idempotencyKey, row);
      });
    } finally {
      // The next tab may take the lock only once this order can be seen from every tab.
      await mark;
    }
  });
}

function lockManager(): LockManager | undefined {
  return typeof window === "undefined" ? undefined : window.navigator.locks;
}

/**
 * The real server serialises two requests with the same key in its database. The mock does it with
 * a Web Lock shared by every tab of the browser, so two tabs sending the same key at once give one
 * order.
 *
 * GH-171: the lock alone is not enough. Chrome may run two tabs in two processes, and a
 * localStorage write from one tab can reach the other a little later, so the tab that comes
 * second could still read no order for the key, create a second one and write over the first.
 * The lock manager, unlike localStorage, gives every tab the same answer at once: the tab that
 * creates an order also holds a marker lock named after the key until its page is unloaded, and
 * the next tab checks those markers before localStorage. Limit (mock only): two tabs creating
 * orders with different keys within that short delay can still write over each other's rows.
 */
async function withOrderLock<T>(work: () => Promise<T>): Promise<T> {
  const locks = lockManager();
  return locks ? locks.request("fg.mock.createOrder", work) : work();
}

const MARK = "fg.mock.orderKey|";

/**
 * Holds the marker of a new order until the page is unloaded. Resolves once it is held: from then
 * on every tab sees it. Never waits: a name already held, or a refused request, resolves at once
 * (the order is still in localStorage), so the order lock is never kept forever.
 */
function markOrder(idempotencyKey: string, row: KeyRow): Promise<void> {
  const locks = lockManager();
  if (!locks) return Promise.resolve();
  return new Promise((held) => {
    locks
      .request(
        `${MARK}${idempotencyKey}|${row.fingerprint}|${row.code}`,
        { ifAvailable: true },
        (lock) => {
          held();
          return lock ? new Promise<never>(() => {}) : undefined;
        },
      )
      .catch(() => held());
  });
}

/** The order an open tab created for this key, even if this tab's localStorage does not show it yet. */
async function markedOrder(idempotencyKey: string): Promise<KeyRow | null> {
  const locks = lockManager();
  if (!locks) return null;
  const prefix = `${MARK}${idempotencyKey}|`;
  const { held = [] } = await locks.query();
  for (const lock of held) {
    if (!lock.name?.startsWith(prefix)) continue;
    const [fingerprint, code] = lock.name.slice(prefix.length).split("|");
    if (fingerprint && code) return { fingerprint, code };
  }
  return null;
}

function createOrderNow(
  request: OrderRequest,
  idempotencyKey: string,
  marked: KeyRow | null,
  randomBytes: RandomBytes | undefined,
  created: (row: KeyRow) => void,
): CreateOrderResult {
  const at = now();
  // A closed account's stale session never creates an order (R105).
  if (isClosedSession(getSession())) return { status: "refused", error: "accountClosed" };
  // Only the digest is stored: a request's text holds the sender's name and phone (R105).
  const print = digest(fingerprint(request));

  const known = replayOf(idempotencyKey, print, marked);
  if (known) return known;

  const error = check(request, at);
  if (error) return { status: "refused", error };

  const code = uniqueTrackingCode(randomBytes);
  const order: StoredOrder = {
    code,
    idempotencyKey,
    fingerprint: print,
    createdAt: new Date(at).toISOString(),
    pickup: { startUtc: request.sender.slot.startUtc, endUtc: request.sender.slot.endUtc },
    recipientName: request.recipient.name,
  };
  writeRow(ORDERS, code, order);
  writeRow(KEYS, idempotencyKey, { fingerprint: print, code });
  writeAccountOrder(code, request, at);
  created({ fingerprint: print, code });

  if (consumeFailNextWithAlias("createOrder.response", FAIL_NEXT_ORDER_RESPONSE_KEY)) {
    throw new NetworkError();
  }
  return { status: "created", code, replay: false };
}

/**
 * After a lost answer: did the order with this key reach the server? Lets the page offer a new key
 * only when the answer proves no order exists.
 */
export async function findOrderByKey(idempotencyKey: string): Promise<string | null> {
  await mockDelay();
  return (
    readTable<KeyRow>(KEYS)[idempotencyKey]?.code ??
    (await markedOrder(idempotencyKey))?.code ??
    null
  );
}

/** W16 details for an order created on this device, or null (unknown or invalid ?n=). */
export async function getOrderConfirmation(code: string): Promise<{
  code: string;
  pickup: { startUtc: string; endUtc: string };
} | null> {
  await mockDelay(0);
  if (!isValidTrackingCode(code)) return null;
  const order = readTable<StoredOrder>(ORDERS)[normalizeTrackingCode(code)];
  return order
    ? { code: order.code, pickup: order.pickup }
    : null;
}

/** "Bon de commande" (W16): a small static sample PDF marked as an example (decision 20). */
export const ORDER_SLIP_EXAMPLE_PATH = "/examples/bon-de-commande-exemple.pdf";

export async function getOrderSlip(code: string): Promise<{ href: string } | null> {
  return (await getOrderConfirmation(code)) ? { href: ORDER_SLIP_EXAMPLE_PATH } : null;
}
