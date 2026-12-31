import type { components } from "@fastgo/contract";
import {
  cashOrderBlocked,
  addressPriceKey,
  appliedSurcharges,
  canAutoConfirm,
  type HoldReason,
  cancelFeeOf,
  cancelOption,
  checkOrderSlots,
  codAmountsOf,
  codProblem,
  isQuoteValid,
  MAX_PARCEL_WEIGHT_G,
  isStorableTimestamp,
  MAX_PARCELS,
  normalizePhone,
  proofLevelFor,
  randomTrackingCode,
  recipientSlotOffer,
  inOwnWork,
  newAccountProblem,
} from "@fastgo/domain";
import type { CancelFee, NewAccountFacts, OrderStatus, ProofLevel } from "@fastgo/domain";
import { createHash } from "node:crypto";
import { type CopySource, orderCopyOf } from "./order-copy.ts";
import { DELIVERY_CODE_SEAL_INFO, openDeliveryCode } from "../driver/delivery-code-seal.ts";
import type { Keys } from "../auth/crypto.ts";
import { ipKey } from "../auth/ip.ts";
import type { PhoneChecks } from "../auth/phone-check.ts";
import type { RateLimiter } from "../auth/rate-limit.ts";
import { jsonbRefuses } from "../http/text.ts";
import { ApiError, BUSY_FIELDS, type FieldError } from "../http/errors.ts";
import { canonical } from "../http/idempotency.ts";
import { PROVISIONAL } from "../provisional.ts";
import type { Actor } from "../http/session.ts";
import {
  isEmptySearch,
  isStaffRole,
  parseSearch,
  type Search,
  staffOnlyFields,
} from "./staff-search.ts";
import { surchargesAfterEdit, totalOf } from "../pricing/pricing.service.ts";
import type {
  AppliedSurchargeOut,
  Buyer,
  EditPricing,
  PriceSpec,
  Priced,
  ReadQuote,
  Settings,
} from "../pricing/pricing.service.ts";

export type OrderCreate = components["schemas"]["OrderCreate"];
export type OrderOut = components["schemas"]["Order"];
/** `GET /v1/orders/{id}`: the order plus its own events (120b). */
export type OrderDetailOut = components["schemas"]["OrderDetail"];
export type OrderListOut = components["schemas"]["OrderList"];
export type TrackingOut = components["schemas"]["PublicTracking"];
export type RecipientDriverOut = components["schemas"]["DeliveryDriver"];
export type RecipientLinkOut = components["schemas"]["RecipientLink"];
/** What `core.recipient_link_view` returns: the contract's fields, and for each parcel the sealed code (`sealed`) in place of `delivery_code`. */
export type RecipientLinkRaw = Omit<RecipientLinkOut, "parcels"> & {
  parcels: {
    position: number;
    status: RecipientLinkOut["parcels"][number]["status"];
    sealed: string | null;
    no_try_left?: boolean;
  }[];
  /** SUI-03: what `core.recipient_link_extra` adds (the failures, the choices, the position time); the offer is computed here. */
  extra?: RecipientLinkExtra;
};
export type RecipientLinkExtra = {
  ended: boolean;
  /** R501, R503, D2: the order's own values. */
  attempts_max: number;
  answer_hours: number;
  keep_hours: number;
  failed: {
    parcel_id: string;
    attempts: number;
    failure_id: string;
    reason_code: string;
    at: string;
  }[];
  choices: { parcel_id: string; start_at: string; end_at: string; chosen_at: string }[];
  position_shared_at: string | null;
};
export type RecipientLinkUpdateIn = components["schemas"]["RecipientLinkUpdate"];
/** What one PATCH writes (all null: nothing). The database re-checks the order and the ranges; the offer was checked here. */
export type RecipientLinkWrite = {
  locale: string | null;
  landmark: string | null;
  position: { lat: number; lng: number; accuracy_m: number } | null;
  slot: { start_at: string; end_at: string } | null;
  /** ESP-07: the stars of the recipient, stored by `core.recipient_rate` (0145). */
  rating: number | null;
};
/** SUI-02: the token of the personal link is 22 base64url characters (128 random bits); the database keeps its sha256 hex only. */
export const RECIPIENT_TOKEN = /^[A-Za-z0-9_-]{22}$/;
export const recipientTokenHash = (token: string): string =>
  createHash("sha256").update(token).digest("hex");
export type CancelRequestIn = components["schemas"]["CancelRequest"];
export type CancelResultOut = components["schemas"]["CancelResult"];
export type WeightPriceAnswerIn = components["schemas"]["WeightPriceAnswer"];
export type WeightPriceOut = components["schemas"]["WeightPrice"];

/** What `core.lock_order` says about an order, with the two settings: all the API needs to decide (R212, R209). */
export type LockedOrder = {
  status: OrderStatus;
  totalMillimes: number;
  addressUnconfirmed: boolean;
  lines: { kind: string; millimes: number | null }[];
  /** When the driver arrived at the active pickup mission (null: no mission, or not arrived). */
  pickupArrivedAt: string | null;
  cancelFee: CancelFee | null;
  cancelFeeMillimes: number | null;
  canceledAt: string | null;
  settings: { cancelFeeMillimes: number; autoConfirmMaxMillimes: number };
};
/** What the API decided under the lock: nothing to write (replay by state), or the compare-and-set to run. */
export type CancelDecision =
  | { kind: "replay"; fee: CancelFee }
  | { kind: "cancel"; expectedStatus: OrderStatus; fee: CancelFee; feeMillimes: number | null };

/** R104, R211: why `core.account_credit_check` refuses a payment on account; the first that applies. */
export type CreditRefusal = "contractRequired" | "invoiceOverdue" | "creditLimitExceeded";
export type OrderEditIn = components["schemas"]["OrderEdit"];
export type OrderEditOut = components["schemas"]["OrderEditResult"];
type AddressIn = components["schemas"]["AddressInput"];
type Window = { start_at: string; end_at: string };

/** BO-04 (editOrder): an address as the order stores it (its own archived row, 0011). `pin` is x = longitude, y = latitude. */
export type EditAddress = {
  text: string;
  landmark: string;
  pin: { x: number; y: number } | null;
  zoneId: string;
};
/** What `editOrder` reads under the order lock: the stored order as it is, whole, so the API can merge the body into it. */
export type EditStored = {
  status: OrderStatus;
  createdAt: Date;
  /** A pickup mission is proposed, accepted or arrived (not ended). */
  missionOpen: boolean;
  /** The order belongs to a company (a merchant): the COD rule needs it. */
  company: boolean;
  paymentMode: OrderOut["payment_mode"];
  service: OrderOut["service"];
  totalMillimes: number;
  lines: OrderOut["lines"];
  addressUnconfirmed: boolean;
  senderName: string;
  pickupSlot: Window;
  deliverySlot: Window | null;
  pickup: EditAddress;
  recipient: {
    name: string;
    phone: string;
    locale: string;
    instructions: string;
    address: EditAddress;
  };
  parcelType: OrderCreate["parcel"]["type"];
  /** In the stored order of the parcels, with the COD frozen at creation. */
  parcels: { weight_g: number; codMillimes: number }[];
  content: string;
  declaredValueMillimes: number | null;
  /** R401 D8: the order's own threshold, stamped at creation. */
  codeValueThresholdMillimes: number | null;
  fragile: boolean;
  packaging: boolean;
  /** R207: the surcharges of the order by name (`core.orders.surcharges`). */
  surcharges: AppliedSurchargeOut[];
};
/** What a written edit puts in the database, all decided (the order columns hold the merged values; the parties only what changed). */
export type EditWrite = {
  at: Date;
  changed: string[];
  previousTotalMillimes: number;
  totalMillimes: number;
  order: {
    service: OrderOut["service"];
    senderName: string;
    pickupSlot: Window;
    deliverySlot: Window | null;
    /**
     * The new price, or null when it did not change (the stored lines, total and grid date stay as they are). `priceListValidFrom` is null
     * when only the night surcharge moved: the grid date stays.
     */
    price: {
      lines: OrderOut["lines"];
      nullLines: string[];
      priceListValidFrom: Date | null;
      surcharges: AppliedSurchargeOut[];
    } | null;
    departureZoneId: string;
    arrivalZoneId: string;
    addressUnconfirmed: boolean;
    instructions: string;
    content: string;
    fragile: boolean;
    packaging: boolean;
    declaredValueMillimes: number | null;
  };
  parcels: { weight_g: number; size: EditStored["parcelType"]; proofLevel: ProofLevel }[];
  pickup: EditAddress | null;
  delivery: EditAddress | null;
  recipient: { name?: string; phone?: string; locale?: string } | null;
  /** The recipient phone is new: the creation SMS goes again (R903). */
  resendSms: boolean;
};
/** R104, R211: `core.account_credit_check` for the company of the edited order, on the transaction of the edit. */
export type EditCredit = (amountMillimes: number, at: Date) => Promise<CreditRefusal | null>;
export type EditPlan = { result: OrderEditOut; write: EditWrite | null };

/** BO-04 DR06 (PROVISIONAL, the lead's ruling): an order is editable while it waits for its pickup (a pickup_failed one is rescheduled first). */
export const EDITABLE_ORDER_STATUSES: readonly OrderStatus[] = ["received", "confirmed"];
/** DR06 (cahier rights matrix): who may edit an order. The route's roles guard answers 403 first; this is the net. */
export const EDIT_ROLES: readonly string[] = ["agent", "operations", "logistics", "admin"];
type Locale = "fr" | "ar" | "en";

const RECIPIENT_MISS_PREFIX = "recipient-link-miss";
const openOrNull = (key: Buffer, sealed: string): string | null => {
  try {
    return openDeliveryCode(key, sealed);
  } catch {
    return null; // a seal that does not open (wrong key): no code is shown, and nothing is logged
  }
};

/** PROVISIONAL (supervisor, #22): the public tracking, per IP: all calls, then the numbers that do not exist (T11). */
export const TRACKING_LIMITS = {
  perIp: { limit: 120, windowMs: 60_000 },
  misses: { limit: 20, windowMs: 600_000 },
} as const;

/**
 * PROVISIONAL (#733, not in the cahier): the orders one customer places in 24 h, a private account or a company (all its members).
 * The lines of a file count; phone orders of staff and the worker's recurring orders do not. A guest order
 * is not counted either: it takes an SMS code each time, and a phone gets few a day.
 */
export const ORDER_LIMITS = {
  individual: { limit: 30, windowMs: 24 * 60 * 60_000 },
  company: { limit: 2_000, windowMs: 24 * 60 * 60_000 },
} as const;

/**
 * The print of the order's body, kept on the order with its idempotency scope (R202). The same key with another body must never
 * be answered with the order of the first one, even in the hours between the expiry of the key and its purge.
 */
export const bodyHashOf = (keys: Keys, body: OrderCreate): string =>
  keys.mac("order-body", canonical(body));

/** The stored account (RV-19): `role` decides who may ask for COD, never the session's claim alone. */
export type AccountRow = {
  status: string;
  phone: string | null;
  phoneVerified: boolean;
  role: string;
};

/** Who owns an order, and whose suspension is asked: a company, or a private customer's account. */
export type CustomerOwner = { account: string | null; company: string | null };

/**
 * BO-04 (GH-221, P2c): the customer a staff member orders for, as `core.phone_order_customer` says it (the definer read the STORED role of the
 * caller and the stored target). `null` from the port is one answer for an unknown id, a closed account (R105), a staff and a driver account.
 */
export type PhoneCustomer = {
  id: string;
  role: "individual" | "merchant";
  phone: string | null;
  phoneVerified: boolean;
  /** The company that owns a merchant's orders; null for an individual. */
  companyId: string | null;
  /** R605: the unpaid return fees of this customer (0 for a merchant, who has none). */
  returnBalanceMillimes: number;
};

/** DR04: the roles that place an order on behalf of a customer (BO-04): Agent, Operations, Admin. The database reads the stored role again. */
export const PHONE_ORDER_ROLES: readonly string[] = ["agent", "operations", "admin"];

/** Everything the transaction that creates an order needs: all checks are done, nothing is left to decide. */
/** The quote of a create, with the grid the recheck priced it on: the order keeps it (R206). */
export type PricedQuote = ReadQuote & { priceListId: string | null };

export type OrderPlan = {
  scope: string | null;
  at: Date;
  actor: Actor;
  /** BO-04: set for a phone order: the order is owned by this customer, `actor` is the staff member who creates it. */
  customer: PhoneCustomer | null;
  quote: PricedQuote;
  body: OrderCreate;
  freightPayer: "sender" | "recipient";
  /** GH-187: the COD of each parcel, in the order of `body.parcel.parcels` (0 = none). */
  codMillimes: number[];
  /** The proof level of each parcel, same order (`proofLevelFor` with that parcel's COD). */
  proofLevels: ProofLevel[];
  addressUnconfirmed: boolean;
  nullLines: string[];
  /** CLX1 (CMD-06): write the confirmation e-mail to the outbox. False for the merchant file import. */
  confirmationEmail: boolean;
  /** QA5 (PRO-07): the shop's own order number, on a partner order only. */
  shopReference: string | null;
  /** The account phone was proved by this order: mark it verified in the same transaction. */
  markPhoneVerified: boolean;
  /**
   * R605 (GH-182): the return balance blocks a cash order of this actor (a private customer). The insert reads it again under the
   * account lock, as its last check.
   */
  returnFeeApplies: boolean;
  /** R209: asked inside the transaction, after the insert, with the facts read under the lock. True confirms the order. */
  autoConfirm: (facts: LockedOrder, holdReasons: readonly HoldReason[]) => boolean;
  /** R209: the customer's phone was proved before this order, for the reasons written on a held order. */
  verifiedBefore: boolean;
  newTrackingNumber: () => string;
  /** `bodyHashOf` of the request: stored with the scope. */
  bodyHash: string;
  /**
   * CMD-11: the order of one day of a recurring order. The insert locks it, refuses a stopped one or a day decided meanwhile, and writes
   * the day in the same transaction. `agree`: the customer's yes, whose price becomes the agreed one (R205).
   */
  recurring?: { id: string; day: string; agree: boolean };
};

/** BO-03 (GH-221): the staff filters of the list, resolved: `q` is parsed, `at` is the clock (a rule takes the time as an argument). */
export type StaffFilters = {
  search?: Search;
  service?: string[];
  zone?: string;
  driverId?: string;
  /** BOR7 (DR03): the company or the private customer that owns the orders. */
  customerRecordId?: string;
  unassigned?: boolean;
  late?: boolean;
  at: Date;
};

export type ListQuery = {
  status?: string[];
  from?: string;
  to?: string;
  tracking?: string;
  /** R208 (RA9): only the orders whose price waits for the merchant. */
  weight_price?: "pending";
  /** R503 (P01): only the orders with a parcel whose delivery failed and waits for a decision. */
  parcel_status?: "delivery_failed";
  /** SUI-02: with `status`, also the orders with a failed parcel. */
  includeDeliveryFailed?: boolean;
  /** QA5 (PRO-07): the partner list only, the shop's own order number, exactly. */
  reference?: string;
  cursor?: string;
  limit: number;
  /** Set for staff only, and only when a staff filter was sent. */
  staff?: StaffFilters;
};

/** What the controller hands the service: the query as sent. The staff-only names are checked here (a customer gets 400 `staffOnly`). */
export type ListInput = Omit<ListQuery, "staff"> & {
  q?: string;
  service?: string[];
  zone?: string;
  driver_id?: string;
  customer_record_id?: string;
  unassigned?: boolean;
  late?: boolean;
};

/**
 * #181: a guest order's plan: no actor yet (the light account is found or made inside the transaction). `autoConfirmFor`
 * gets whether the phone was proved BEFORE this order (R209: false for an account this order makes, or that staff made).
 */
export type GuestPlan = Omit<
  OrderPlan,
  "actor" | "autoConfirm" | "markPhoneVerified" | "verifiedBefore"
> & {
  guest: { phone: string; name: string; locale: Locale };
  autoConfirmFor: (verifiedBefore: boolean) => OrderPlan["autoConfirm"];
};

/** A 23505 on the idempotency scope: the same order was created by another call of the same key. */
export class ScopeTaken extends Error {}

/** SEC3: whose orders are read, and to which recipient phone. `guestPhone` names a guest, who has no session. */
export type NewAccountWho = {
  company: string | null;
  guestPhone?: string;
  recipientPhone: string;
};
/** SEC3 (R104): the refusal of an order by an account not known yet, or null. Asked before the phone proof, and again by the write. */
export function newAccountRefusal(
  body: Pick<OrderCreate, "parcel">,
  company: string | null,
  facts: NewAccountFacts,
): ApiError | null {
  const cod = (body.parcel.cod_millimes ?? []).some((m) => m > 0);
  const problem = newAccountProblem(
    { company: company !== null, cod },
    facts,
    PROVISIONAL.newAccounts,
  );
  return problem && new ApiError("RULE_REFUSED", [problem]);
}
/** Orders that will be placed before this one and are not written yet: the earlier lines of a file. */
export type OrdersAhead = { orders: number; toRecipient: number };

/** What the service needs from the database. Each method is one transaction. */
export interface OrdersPort {
  /** The order that holds this idempotency scope, with the print of the body it was made from. */
  findByScope(
    actor: Actor,
    scope: string,
  ): Promise<{ order: OrderOut; bodyHash: string | null } | null>;
  readQuote(actor: Actor | null, id: string): Promise<ReadQuote | null>;
  readAccount(actor: Actor): Promise<AccountRow | null>;
  /** CMD-11: what a past order gives to a new one; NOT_FOUND for another account's. */
  copySource(actor: Actor, id: string): Promise<CopySource & Pick<EditStored, "status">>;
  /** BO-04: the customer of a phone order (one transaction, the definer checks the stored role of `actor`). Null: no such customer. */
  phoneCustomer(actor: Actor, customerId: string): Promise<PhoneCustomer | null>;
  /**
   * R104, R211: may this company pay this amount on account now (`core.account_credit_check`, which answers the company's own merchant and the
   * phone-order staff)? Null: yes; else the reason of the refusal.
   */
  accountCreditRefusal(
    actor: Actor,
    companyId: string,
    amountMillimes: number,
    at: Date,
  ): Promise<CreditRefusal | null>;
  /**
   * CMD-10 (`core.promo_code_still_open`): is the code of a quote still open for this customer? Not stopped, no contract, the limits; the
   * dates are the quote's (R205). A guest is named by the phone.
   */
  promoStillOpen(
    actor: Actor | null,
    promoCodeId: string,
    owner: CustomerOwner,
    phone?: string,
  ): Promise<boolean>;
  /** BOR8: whether staff suspended this customer: the company of a merchant's order, else the account of a private customer. */
  suspended(actor: Actor, owner: CustomerOwner): Promise<boolean>;
  /**
   * SEC3 (R104): what the order path must know of an account that is not known yet (`core.new_account_facts`): the company or the person of
   * `actor`; a guest (null) is named by the proved phone.
   */
  newAccountFacts(actor: Actor | null, who: NewAccountWho, at: Date): Promise<NewAccountFacts>;
  /** R605 (GH-182): the actor's unpaid return fees (core.return_balance, its own rows only). */
  returnBalance(actor: Actor): Promise<number>;
  settings(actor: Actor | null): Promise<Settings>;
  /**
   * #181, R101: what the phone has, read only after the right code: no account, a light one (with its unpaid return fees,
   * R605), or a full one.
   */
  phoneAccount(phone: string): Promise<{
    kind: "none" | "light" | "full";
    returnBalanceMillimes: number;
    /** BOR8: the light account is suspended (false for the two other kinds). */
    suspended: boolean;
  }>;
  /**
   * #181 R202: the owner of the order made under a guest scope (`guest:` only), read through a definer: a guest has no
   * actor, and RLS shows nothing to nobody. Null when no order holds that scope.
   */
  guestOrderOwner(scope: string): Promise<string | null>;
  /** One transaction: addresses, recipient, order (tracking number retried in a savepoint), parcels, history, outbox. */
  insert(plan: OrderPlan): Promise<OrderOut>;
  /**
   * #181 B2 (RV-22): ONE transaction: the light account of the sender phone (found or made, 0034), the identity of that
   * account set for the rest of the transaction, then the same insert as `insert`. A failure leaves no account. A full
   * account (a race) is `accountExists` on `sender.phone`.
   */
  insertGuest(plan: GuestPlan): Promise<{ order: OrderOut; accountId: string }>;
  list(actor: Actor, q: ListQuery): Promise<OrderListOut | "badCursor">;
  get(actor: Actor, id: string): Promise<OrderDetailOut | null>;
  tracking(number: string, locale: Locale): Promise<TrackingOut | null>;
  /** SUI-02: the view of a live recipient link (by the hash of its token), or null. */
  recipientLink(tokenHash: string, at: Date): Promise<RecipientLinkRaw | null>;
  /**
   * SUI-03: ONE transaction: lock the order of the link, read the link, let `decide` check the body (it throws a refusal, which rolls back; it
   * answers what to write), write it, read the link again. Null for an unknown, expired or closed link.
   */
  recipientDriver(tokenHash: string, at: Date): Promise<RecipientDriverOut | null>;
  recipientLinkUpdate(
    tokenHash: string,
    at: Date,
    decide: (current: RecipientLinkRaw) => RecipientLinkWrite,
  ): Promise<RecipientLinkRaw | null>;
  /** One transaction: lock the order (then its missions), let `decide` choose, run the compare-and-set. A refusal thrown by `decide` rolls back. */
  cancel(
    actor: Actor,
    id: string,
    decide: (f: LockedOrder) => CancelDecision,
    now: () => Date,
  ): Promise<CancelResultOut>;
  /**
   * BO-04 editOrder: ONE transaction: lock the order (then its missions), read it whole, let `decide` merge the body, price it and refuse
   * (a refusal thrown by `decide` rolls back); a plan with a `write` is written, with its audit entry (R805) and the SMS.
   */
  edit(
    actor: Actor,
    id: string,
    decide: (stored: EditStored, pricing: EditPricing, credit: EditCredit) => Promise<EditPlan>,
  ): Promise<OrderEditOut>;
  /** R208 (RA9): `core.answer_weight_price` locks, checks the stored account, the membership and the total, and writes. */
  answerWeightPrice(
    actor: Actor,
    id: string,
    answer: WeightPriceAnswerIn,
    now: () => Date,
  ): Promise<WeightPriceOut>;
  /** Same for the confirmation: `replay` answers the order as it is, `confirm` runs the compare-and-set. */
  confirm(
    actor: Actor,
    id: string,
    decide: (f: LockedOrder) => "replay" | "confirm",
    now: () => Date,
  ): Promise<OrderOut>;
}

export type OrdersDeps = {
  port: OrdersPort;
  /** The price of the quote's inputs on the grid in force at `at` (the pricing module). */
  priceAt: (spec: PriceSpec, at: Date, buyer?: Buyer) => Promise<Priced>;
  keys: Keys;
  checks: Pick<PhoneChecks, "consume" | "peek">;
  limiter: RateLimiter;
  now?: () => Date;
  newTrackingNumber?: () => string;
};

/**
 * RV-22: PostgreSQL text cannot hold a NUL character (22021, a 500 after the proof was spent), and the contract's `string` allows it.
 * The text fields an order writes, with their path in the body, that contain one.
 */
export function fieldsWithNul(body: OrderCreate): FieldError[] {
  return withNul([
    ["sender.name", body.sender.name],
    ["sender.address.text", body.sender.address.text],
    ["sender.address.landmark", body.sender.address.landmark],
    ["recipient.name", body.recipient.name],
    ["recipient.address.text", body.recipient.address.text],
    ["recipient.address.landmark", body.recipient.address.landmark],
    ["recipient.instructions", body.recipient.instructions],
    ["parcel.content", body.parcel.content],
  ]);
}
const withNul = (
  texts: Array<[string, string | undefined]>,
  refuses = (text: string) => text.includes("\u0000"),
): FieldError[] =>
  texts
    .filter(([, value]) => value !== undefined && refuses(value))
    .map(([name]) => ({ name, reason: "invalid" }));

const secs = (ms: number) => Math.max(1, Math.ceil(ms / 1000));
const refuse = (name: string, reason: string) => new ApiError("RULE_REFUSED", [{ name, reason }]);
const isPromoRefusal = (error: unknown): boolean =>
  error instanceof ApiError && error.fields.some((f) => f.reason === "promoInvalid");
/** The actor of a light account (#181): an individual, the account is its own user. */
const lightActor = (id: string): Actor => ({ userId: id, accountId: id, role: "individual" });
/** Two pins are the same place (the database keeps doubles: a difference below 1e-9 degree is noise, not a move). */
const samePin = (a: { x: number; y: number } | null, b: { x: number; y: number } | null) =>
  a === null || b === null ? a === b : Math.abs(a.x - b.x) < 1e-9 && Math.abs(a.y - b.y) < 1e-9;
const same = <T>(a: T[], b: T[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/** The orders of GH-22 (PR 4b-2a): create, list, get and the public tracking. Cancel and confirm come in 4b-2b. */
export class OrdersService {
  private readonly now: () => Date;
  constructor(private readonly d: OrdersDeps) {
    this.now = d.now ?? (() => new Date());
  }

  // ---- POST /v1/orders --------------------------------------------------------------------------------------

  /**
   * R202, R204, R206, RV-05. Every refusal comes before the first write, and the phone proof (a write to Redis that
   * cannot be undone) is spent after all of them.
   */
  async create(
    actor: Actor,
    body: OrderCreate,
    ctx: {
      scope: string | null;
      guestScope?: string | null;
      confirmationEmail?: boolean;
      shopReference?: string;
      recurring?: OrderPlan["recurring"];
    },
  ): Promise<OrderOut> {
    // BO-04, DR04: `customer_id` is the staff's. Checked first: a customer never reaches a read with it, and staff cannot order for nobody.
    const phone = PHONE_ORDER_ROLES.includes(actor.role);
    // A role of neither list (the guard answers 403 first: this is the net) reads nothing.
    if (!phone && actor.role !== "individual" && actor.role !== "merchant")
      throw new ApiError("ACCESS_DENIED");
    if (!phone && body.customer_id !== undefined)
      throw new ApiError("VALIDATION_FAILED", [{ name: "customer_id", reason: "staffOnly" }]);
    if (phone && body.customer_id === undefined)
      throw new ApiError("VALIDATION_FAILED", [{ name: "customer_id", reason: "required" }]);
    const bodyHash = bodyHashOf(this.d.keys, body);
    const made = await this.madeBefore(actor, ctx, bodyHash);
    if (made) return made;
    let admitted: Awaited<ReturnType<OrdersService["admit"]>>;
    try {
      admitted = await this.admit(actor, body, phone);
    } catch (error) {
      // R202: the first call of this key may have made its order since the look above: that order is the use of the code, so it is the answer.
      const since = isPromoRefusal(error) ? await this.madeBefore(actor, ctx, bodyHash) : null;
      if (since) return since;
      throw error;
    }
    const { at, quote, codMillimes, account, customer, needsProof, returnFeeApplies } = admitted;
    const proofId = body.phone_check_id ?? null;

    // #733: counted after every refusal and before the proof is spent; given back when nothing is written. The worker's
    // recurring orders (`agree: false`) are left out: refused, a day could pass with no order.
    const giveBack =
      !phone && ctx.recurring?.agree !== false ? await this.countOrder(actor) : undefined;

    // 6. The proof, last of all the refusals. A proof for another sender phone lets this order through; the
    // account is marked verified only when the proved phone is the account's own.
    if (needsProof && proofId) {
      // RV-22: a spent proof is never restored. A database failure after this costs the user one more SMS; restoring it could let one proof be used twice.
      if (!(await this.d.checks.consume(proofId, body.sender.phone, "order"))) {
        await giveBack?.();
        throw refuse("phone_check_id", "invalid");
      }
    }

    return this.write(actor, body, ctx.scope, at, quote, codMillimes, {
      giveBack,
      verifiedBefore: account.phoneVerified,
      markPhoneVerified: needsProof && proofId !== null && account.phone === body.sender.phone,
      returnFeeApplies,
      customer,
      confirmationEmail: ctx.confirmationEmail ?? true,
      shopReference: ctx.shopReference ?? null,
      recurring: ctx.recurring,
    });
  }

  /** #733: takes one place of the day's orders, or refuses with 429. Returns what gives the place back. */
  private async countOrder(actor: Actor): Promise<() => Promise<void>> {
    const { limit, windowMs } = ORDER_LIMITS[actor.role === "merchant" ? "company" : "individual"];
    const key = `rl:orders-day:${this.d.keys.mac("orders-day", actor.accountId)}`;
    const giveBack = () => this.d.limiter.undo(key).catch(() => undefined);
    const hit = await this.d.limiter.hit(key, limit, windowMs);
    if (hit.allowed) return giveBack;
    await giveBack();
    throw new ApiError("TOO_MANY_ATTEMPTS", [], Math.max(1, Math.ceil(hit.retryAfterMs / 1000)));
  }

  /**
   * The order an earlier call made with the key of this one (a second call whose first one finished, or lost its lease): it is answered
   * again, no check, no proof spent. Only for the same body: the scope of an order outlives its key by up to the purge interval, and another
   * body with that key is KEY_REUSED, never the old order.
   */
  private async madeBefore(
    actor: Actor,
    ctx: { scope: string | null; guestScope?: string | null },
    bodyHash: string,
  ): Promise<OrderOut | null> {
    // #181 B1 (R202): `guestScope` is the same call made as a guest, before its cookie arrived. Only an order this actor owns is found (RLS:
    // the light account it became).
    for (const scope of [ctx.scope, ctx.guestScope]) {
      const done = scope ? await this.d.port.findByScope(actor, scope) : null;
      if (!done) continue;
      if (done.bodyHash !== bodyHash) throw new ApiError("KEY_REUSED");
      return done.order;
    }
    return null;
  }

  /**
   * MER5 (PRO-02): every check of a signed-in create and its price, with nothing written: what a dry run of an import asks
   * about one line. A body that needs a phone proof and has none is refused like a create.
   */
  async check(
    actor: Actor,
    body: OrderCreate,
    /** SEC3: `placesNone` (a test order, a recurring order being set up): no order comes of it now, so the caps do not apply; the rest does. */
    o: { ahead?: OrdersAhead; placesNone?: boolean } = {},
  ): Promise<void> {
    await this.admit(actor, body, false, o);
  }

  /** MER5 (PRO-02): the order an earlier call made with this scope, so a retried import does not check or create it again. */
  async findCreated(actor: Actor, scope: string): Promise<OrderOut | null> {
    return (await this.d.port.findByScope(actor, scope))?.order ?? null;
  }

  /** Every refusal of a signed-in create that comes before the phone proof is spent, and what the write then needs. */
  private async admit(
    actor: Actor,
    body: OrderCreate,
    phone: boolean,
    o: { ahead?: OrdersAhead; placesNone?: boolean } = {},
  ) {
    const { port } = this.d;
    const at = this.now();
    // 0c. BO-04: the customer of a phone order, before the quote: unknown, closed, staff and driver are one 404.
    let target: PhoneCustomer | null = null;
    const { quote, settings } = await this.checkBody(
      actor,
      body,
      at,
      async () => {
        if (!phone) return;
        target = await port.phoneCustomer(actor, body.customer_id!);
        if (!target) throw new ApiError("NOT_FOUND");
      },
      () => {
        const t = target as PhoneCustomer | null;
        return t
          ? t.role === "merchant"
            ? t.companyId
            : null
          : actor.role === "merchant"
            ? actor.accountId
            : null;
      },
    );
    const customer = target as PhoneCustomer | null;

    // 5. The stored account (RV-19, RV-20): closed is refused; an unverified phone needs the proof. A phone order is for the stored account of
    // the CUSTOMER (the definer read it): R102 has no staff bypass, and staff hold no proof for the customer's phone.
    const account: AccountRow | null = customer
      ? {
          status: "active",
          phone: customer.phone,
          phoneVerified: customer.phoneVerified,
          role: customer.role,
        }
      : await port.readAccount(actor);
    if (!account || account.status !== "active") throw new ApiError("ACCESS_DENIED");
    // BOR8: a suspended customer cannot order. Here, before any proof is asked for or spent; the insert reads it again.
    const owner: CustomerOwner =
      (customer ? customer.role : actor.role) === "merchant"
        ? { account: null, company: customer ? customer.companyId : actor.accountId }
        : { account: customer ? customer.id : actor.userId, company: null };
    if (await port.suspended(actor, owner))
      throw refuse(customer ? "customer_id" : "account", "accountSuspended");
    if (customer && !customer.phoneVerified) throw refuse("customer_id", "phoneNotVerified");
    // CMD-10 (RV-22): the code of the quote, stopped or used up since, refused before the proof is spent; the insert asks again.
    if (quote.promo && !(await port.promoStillOpen(actor, quote.promo.id, owner)))
      throw refuse("promo_code", "promoInvalid");
    // 5b. R605 (GH-182, B1 and S1 of the supervisor): a private customer who owes a return fee cannot order in cash. Read before the
    // phone proof is asked for or spent, so the refusal costs nothing (no SMS for nothing); the insert reads it again under the account lock (the last line).
    const returnFeeApplies = customer
      ? customer.role === "individual"
      : actor.role === "individual";
    if (returnFeeApplies) {
      const owed = customer ? customer.returnBalanceMillimes : await port.returnBalance(actor);
      if (cashOrderBlocked(body.payment_mode, owed)) throw refuse("payment_mode", "returnFeeDue");
    }
    // 5b bis. SEC3 (R104): an account not known yet, before a proof is asked for; the insert asks again under a lock. An agent is the check of
    // a phone order.
    if (!customer) {
      const { company } = owner;
      const facts = await port.newAccountFacts(
        actor,
        { company, recipientPhone: body.recipient.phone },
        at,
      );
      const { orders: ahead, toRecipient } = o.ahead ?? { orders: 0, toRecipient: 0 };
      const refusal = newAccountRefusal(
        body,
        company,
        o.placesNone
          ? { ...facts, recent: 0, waiting: 0, toRecipient: 0 }
          : {
              ...facts,
              recent: facts.recent + ahead,
              waiting: facts.waiting + ahead,
              toRecipient: facts.toRecipient + toRecipient,
            },
      );
      if (refusal) throw refusal;
    }

    // The proof is for the sender's phone: none is needed only when that phone is the account's own and it is verified. A phone order
    // needs none (BO-04): the customer's phone is verified, and the staff member took the order by phone.
    const needsProof = !customer && !(account.phoneVerified && account.phone === body.sender.phone);
    const proofId = body.phone_check_id ?? null;
    // Staff cannot bring an SMS proof for another phone: a phone order's sender phone is the customer account's (R102).
    if (customer && normalizePhone(body.sender.phone) !== normalizePhone(customer.phone ?? ""))
      throw refuse("sender.phone", "phoneRequired");
    if (needsProof && !proofId) throw refuse("phone_check_id", "phoneRequired");

    // 5c. GH-187 (PRO-04, RV-19, RV-22): the COD rule, by the session AND the stored account (see `codOf`).
    const codMillimes = this.codOf(
      body,
      quote,
      settings,
      customer
        ? customer.role === "merchant"
        : actor.role === "merchant" && account.role === "merchant",
    );

    return { at, quote, codMillimes, account, customer, needsProof, returnFeeApplies };
  }

  /**
   * The write of a create, after every refusal: the plan and the insert, with the race of two calls on one key (R202).
   * `verifiedBefore` is the account's phone_verified_at as it was BEFORE this order (R209): the proof of this order never
   * confirms this order. Nothing here refuses the body again (RV-22: the guest's proof is already spent when it runs).
   */
  private async write(
    actor: Actor,
    body: OrderCreate,
    scope: string | null,
    at: Date,
    quote: PricedQuote,
    codMillimes: number[],
    phone: {
      verifiedBefore: boolean;
      markPhoneVerified: boolean;
      returnFeeApplies: boolean;
      customer: PhoneCustomer | null;
      confirmationEmail: boolean;
      shopReference: string | null;
      recurring?: OrderPlan["recurring"];
      /** #733: gives the day's place back. */
      giveBack?: () => Promise<void>;
    },
  ): Promise<OrderOut> {
    const { port } = this.d;
    const base = this.basePlan(body, scope, at, quote, codMillimes);
    const plan: OrderPlan = {
      ...base,
      actor,
      customer: phone.customer,
      markPhoneVerified: phone.markPhoneVerified,
      returnFeeApplies: phone.returnFeeApplies,
      confirmationEmail: phone.confirmationEmail,
      shopReference: phone.shopReference,
      recurring: phone.recurring,
      autoConfirm: this.autoConfirmWith(phone.verifiedBefore),
      verifiedBefore: phone.verifiedBefore,
    };
    try {
      return await port.insert(plan);
    } catch (error) {
      // #733: nothing was written by this call, the order of the same key included
      await phone.giveBack?.();
      if (!(error instanceof ScopeTaken) || !scope) throw error;
      // The same key created the order in another transaction: answer that order (R202).
      const done = await port.findByScope(actor, scope);
      // #193: the other call's order is not visible yet: the "busy" answer, ask again with the same key.
      if (!done) throw new ApiError("STATE_CONFLICT", BUSY_FIELDS);
      if (done.bodyHash !== base.bodyHash) throw new ApiError("KEY_REUSED");
      return done.order;
    }
  }

  /** What every create writes, whoever the actor is (a signed-in person or the light account of a guest). */
  private basePlan(
    body: OrderCreate,
    scope: string | null,
    at: Date,
    quote: PricedQuote,
    codMillimes: number[],
  ): Omit<
    OrderPlan,
    "actor" | "autoConfirm" | "markPhoneVerified" | "returnFeeApplies" | "verifiedBefore"
  > {
    return {
      customer: null,
      confirmationEmail: true,
      shopReference: null,
      scope,
      at,
      quote,
      body,
      freightPayer: body.payment_mode === "cashDelivery" ? "recipient" : "sender",
      codMillimes,
      // A parcel with no COD is `null` for the domain rule (0 means none).
      proofLevels: codMillimes.map((amount) =>
        proofLevelFor(
          { fragile: quote.fragile, codMillimes: amount > 0 ? amount : null },
          {
            totalDeclaredValueMillimes: quote.declaredValueMillimes,
            strongerProofRequested: false,
          },
          quote.codeValueThresholdMillimes,
        ),
      ),
      addressUnconfirmed: !(quote.departurePinned && quote.arrivalPinned),
      nullLines: quote.lines.filter((l) => l.millimes === null).map((l) => l.kind),
      newTrackingNumber: this.d.newTrackingNumber ?? randomTrackingCode,
      bodyHash: bodyHashOf(this.d.keys, body),
    };
  }

  /** R209: the proof of this order marks the account verified for the next orders; it does not confirm this one (#22). */
  private autoConfirmWith(verifiedBefore: boolean): OrderPlan["autoConfirm"] {
    return (f, holdReasons) =>
      canAutoConfirm({
        status: f.status,
        phoneVerified: verifiedBefore,
        accountActive: true,
        addressesPinned: !f.addressUnconfirmed,
        totalMillimes: f.totalMillimes,
        capMillimes: f.settings.autoConfirmMaxMillimes,
        lines: f.lines,
        holdReasons,
      });
  }

  /**
   * GH-187 (PRO-04, RV-19, RV-22): COD only for a merchant. For a signed-in create `merchant` is the session AND the stored
   * account (the order is owned by the session's company, and the database trigger of 0023 refuses COD on an order with no
   * company as the last line); for a guest it is false, so any COD amount is refused before the proof is spent. The cash
   * ceiling counts all the cash of the order: COD total + the price when the payment is cashDelivery or cashPickup (Helmi's
   * rule of 11 Dec). Refusing an order above it is a team decision (#189): our addition, the cahier only sets the ceiling per
   * driver (R304). The ceiling is the admin setting `cash_ceiling_b2b_millimes` (0023). Returns the COD of each parcel (0 = none).
   */
  private codOf(
    body: OrderCreate,
    quote: ReadQuote,
    settings: Settings,
    merchant: boolean,
  ): number[] {
    const parcels = body.parcel.parcels;
    const cod = body.parcel.cod_millimes;
    const codRefusal = codProblem(
      {
        codMillimes: cod,
        parcelCount: parcels.length,
        merchant,
        paymentMode: body.payment_mode,
        orderTotalMillimes: quote.totalMillimes,
      },
      settings.cashCeilingB2bMillimes,
    );
    // A guard only: step 0b already refused a wrong length, so this branch is not reached today.
    if (codRefusal === "length")
      throw new ApiError("VALIDATION_FAILED", [{ name: "parcel.cod_millimes", reason: "length" }]);
    if (codRefusal) throw refuse("parcel.cod_millimes", codRefusal);
    return codAmountsOf(cod, parcels.length);
  }

  /**
   * Steps 0a to 4 of the create: every refusal that needs no account (text, slots, quote, body against the quote, price,
   * payment). Shared by the signed-in create and the guest create (#181), which runs them before it looks at the phone.
   */
  private async checkBody(
    actor: Actor | null,
    body: OrderCreate,
    at: Date,
    beforeQuote?: () => Promise<void>,
    /** R104: the company that would pay on account (the customer's of a phone order, the merchant's own); null when the payer has none. */
    payerCompany: () => string | null = () => null,
  ): Promise<{ quote: PricedQuote; settings: Settings }> {
    const { port } = this.d;
    // 0a. RV-22: text the database cannot hold, refused before anything is spent.
    const nul = fieldsWithNul(body);
    if (nul.length > 0) throw new ApiError("VALIDATION_FAILED", nul);
    // 0b. GH-187: one COD amount per parcel, or none at all (the full COD rule runs below, once the account is read).
    const cod = body.parcel.cod_millimes;
    if (cod !== undefined && cod.length !== body.parcel.parcels.length)
      throw new ApiError("VALIDATION_FAILED", [{ name: "parcel.cod_millimes", reason: "length" }]);

    // 0. The slots (R503): a window that ends before it starts, a delivery slot that is not for `scheduled` (or missing for it), a
    // pickup window already over. Refused here, so the CHECKs of the database never see them and the proof is not spent.
    const slots = checkOrderSlots(
      {
        serviceCode: body.service.code,
        serviceSlot: body.service.slot,
        pickupSlot: body.sender.slot,
      },
      at.getTime(),
    );
    if (slots.length > 0) throw new ApiError("RULE_REFUSED", slots);
    await beforeQuote?.();

    // 1. The quote: unknown (or purged, 24 h after its expiry) is 404, expired is 410.
    const quote = await port.readQuote(actor, body.quote_id);
    if (!quote) throw new ApiError("NOT_FOUND");
    if (!isQuoteValid({ expiresAt: quote.expiresAt.toISOString() }, at.getTime()))
      throw new ApiError("QUOTE_EXPIRED");

    // 2. The body is the quote: parcels, service, packaging and the two addresses.
    const settings = await port.settings(actor);
    const parcels = body.parcel.parcels;
    if (parcels.length > Math.min(settings.maxParcels, MAX_PARCELS))
      throw refuse("parcel.parcels", "tooManyParcels");
    const changed: FieldError[] = [];
    if (
      !same(
        parcels.map((p) => p.weight_g),
        quote.parcels.map((p) => p.weight_g),
      )
    )
      changed.push({ name: "parcel.parcels", reason: "quoteChanged" });
    if (body.service.code !== quote.service)
      changed.push({ name: "service.code", reason: "quoteChanged" });
    if (body.parcel.type !== quote.parcelType)
      changed.push({ name: "parcel.type", reason: "quoteChanged" });
    if ((body.parcel.packaging ?? false) !== quote.packaging)
      changed.push({ name: "parcel.packaging", reason: "quoteChanged" });
    if ((body.parcel.fragile ?? false) !== quote.fragile)
      changed.push({ name: "parcel.fragile", reason: "quoteChanged" });
    if ((body.parcel.declared_value_millimes ?? null) !== quote.declaredValueMillimes)
      changed.push({ name: "parcel.declared_value_millimes", reason: "quoteChanged" });
    // R207 (ADM4): the night was decided for the quote's slot start. A quote made without one holds no night: a slot that carries one now is
    // refused the same way. Both before the phone proof is spent.
    const start = body.sender.slot.start_at;
    const otherSlot = quote.pickupStartAt
      ? Date.parse(start) !== quote.pickupStartAt.getTime()
      : appliedSurcharges(settings.surcharges, start).some((s) => s.code === "night");
    if (otherSlot) changed.push({ name: "sender.slot", reason: "quoteChanged" });
    if (changed.length > 0) throw new ApiError("RULE_REFUSED", changed);
    const keyOf = (a: { text: string; pin?: { x: number; y: number } | null }) =>
      this.d.keys.mac("quote-address", addressPriceKey({ text: a.text, pin: a.pin ?? null }));
    const wrong: FieldError[] = [];
    if (keyOf(body.sender.address) !== quote.departureKeyHash)
      wrong.push({ name: "sender.address", reason: "addressMismatch" });
    if (keyOf(body.recipient.address) !== quote.arrivalKeyHash)
      wrong.push({ name: "recipient.address", reason: "addressMismatch" });
    if (wrong.length > 0) throw new ApiError("RULE_REFUSED", wrong);

    // 3. The grid of today gives the quote's price and date, then the total the customer saw (RV-05, R206). The grid is the one of the
    // company of the order (a guest and an individual: the general one).
    const company = actor ? payerCompany() : null;
    const priced = await this.d.priceAt(
      {
        service: quote.service,
        parcelType: quote.parcelType,
        parcels: quote.parcels,
        fragile: quote.fragile,
        packaging: quote.packaging,
        departureZoneId: quote.departureZoneId,
        arrivalZoneId: quote.arrivalZoneId,
        // R205: the surcharges of the quote are held, whatever is in force now.
        heldSurchargeMillimes: quote.surcharges.reduce((sum, s) => sum + s.millimes, 0),
        // CMD-10: the terms of the quote's promo code are held too.
        promo: quote.promo?.terms ?? null,
      },
      at,
      actor && company ? { actor, company } : null,
    );
    if (
      priced.totalMillimes !== quote.totalMillimes ||
      priced.priceListValidFrom.getTime() !== quote.priceListValidFrom.getTime()
    )
      throw refuse("quote_id", "quoteChanged");
    if (body.accepted_total_millimes !== quote.totalMillimes)
      throw refuse("accepted_total_millimes", "quoteChanged");

    // 4. Payment (R104, MER1): on account only for a member of a company with an approved contract (a guest and a private customer have none),
    // with no late invoice and within its limit (R211, MER3); checked here, before the phone proof is read or spent, and again by the write.
    // Freight due needs the acceptance (R607).
    if (body.payment_mode === "account") {
      if (!actor || !company) throw refuse("payment_mode", "contractRequired");
      const refusal = await port.accountCreditRefusal(actor, company, quote.totalMillimes, at);
      if (refusal) throw refuse("payment_mode", refusal);
    }
    if (body.payment_mode === "cashDelivery" && body.freight_payer_accepted !== true)
      throw refuse("freight_payer_accepted", "freightPayerRequired");

    return { quote: { ...quote, priceListId: priced.listId }, settings };
  }

  // ---- POST /v1/orders with no session: the guest (#181, CMD-03) -------------------------------------------

  /**
   * CMD-03, R101, R102. Every refusal of the body comes first (the same as a signed-in create, COD included: a guest is never
   * a merchant), then the proof is read WITHOUT spending it. Only then is the phone looked at (R101: nothing before the right
   * code says whether a phone has an account). A full account is refused with the proof kept (RV-31), and so is a light
   * account that owes a return fee for a cash order (R605). Otherwise the proof is spent, the light account found or created,
   * and the order made as that account in ONE transaction. The caller opens the session.
   */
  async createAsGuest(
    body: OrderCreate,
    ctx: { scope: string | null; locale: Locale },
  ): Promise<{ order: OrderOut; accountId: string; replay: boolean }> {
    const { port } = this.d;
    // BO-04, DR04: `customer_id` is the staff's; a guest is no staff either (same field and reason as a customer). First: nothing is read or written.
    if (body.customer_id !== undefined)
      throw new ApiError("VALIDATION_FAILED", [{ name: "customer_id", reason: "staffOnly" }]);
    const bodyHash = bodyHashOf(this.d.keys, body);
    const made = await this.guestMadeBefore(ctx.scope, bodyHash);
    if (made) return made;
    const at = this.now();
    const { quote, settings } = await this.checkBody(null, body, at);
    // GH-187: the COD rule with `merchant: false`, before the proof is read (a COD body would reach the trigger of 0023 after the spend).
    const codMillimes = this.codOf(body, quote, settings, false);
    const proofId = body.phone_check_id ?? null;
    if (!proofId) throw refuse("phone_check_id", "phoneRequired");
    if (!(await this.d.checks.peek(proofId, body.sender.phone, "order")))
      throw refuse("phone_check_id", "invalid");
    // R101 (supervisor, #181 choice A): the phone is the problem, not the proof: 422 on `sender.phone`, the proof kept.
    const phone = await port.phoneAccount(body.sender.phone);
    if (phone.kind === "full") throw refuse("sender.phone", "accountExists");
    // BOR8: the light account of this phone is suspended: refused after the right code (R101), the proof kept.
    if (phone.suspended) throw refuse("account", "accountSuspended");
    // R605 (GH-182): a light account that owes a return fee cannot order in cash again by asking for a new code. Read after the
    // right code (the balance of a phone is never shown before it) and refused before the spend (RV-22); the insert reads it
    // again under the account lock as the last line.
    if (phone.kind === "light" && cashOrderBlocked(body.payment_mode, phone.returnBalanceMillimes))
      throw refuse("payment_mode", "returnFeeDue");
    // SEC3: after the right code (R101), the proof kept; the insert asks again.
    const unknown = newAccountRefusal(
      body,
      null,
      await port.newAccountFacts(
        null,
        {
          company: null,
          guestPhone: body.sender.phone,
          recipientPhone: body.recipient.phone,
        },
        at,
      ),
    );
    if (unknown) throw unknown;
    // CMD-10: after the right code (R101: the limit of a phone is never told before it), the proof kept.
    if (
      quote.promo &&
      !(await port.promoStillOpen(
        null,
        quote.promo.id,
        { account: null, company: null },
        body.sender.phone,
      ))
    ) {
      // R202: as in `create`: the order this same call made meanwhile is the use of the code.
      const since = await this.guestMadeBefore(ctx.scope, bodyHash);
      if (since) return since;
      throw refuse("promo_code", "promoInvalid");
    }
    // RV-22: spent before the first write; a failure after this costs one more SMS, never a second use of the proof.
    if (!(await this.d.checks.consume(proofId, body.sender.phone, "order")))
      throw refuse("phone_check_id", "invalid");
    // B2: the light account and the order in ONE transaction. The checks above ran with this `at` and this quote: the write
    // does not run them again (RV-22). A light account made by THIS order, or made by staff (BOR7), was not verified
    // before it (R209: no self-confirmation); one that ordered before was.
    const plan: GuestPlan = {
      ...this.basePlan(body, ctx.scope, at, quote, codMillimes),
      returnFeeApplies: true,
      guest: { phone: body.sender.phone, name: body.sender.name, locale: ctx.locale },
      autoConfirmFor: (verifiedBefore) => this.autoConfirmWith(verifiedBefore),
    };
    try {
      const done = await port.insertGuest(plan);
      return { ...done, replay: false };
    } catch (error) {
      if (!(error instanceof ScopeTaken) || !ctx.scope) throw error;
      // Another call of the same key made the order (the account of this one rolled back with it): answer that order.
      const owner = await port.guestOrderOwner(ctx.scope);
      const found = owner ? await port.findByScope(lightActor(owner), ctx.scope) : null;
      // #193: the other call's order is not visible yet: the "busy" answer, ask again with the same key.
      if (!owner || !found) throw new ApiError("STATE_CONFLICT", BUSY_FIELDS);
      if (found.bodyHash !== plan.bodyHash) throw new ApiError("KEY_REUSED");
      return { order: found.order, accountId: owner, replay: true };
    }
  }

  /**
   * R202 first (B1): an order already made with this scope (a retry whose first answer was lost, after the interceptor's lease) is answered
   * again, before the proof is read: it was spent by the first call. Its owner comes from a definer (a guest has no actor); the order is then
   * read as that owner. No new session for a replay.
   */
  private async guestMadeBefore(
    scope: string | null,
    bodyHash: string,
  ): Promise<{ order: OrderOut; accountId: string; replay: boolean } | null> {
    const owner = scope ? await this.d.port.guestOrderOwner(scope) : null;
    const done = scope && owner ? await this.d.port.findByScope(lightActor(owner), scope) : null;
    if (!owner || !done) return null;
    if (done.bodyHash !== bodyHash) throw new ApiError("KEY_REUSED");
    return { order: done.order, accountId: owner, replay: true };
  }

  // ---- GET /v1/orders, GET /v1/orders/{id} ------------------------------------------------------------------

  async list(actor: Actor, input: ListInput): Promise<OrderListOut> {
    const {
      q: text,
      service,
      zone,
      driver_id: driverId,
      customer_record_id: customerRecordId,
      unassigned,
      late,
      ...rest
    } = input;
    const sent = staffOnlyFields({
      q: text,
      service,
      zone,
      driver_id: driverId,
      customer_record_id: customerRecordId,
      unassigned,
      late,
    });
    // BO-03, DR04: the staff filters are for staff. A customer or a merchant who sends one is refused, `false` included.
    if (!isStaffRole(actor.role) && sent.length > 0)
      throw new ApiError(
        "VALIDATION_FAILED",
        sent.map((name) => ({ name, reason: "staffOnly" })),
      );
    const q: ListQuery = { ...rest };
    // RV-22: PostgreSQL text cannot hold a NUL (22021): `q` with one is a 400 here, not a 500 from the query.
    if (text?.includes("\u0000"))
      throw new ApiError("VALIDATION_FAILED", [{ name: "q", reason: "invalid" }]);
    if (sent.length > 0) {
      const search = text === undefined ? undefined : parseSearch(text);
      // Nothing can answer this `q` (1 or 2 characters, no tracking prefix): an empty page, as the contract says, not a 400.
      if (search && isEmptySearch(search)) return { items: [], next_cursor: null };
      q.staff = {
        search,
        service,
        zone,
        driverId,
        customerRecordId,
        unassigned,
        late,
        at: this.now(),
      };
    }
    // RV-22: a date the database cannot read (year 0000) is a 400 here, not a 500 from the cast.
    const bad = (["from", "to"] as const).filter(
      (k) => q[k] !== undefined && !isStorableTimestamp(`${q[k]}T00:00:00Z`),
    );
    if (bad.length > 0)
      throw new ApiError(
        "VALIDATION_FAILED",
        bad.map((name) => ({ name, reason: "invalid" })),
      );
    const page = await this.d.port.list(actor, q);
    if (page === "badCursor")
      throw new ApiError("VALIDATION_FAILED", [{ name: "cursor", reason: "invalid" }]);
    return page;
  }

  /** Another account's order, like an unknown one, is 404 (the RLS shows an owner only their own). */
  async get(actor: Actor, id: string): Promise<OrderDetailOut> {
    const order = await this.d.port.get(actor, id);
    if (!order) throw new ApiError("NOT_FOUND");
    return order;
  }

  /** CMD-11: what the customer typed, to start a new order from. Read only: the price is the one of the new quote (R205, R206). */
  async copy(actor: Actor, id: string): Promise<components["schemas"]["OrderCopy"]> {
    return orderCopyOf(await this.d.port.copySource(actor, id));
  }

  // ---- POST /v1/orders/{id}/cancel and /confirm (4b-2b) ------------------------------------------------------------------

  /**
   * R212, RV-05, R202 (replay by state). Everything is decided under the lock of `core.lock_order`; the definer only
   * compares and sets. Refusals write nothing.
   */
  async cancel(actor: Actor, id: string, body: CancelRequestIn): Promise<CancelResultOut> {
    const staff = actor.role !== "individual" && actor.role !== "merchant";
    return this.d.port.cancel(
      actor,
      id,
      (f) => {
        // Already canceled: the stored fee, whatever `accepted_fee` says, no new event.
        if (f.status === "canceled" && f.cancelFee) return { kind: "replay", fee: f.cancelFee };
        if (!inOwnWork(actor.role, f.status)) throw new ApiError("ACCESS_DENIED"); // DR06
        const option = cancelOption(
          { status: f.status },
          f.pickupArrivedAt ? { arrivedAt: f.pickupArrivedAt } : null,
        );
        if (option === "claimOnly")
          throw new ApiError("STATE_CONFLICT", [{ name: "status", reason: "claimOnly" }]);
        const fee = cancelFeeOf(option);
        if (fee === null)
          throw new ApiError("STATE_CONFLICT", [{ name: "status", reason: "notCancellable" }]);
        // A customer accepts the fee they saw: any difference needs a new consent. Staff cancel free by default, or record
        // the fee that applies on purpose (Q10): the choice is kept with their id.
        const accepted = body.accepted_fee;
        const allowed = staff ? accepted === "none" || accepted === fee : accepted === fee;
        if (!allowed) throw refuse("accepted_fee", "feeRequired");
        const chosen: CancelFee = staff ? accepted : fee;
        const feeMillimes = chosen === "applies" ? f.settings.cancelFeeMillimes : null;
        // GH-152 RV-05: a fee is accepted with the amount shown, read under the same lock. A changed setting, a missing
        // amount or an amount sent without a fee needs a new consent. The client's number is only compared, never charged.
        const shown = body.accepted_fee_millimes ?? null;
        if (shown !== feeMillimes) throw refuse("accepted_fee_millimes", "feeRequired");
        return { kind: "cancel", expectedStatus: f.status, fee: chosen, feeMillimes };
      },
      this.now, // read by the repo after the lock, not here: a call that waits for the lock must not carry an earlier time (R406)
    );
  }

  /** R208 (RA9): the merchant answers the price of the measured weight. Replay by state; every check is the database's, under the lock. */
  async answerWeightPrice(
    actor: Actor,
    id: string,
    body: WeightPriceAnswerIn,
  ): Promise<WeightPriceOut> {
    return this.d.port.answerWeightPrice(actor, id, body, this.now);
  }

  /** R209: an agent confirms what the system did not. A confirmed order answers 200 again; any other state is 409. */
  async confirm(actor: Actor, id: string): Promise<OrderOut> {
    return this.d.port.confirm(
      actor,
      id,
      (f) => {
        if (f.status === "confirmed") return "replay";
        if (f.status !== "received")
          throw new ApiError("STATE_CONFLICT", [
            { name: "status", reason: "notWaitingForConfirmation" },
          ]);
        return "confirm";
      },
      this.now,
    );
  }

  // ---- PATCH /v1/orders/{id} ---------------------------------------------------------------------------------

  /**
   * BO-04, DR06, R201, R204, R206, RV-05. Everything is read and decided under the order lock; every refusal comes before the first write.
   * With `accepted_total_millimes: null` nothing is written. A body that changes nothing is answered as applied (replay by state).
   */
  async edit(actor: Actor, id: string, body: OrderEditIn): Promise<OrderEditOut> {
    if (!EDIT_ROLES.includes(actor.role)) throw new ApiError("ACCESS_DENIED");
    // RV-22: text the database cannot hold is refused before anything is read (`core.edit_order` takes the texts as `jsonb`).
    const texts: Array<[string, string | undefined]> = [
      ["sender.name", body.sender?.name],
      ["sender.address.text", body.sender?.address?.text],
      ["sender.address.landmark", body.sender?.address?.landmark],
      ["recipient.name", body.recipient?.name],
      ["recipient.address.text", body.recipient?.address?.text],
      ["recipient.address.landmark", body.recipient?.address?.landmark],
      ["recipient.instructions", body.recipient?.instructions],
      ["parcel.content", body.parcel?.content],
    ];
    const bad = withNul(texts, jsonbRefuses);
    if (bad.length > 0) throw new ApiError("VALIDATION_FAILED", bad);
    return this.d.port.edit(actor, id, (stored, pricing, credit) =>
      this.decideEdit(actor.role, body, stored, pricing, credit),
    );
  }

  private async decideEdit(
    role: Actor["role"],
    body: OrderEditIn,
    s: EditStored,
    pricing: EditPricing,
    credit: EditCredit,
  ): Promise<EditPlan> {
    const at = this.now();
    // 0. DR06: whose work the order is, on the status read under the lock, before any state check.
    if (!inOwnWork(role, s.status)) throw new ApiError("ACCESS_DENIED");
    // 1. The state (RV-01: read under the lock, whatever the body is).
    if (!EDITABLE_ORDER_STATUSES.includes(s.status))
      throw new ApiError("STATE_CONFLICT", [{ name: "status", reason: "notEditable" }]);
    if (s.missionOpen)
      throw new ApiError("STATE_CONFLICT", [{ name: "status", reason: "missionOpen" }]);

    const changed: string[] = [];
    const sameWindow = (a: Window, b: Window) =>
      Date.parse(a.start_at) === Date.parse(b.start_at) &&
      Date.parse(a.end_at) === Date.parse(b.end_at);
    const diff = <T>(name: string, now: T | undefined, before: T): T => {
      if (now === undefined) return before;
      if (now !== before) changed.push(name);
      return now;
    };

    // 2. The slots (R503), by the rule of the create, when one of the three fields moves.
    const code = diff("service.code", body.service?.code, s.service);
    const pickupSlot = body.sender?.slot ?? s.pickupSlot;
    if (body.sender?.slot && !sameWindow(body.sender.slot, s.pickupSlot))
      changed.push("sender.slot");
    // Away from `scheduled`, the stored slot goes with it (a slot only exists for that service).
    const deliverySlot =
      body.service?.slot === undefined
        ? code === "scheduled"
          ? s.deliverySlot
          : null
        : body.service.slot;
    if (
      body.service?.slot !== undefined &&
      !(body.service.slot === null || s.deliverySlot === null
        ? body.service.slot === s.deliverySlot
        : sameWindow(body.service.slot, s.deliverySlot))
    )
      changed.push("service.slot");
    if (["sender.slot", "service.code", "service.slot"].some((n) => changed.includes(n))) {
      const slots = checkOrderSlots(
        { serviceCode: code, serviceSlot: deliverySlot, pickupSlot },
        at.getTime(),
      );
      if (slots.length > 0) throw new ApiError("RULE_REFUSED", slots);
    }

    // 3. The addresses (R201): an address is replaced whole; it counts as changed when its text, landmark, pin or zone differs.
    const wrong: FieldError[] = [];
    const place = async (
      name: "sender" | "recipient",
      sent: AddressIn | undefined,
      stored: EditAddress,
    ): Promise<{ address: EditAddress; pinned: boolean; moved: boolean; zoneMoved: boolean }> => {
      const keep = { address: stored, pinned: stored.pin !== null, moved: false, zoneMoved: false };
      if (!sent) return keep;
      const landmark = sent.landmark ?? "";
      const pin = sent.pin ?? null;
      const samePlace =
        sent.text === stored.text && landmark === stored.landmark && samePin(pin, stored.pin);
      if (samePlace && (sent.zone_id === undefined || sent.zone_id === stored.zoneId)) return keep;
      const found = await pricing.resolveAddress({ ...sent, landmark, pin });
      if (typeof found === "string") {
        wrong.push({ name: `${name}.address`, reason: found });
        return keep;
      }
      const address = { text: sent.text, landmark, pin, zoneId: found.zoneId };
      const moved = !(samePlace && found.zoneId === stored.zoneId);
      if (moved) changed.push(`${name}.address`);
      return { address, pinned: found.pinned, moved, zoneMoved: found.zoneId !== stored.zoneId };
    };
    const pickup = await place("sender", body.sender?.address, s.pickup);
    const delivery = await place("recipient", body.recipient?.address, s.recipient.address);
    if (wrong.length > 0) throw new ApiError("RULE_REFUSED", wrong);

    // 4. The parcels: the count never changes; the weights are the ones of the quote (R204).
    const sentParcels = body.parcel?.parcels;
    if (sentParcels && sentParcels.length !== s.parcels.length)
      throw refuse("parcel.parcels", "parcelCountChanged");
    const settings = await pricing.settings();
    const maxWeight = settings.maxParcelWeightG ?? MAX_PARCEL_WEIGHT_G;
    const weights = sentParcels
      ? sentParcels.map((p) => p.weight_g)
      : s.parcels.map((p) => p.weight_g);
    // FE-03: the limit of the type after the edit refuses only what this edit changes (a weight, or the type), so an order older than
    // the limit can still have the rest edited, even by a client that sends its weights again.
    const newType = body.parcel?.type ?? s.parcelType;
    const typeMax = settings.parcelLimits[newType].maxWeightG ?? MAX_PARCEL_WEIGHT_G;
    const heavy: FieldError[] = [];
    weights.forEach((weight, i) => {
      const changedHere = newType !== s.parcelType || weight !== s.parcels[i]!.weight_g;
      if ((sentParcels && weight > maxWeight) || (changedHere && weight > typeMax))
        heavy.push({ name: `parcel.parcels.${i}.weight_g`, reason: "tooHeavy" });
    });
    if (heavy.length > 0) throw new ApiError("RULE_REFUSED", heavy);
    if (
      !same(
        weights,
        s.parcels.map((p) => p.weight_g),
      )
    )
      changed.push("parcel.parcels");
    const parcelType = diff("parcel.type", body.parcel?.type, s.parcelType);
    const content = diff("parcel.content", body.parcel?.content, s.content);
    const fragile = diff("parcel.fragile", body.parcel?.fragile, s.fragile);
    const packaging = diff("parcel.packaging", body.parcel?.packaging, s.packaging);
    const declared = diff(
      "parcel.declared_value_millimes",
      body.parcel?.declared_value_millimes,
      s.declaredValueMillimes,
    );

    // 5. The parties.
    const senderName = diff("sender.name", body.sender?.name, s.senderName);
    const recipientName = diff("recipient.name", body.recipient?.name, s.recipient.name);
    const instructions = diff(
      "recipient.instructions",
      body.recipient?.instructions,
      s.recipient.instructions,
    );
    const phoneNow = body.recipient?.phone;
    const phoneChanged =
      phoneNow !== undefined && normalizePhone(phoneNow) !== normalizePhone(s.recipient.phone);
    if (phoneChanged) changed.push("recipient.phone");
    const locale = diff("recipient.sms_locale", body.recipient?.sms_locale, s.recipient.locale);

    changed.sort();
    // Replay by state: nothing differs, nothing is priced or written, and the answer is the order as it is.
    if (changed.length === 0)
      return {
        result: {
          applied: body.accepted_total_millimes !== null,
          changed,
          previous_total_millimes: s.totalMillimes,
          total_millimes: s.totalMillimes,
          lines: s.lines,
          surcharges: s.surcharges,
          address_unconfirmed: s.addressUnconfirmed,
        },
        write: null,
      };

    // 6. Only a price input re-prices (service, type, parcels, fragile, packaging, declared value, a zone); otherwise the stored lines and
    // total stay. Re-priced: the whole order after the change, on the grid the order was priced on (R206), with today's settings.
    // The surcharges are the exception (R207, ADM4): the order keeps its own, and only the night follows a pickup slot that starts elsewhere.
    const priceInputs = [
      "service.code",
      "parcel.type",
      "parcel.parcels",
      "parcel.fragile",
      "parcel.packaging",
      "parcel.declared_value_millimes",
    ];
    const repriced =
      priceInputs.some((n) => changed.includes(n)) || pickup.zoneMoved || delivery.zoneMoved;
    const moved = Date.parse(pickupSlot.start_at) !== Date.parse(s.pickupSlot.start_at);
    const surcharges = moved
      ? surchargesAfterEdit(s.surcharges, settings.surcharges, pickupSlot.start_at)
      : s.surcharges;
    const surcharge = totalOf(surcharges);
    const nightDelta = surcharge - totalOf(s.surcharges);
    let priced: {
      lines: OrderOut["lines"];
      totalMillimes: number;
      priceListValidFrom: Date | null;
    } | null = null;
    if (repriced)
      priced = await pricing.priceAt({
        service: code,
        parcelType,
        parcels: weights.map((weight_g) => ({ weight_g })),
        fragile,
        packaging,
        departureZoneId: pickup.address.zoneId,
        arrivalZoneId: delivery.address.zoneId,
        heldSurchargeMillimes: surcharge,
      });
    // Only the night moved: the surcharge line and the total, every other stored line as it is.
    else if (nightDelta !== 0)
      priced = {
        lines: s.lines.map((l) =>
          l.kind === "surcharge"
            ? { kind: l.kind, unit_millimes: surcharge, count: 1, millimes: surcharge }
            : l,
        ),
        totalMillimes: s.totalMillimes + nightDelta,
        priceListValidFrom: null,
      };
    const totalMillimes = priced ? priced.totalMillimes : s.totalMillimes;
    // The COD is frozen; the cash of the order (COD + the freight when due in cash) must still fit under the ceiling.
    const codRefusal = priced
      ? codProblem(
          {
            codMillimes: s.parcels.map((p) => p.codMillimes),
            parcelCount: s.parcels.length,
            merchant: s.company,
            paymentMode: s.paymentMode,
            orderTotalMillimes: totalMillimes,
          },
          settings.cashCeilingB2bMillimes,
        )
      : null;
    if (codRefusal) throw refuse("accepted_total_millimes", codRefusal);
    // R211: the old total of an order on account is already in the balance, so only what the change adds is new credit.
    const added = totalMillimes - s.totalMillimes;
    if (s.paymentMode === "account" && added > 0) {
      const creditRefusal = await credit(added, at);
      if (creditRefusal) throw refuse("accepted_total_millimes", creditRefusal);
    }
    const addressUnconfirmed = !(pickup.pinned && delivery.pinned);
    const result = (applied: boolean): OrderEditOut => ({
      applied,
      changed,
      previous_total_millimes: s.totalMillimes,
      total_millimes: totalMillimes,
      lines: priced ? priced.lines : s.lines,
      surcharges,
      address_unconfirmed: addressUnconfirmed,
    });
    // RV-05: an acceptance carries the total that was shown; it is compared with the one of now.
    if (body.accepted_total_millimes === null) return { result: result(false), write: null };
    if (body.accepted_total_millimes !== totalMillimes)
      throw refuse("accepted_total_millimes", "quoteChanged");

    const partyChange = {
      ...(body.recipient?.name !== undefined && recipientName !== s.recipient.name
        ? { name: recipientName }
        : {}),
      ...(phoneChanged ? { phone: phoneNow } : {}),
      ...(locale !== s.recipient.locale ? { locale } : {}),
    };
    return {
      result: result(true),
      write: {
        at,
        changed,
        previousTotalMillimes: s.totalMillimes,
        totalMillimes,
        order: {
          service: code,
          senderName,
          pickupSlot,
          deliverySlot,
          price: priced && {
            lines: priced.lines,
            nullLines: priced.lines.filter((l) => l.millimes === null).map((l) => l.kind),
            priceListValidFrom: priced.priceListValidFrom,
            surcharges,
          },
          departureZoneId: pickup.address.zoneId,
          arrivalZoneId: delivery.address.zoneId,
          addressUnconfirmed,
          instructions,
          content,
          fragile,
          packaging,
          declaredValueMillimes: declared,
        },
        parcels: weights.map((weight_g, i) => ({
          weight_g,
          size: parcelType,
          proofLevel: proofLevelFor(
            {
              fragile,
              codMillimes: s.parcels[i]!.codMillimes > 0 ? s.parcels[i]!.codMillimes : null,
            },
            { totalDeclaredValueMillimes: declared, strongerProofRequested: false },
            s.codeValueThresholdMillimes,
          ),
        })),
        pickup: pickup.moved ? pickup.address : null,
        delivery: delivery.moved ? delivery.address : null,
        recipient: Object.keys(partyChange).length > 0 ? partyChange : null,
        resendSms: phoneChanged,
      },
    };
  }

  // ---- GET /v1/tracking/{number} ----------------------------------------------------------------------------

  /**
   * R405, T11. Public. 120 a minute per IP, and 20 numbers that do not exist per 10 minutes: past that, every call
   * of the IP is refused until the window ends, so the numbers cannot be guessed.
   */
  async tracking(number: string, locale: Locale, ctx: { ip: string }): Promise<TrackingOut> {
    const { missKey } = await this.trackingGate(ctx.ip);
    const found = await this.d.port.tracking(number, locale);
    if (!found) {
      await this.d.limiter.hit(
        missKey,
        TRACKING_LIMITS.misses.limit,
        TRACKING_LIMITS.misses.windowMs,
      );
      throw new ApiError("NOT_FOUND");
    }
    return found;
  }

  /**
   * A number that does not have the FG-XXXX-XXXX shape is refused by the guard (400) before the route runs. The guard calls this first,
   * so it counts in the 120 a minute and as a miss like a number that does not exist: a script cannot guess numbers with malformed ones
   * for free. Past a limit it is the 429, not the 400.
   */
  async malformedTracking(ctx: { ip: string }): Promise<void> {
    const { missKey } = await this.trackingGate(ctx.ip);
    await this.d.limiter.hit(
      missKey,
      TRACKING_LIMITS.misses.limit,
      TRACKING_LIMITS.misses.windowMs,
    );
  }

  // ---- GET /v1/recipient-links/{token} ----------------------------------------------------------------------

  /**
   * SUI-02, R406, T11. Public, the token is the proof. Same gate as the tracking (the 120 a minute of the IP is shared; the misses have their own
   * key), so a token cannot be guessed. An unknown token, an expired link and an order ended more than 24 h ago are the same 404. The delivery code
   * leaves in clear only here: the definer hands the sealed value and this opens it (a seal that does not open is a null code, never a 500).
   * Neither the token nor a code is logged.
   */
  async recipientLink(token: string, ctx: { ip: string }): Promise<RecipientLinkOut> {
    const { missKey } = await this.trackingGate(ctx.ip, RECIPIENT_MISS_PREFIX);
    const raw = await this.d.port.recipientLink(recipientTokenHash(token), this.now());
    if (!raw) {
      await this.spendMiss(missKey);
      throw new ApiError("NOT_FOUND");
    }
    return this.recipientView(raw);
  }

  /** SUI-06, R406: the driver of the delivery under way. The gate, the 404 and the misses are `recipientLink`'s. */
  async recipientLinkDriver(token: string, ctx: { ip: string }): Promise<RecipientDriverOut> {
    const { missKey } = await this.trackingGate(ctx.ip, RECIPIENT_MISS_PREFIX);
    const found = await this.d.port.recipientDriver(recipientTokenHash(token), this.now());
    if (!found) {
      await this.spendMiss(missKey);
      throw new ApiError("NOT_FOUND");
    }
    return found;
  }

  /** The contract's RecipientLink from the view and its extra: the codes opened, the failure, the offer (the pure R503 rule) and the choice. */
  private recipientView(rawWithExtra: RecipientLinkRaw): RecipientLinkOut {
    const { extra, ...raw } = rawWithExtra;
    const key = this.d.keys.derive(DELIVERY_CODE_SEAL_INFO);
    const failed = extra?.failed ?? [];
    const latest = [...failed].sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
    const offer = extra ? this.offerOf(extra) : null;
    const choice = [...(extra?.choices ?? [])].sort(
      (a, b) => Date.parse(b.chosen_at) - Date.parse(a.chosen_at),
    )[0];
    return {
      ...raw,
      parcels: raw.parcels.map((p) => ({
        position: p.position,
        status: p.status,
        delivery_code: p.sealed ? openOrNull(key, p.sealed) : null,
        no_try_left: p.no_try_left ?? false,
      })),
      last_failure: latest
        ? {
            reason_code: latest.reason_code as NonNullable<
              RecipientLinkOut["last_failure"]
            >["reason_code"],
            at: latest.at,
          }
        : null,
      slot_offer: offer
        ? {
            answer_by: offer.answerBy,
            windows: offer.windows.map((w) => ({ start_at: w.startAt, end_at: w.endAt })),
          }
        : null,
      chosen_slot: choice
        ? { start_at: choice.start_at, end_at: choice.end_at, chosen_at: choice.chosen_at }
        : null,
      position_shared_at: extra?.position_shared_at ?? null,
      rating: raw.rating ?? null,
    };
  }

  /** R503: the pure rule, with the order's own values and the windows of apps/api/src/provisional.ts. */
  private offerOf({ failed, attempts_max, answer_hours, keep_hours }: RecipientLinkExtra) {
    return recipientSlotOffer(
      failed.map((f) => ({ attempts: f.attempts, lastFailureAt: f.at })),
      this.now().getTime(),
      {
        answerDelayHours: answer_hours,
        depotKeepingHours: keep_hours,
        attemptsMax: attempts_max,
        windows: PROVISIONAL.recipientSlotWindows,
      },
    );
  }

  /**
   * SUI-03, R503, R903, D2, T12, T50. PATCH /v1/recipient-links/{token}: the gate and the misses are the GET's. The order of the checks is the
   * contract's: per field `landmark`, `position`, `slot`: `orderEnded` (409), then for the slot the replay (200), `slotNotOffered`, `slotInvalid`
   * (422). All is checked before anything is written, and the writes are one transaction (the refusal rolls back the lock only). The answer is the
   * link as it is now. Neither the token nor the position is logged.
   */
  async updateRecipientLink(
    token: string,
    body: RecipientLinkUpdateIn,
    ctx: { ip: string },
  ): Promise<RecipientLinkOut> {
    const { missKey } = await this.trackingGate(ctx.ip, RECIPIENT_MISS_PREFIX);
    const at = this.now();
    const raw = await this.d.port.recipientLinkUpdate(recipientTokenHash(token), at, (current) =>
      this.decideUpdate(body, current),
    );
    if (!raw) {
      await this.spendMiss(missKey);
      throw new ApiError("NOT_FOUND");
    }
    return this.recipientView(raw);
  }

  private decideUpdate(body: RecipientLinkUpdateIn, current: RecipientLinkRaw): RecipientLinkWrite {
    const extra = current.extra;
    const ended = extra?.ended ?? false;
    for (const field of ["landmark", "position", "slot"] as const) {
      if (body[field] !== undefined && ended)
        throw new ApiError("STATE_CONFLICT", [{ name: field, reason: "orderEnded" }]);
    }
    let slot: RecipientLinkWrite["slot"] = null;
    if (body.slot !== undefined) {
      const start = Date.parse(body.slot.start_at);
      const end = Date.parse(body.slot.end_at);
      const failed = extra?.failed ?? [];
      const covered = failed.filter((f) => f.attempts < (extra?.attempts_max ?? 0));
      const stored = new Map((extra?.choices ?? []).map((c) => [c.parcel_id, c]));
      const replay =
        covered.length > 0 &&
        covered.every((f) => {
          const c = stored.get(f.parcel_id);
          return (
            c !== undefined && Date.parse(c.start_at) === start && Date.parse(c.end_at) === end
          );
        });
      if (!replay) {
        const offer = extra ? this.offerOf(extra) : null;
        if (!offer)
          throw new ApiError("RULE_REFUSED", [{ name: "slot", reason: "slotNotOffered" }]);
        if (
          !offer.windows.some((w) => Date.parse(w.startAt) === start && Date.parse(w.endAt) === end)
        )
          throw new ApiError("RULE_REFUSED", [{ name: "slot", reason: "slotInvalid" }]);
        slot = { start_at: new Date(start).toISOString(), end_at: new Date(end).toISOString() };
      }
    }
    return {
      locale: body.locale ?? null,
      landmark: body.landmark ?? null,
      position: body.position ?? null,
      slot,
      rating: body.rating ?? null,
    };
  }

  /** A token that does not have the 22-character shape is refused by the guard (400) before the route; it spends a miss like an unknown one. */
  async malformedRecipientLink(ctx: { ip: string }): Promise<void> {
    const { missKey } = await this.trackingGate(ctx.ip, RECIPIENT_MISS_PREFIX);
    await this.spendMiss(missKey);
  }

  private spendMiss(missKey: string) {
    return this.d.limiter.hit(
      missKey,
      TRACKING_LIMITS.misses.limit,
      TRACKING_LIMITS.misses.windowMs,
    );
  }

  /** The two limits, in this order: the 120 a minute (counted), then the misses already made (read). */
  private async trackingGate(
    ip: string,
    missPrefix: string = "tracking-miss",
  ): Promise<{ missKey: string }> {
    const subject = this.d.keys.mac("tracking-ip", ipKey(ip));
    const all = await this.d.limiter.hit(
      `rl:tracking:${subject}`,
      TRACKING_LIMITS.perIp.limit,
      TRACKING_LIMITS.perIp.windowMs,
    );
    if (!all.allowed) throw new ApiError("TOO_MANY_ATTEMPTS", [], secs(all.retryAfterMs));
    const missKey = `rl:${missPrefix}:${subject}`;
    const seen = await this.d.limiter.peek(missKey);
    if (seen.count >= TRACKING_LIMITS.misses.limit)
      throw new ApiError("TOO_MANY_ATTEMPTS", [], secs(seen.retryAfterMs));
    return { missKey };
  }
}
