import type { components } from "@fastgo/contract";
import {
  cashOrderBlocked,
  addressPriceKey,
  canAutoConfirm,
  cancelFeeOf,
  cancelOption,
  checkOrderSlots,
  codAmountsOf,
  codProblem,
  isQuoteValid,
  isStorableTimestamp,
  MAX_PARCELS,
  normalizePhone,
  proofLevelFor,
  randomTrackingCode,
} from "@fastgo/domain";
import type { CancelFee, OrderStatus, ProofLevel } from "@fastgo/domain";
import type { Keys } from "../auth/crypto.ts";
import type { PhoneChecks } from "../auth/phone-check.ts";
import type { RateLimiter } from "../auth/rate-limit.ts";
import { ApiError, BUSY_FIELDS, type FieldError } from "../http/errors.ts";
import { canonical } from "../http/idempotency.ts";
import type { Actor } from "../http/session.ts";
import {
  isEmptySearch,
  isStaffRole,
  parseSearch,
  type Search,
  staffOnlyFields,
} from "./staff-search.ts";
import type { PriceSpec, Priced, ReadQuote, Settings } from "../pricing/pricing.service.ts";

export type OrderCreate = components["schemas"]["OrderCreate"];
export type OrderOut = components["schemas"]["Order"];
/** `GET /v1/orders/{id}`: the order plus its own events (120b). */
export type OrderDetailOut = components["schemas"]["OrderDetail"];
export type OrderListOut = components["schemas"]["OrderList"];
export type TrackingOut = components["schemas"]["PublicTracking"];
export type CancelRequestIn = components["schemas"]["CancelRequest"];
export type CancelResultOut = components["schemas"]["CancelResult"];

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
type Locale = "fr" | "ar" | "en";

/** PROVISIONAL (supervisor, #22): the public tracking, per IP: all calls, then the numbers that do not exist (T11). */
export const TRACKING_LIMITS = {
  perIp: { limit: 120, windowMs: 60_000 },
  misses: { limit: 20, windowMs: 600_000 },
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
export type OrderPlan = {
  scope: string | null;
  at: Date;
  actor: Actor;
  /** BO-04: set for a phone order: the order is owned by this customer, `actor` is the staff member who creates it. */
  customer: PhoneCustomer | null;
  quote: ReadQuote;
  body: OrderCreate;
  freightPayer: "sender" | "recipient";
  /** GH-187: the COD of each parcel, in the order of `body.parcel.parcels` (0 = none). */
  codMillimes: number[];
  /** The proof level of each parcel, same order (`proofLevelFor` with that parcel's COD). */
  proofLevels: ProofLevel[];
  addressUnconfirmed: boolean;
  nullLines: string[];
  /** The account phone was proved by this order: mark it verified in the same transaction. */
  markPhoneVerified: boolean;
  /**
   * R605 (GH-182): the return balance blocks a cash order of this actor (a private customer). The insert reads it again under the
   * account lock, as its last check.
   */
  returnFeeApplies: boolean;
  /** R209: asked inside the transaction, after the insert, with the facts read under the lock. True confirms the order. */
  autoConfirm: (facts: LockedOrder) => boolean;
  newTrackingNumber: () => string;
  /** `bodyHashOf` of the request: stored with the scope. */
  bodyHash: string;
};

/** BO-03 (GH-221): the staff filters of the list, resolved: `q` is parsed, `at` is the clock (a rule takes the time as an argument). */
export type StaffFilters = {
  search?: Search;
  service?: string[];
  zone?: string;
  driverId?: string;
  unassigned?: boolean;
  late?: boolean;
  at: Date;
};

export type ListQuery = {
  status?: string[];
  from?: string;
  to?: string;
  tracking?: string;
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
  unassigned?: boolean;
  late?: boolean;
};

/** A 23505 on the idempotency scope: the same order was created by another call of the same key. */
export class ScopeTaken extends Error {}

/** What the service needs from the database. Each method is one transaction. */
export interface OrdersPort {
  /** The order that holds this idempotency scope, with the print of the body it was made from. */
  findByScope(
    actor: Actor,
    scope: string,
  ): Promise<{ order: OrderOut; bodyHash: string | null } | null>;
  readQuote(actor: Actor, id: string): Promise<ReadQuote | null>;
  readAccount(actor: Actor): Promise<AccountRow | null>;
  /** BO-04: the customer of a phone order (one transaction, the definer checks the stored role of `actor`). Null: no such customer. */
  phoneCustomer(actor: Actor, customerId: string): Promise<PhoneCustomer | null>;
  /** R605 (GH-182): the actor's unpaid return fees (core.return_balance, its own rows only). */
  returnBalance(actor: Actor): Promise<number>;
  settings(actor: Actor): Promise<Settings>;
  /** One transaction: addresses, recipient, order (tracking number retried in a savepoint), parcels, history, outbox. */
  insert(plan: OrderPlan): Promise<OrderOut>;
  list(actor: Actor, q: ListQuery): Promise<OrderListOut | "badCursor">;
  get(actor: Actor, id: string): Promise<OrderDetailOut | null>;
  tracking(number: string, locale: Locale): Promise<TrackingOut | null>;
  /** One transaction: lock the order (then its missions), let `decide` choose, run the compare-and-set. A refusal thrown by `decide` rolls back. */
  cancel(
    actor: Actor,
    id: string,
    decide: (f: LockedOrder) => CancelDecision,
    now: () => Date,
  ): Promise<CancelResultOut>;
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
  priceAt: (spec: PriceSpec, at: Date) => Promise<Priced>;
  keys: Keys;
  checks: Pick<PhoneChecks, "consume">;
  limiter: RateLimiter;
  now?: () => Date;
  newTrackingNumber?: () => string;
};

/**
 * RV-22: PostgreSQL text cannot hold a NUL character (22021, a 500 after the proof was spent), and the contract's `string` allows it.
 * The text fields an order writes, with their path in the body, that contain one.
 */
export function fieldsWithNul(body: OrderCreate): FieldError[] {
  const texts: Array<[string, string | undefined]> = [
    ["sender.name", body.sender.name],
    ["sender.address.text", body.sender.address.text],
    ["sender.address.landmark", body.sender.address.landmark],
    ["recipient.name", body.recipient.name],
    ["recipient.address.text", body.recipient.address.text],
    ["recipient.address.landmark", body.recipient.address.landmark],
    ["recipient.instructions", body.recipient.instructions],
    ["parcel.content", body.parcel.content],
  ];
  return texts
    .filter(([, value]) => value?.includes("\u0000"))
    .map(([name]) => ({ name, reason: "invalid" }));
}

const secs = (ms: number) => Math.max(1, Math.ceil(ms / 1000));
const refuse = (name: string, reason: string) => new ApiError("RULE_REFUSED", [{ name, reason }]);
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
  async create(actor: Actor, body: OrderCreate, ctx: { scope: string | null }): Promise<OrderOut> {
    const { port } = this.d;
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
    // A call that finds the order of its own key (a second call whose first one finished, or lost its lease) answers it again: no
    // check, no proof spent. Only for the same body: the scope of an order outlives its key by up to the purge interval, and
    // another body with that key is KEY_REUSED, never the old order.
    if (ctx.scope) {
      const done = await port.findByScope(actor, ctx.scope);
      if (done) {
        if (done.bodyHash !== bodyHash) throw new ApiError("KEY_REUSED");
        return done.order;
      }
    }
    const at = this.now();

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

    // 0c. BO-04: the customer of a phone order, before the quote: unknown, closed, staff and driver are one 404.
    const target = phone ? await port.phoneCustomer(actor, body.customer_id!) : null;
    if (phone && !target) throw new ApiError("NOT_FOUND");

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
    if (changed.length > 0) throw new ApiError("RULE_REFUSED", changed);
    const keyOf = (a: { text: string; pin?: { x: number; y: number } | null }) =>
      this.d.keys.mac("quote-address", addressPriceKey({ text: a.text, pin: a.pin ?? null }));
    const wrong: FieldError[] = [];
    if (keyOf(body.sender.address) !== quote.departureKeyHash)
      wrong.push({ name: "sender.address", reason: "addressMismatch" });
    if (keyOf(body.recipient.address) !== quote.arrivalKeyHash)
      wrong.push({ name: "recipient.address", reason: "addressMismatch" });
    if (wrong.length > 0) throw new ApiError("RULE_REFUSED", wrong);

    // 3. The grid of today gives the quote's price and date, then the total the customer saw (RV-05, R206).
    const priced = await this.d.priceAt(
      {
        service: quote.service,
        parcelType: quote.parcelType,
        parcels: quote.parcels,
        fragile: quote.fragile,
        packaging: quote.packaging,
        departureZoneId: quote.departureZoneId,
        arrivalZoneId: quote.arrivalZoneId,
      },
      at,
    );
    if (
      priced.totalMillimes !== quote.totalMillimes ||
      priced.priceListValidFrom.getTime() !== quote.priceListValidFrom.getTime()
    )
      throw refuse("quote_id", "quoteChanged");
    if (body.accepted_total_millimes !== quote.totalMillimes)
      throw refuse("accepted_total_millimes", "quoteChanged");

    // 4. Payment: no contract exists yet (4b-2b and PR 3b); freight due needs the acceptance (R607).
    if (body.payment_mode === "account") throw refuse("payment_mode", "contractRequired");
    if (body.payment_mode === "cashDelivery" && body.freight_payer_accepted !== true)
      throw refuse("freight_payer_accepted", "freightPayerRequired");

    // 5. The stored account (RV-19, RV-20): closed is refused; an unverified phone needs the proof. A phone order is for the stored account of
    // the CUSTOMER (the definer read it): R102 has no staff bypass, and staff hold no proof for the customer's phone.
    const account: AccountRow | null = target
      ? {
          status: "active",
          phone: target.phone,
          phoneVerified: target.phoneVerified,
          role: target.role,
        }
      : await port.readAccount(actor);
    if (!account || account.status !== "active") throw new ApiError("ACCESS_DENIED");
    if (target && !target.phoneVerified) throw refuse("customer_id", "phoneNotVerified");
    // 5b. R605 (GH-182, B1 and S1 of the supervisor): a private customer who owes a return fee cannot order in cash. Read before the
    // phone proof is asked for or spent, so the refusal costs nothing (no SMS for nothing); the insert reads it again under the account lock (the last line).
    const returnFeeApplies = target ? target.role === "individual" : actor.role === "individual";
    if (returnFeeApplies) {
      const owed = target ? target.returnBalanceMillimes : await port.returnBalance(actor);
      if (cashOrderBlocked(body.payment_mode, owed)) throw refuse("payment_mode", "returnFeeDue");
    }

    // The proof is for the sender's phone: none is needed only when that phone is the account's own and it is verified. A phone order
    // needs none (BO-04): the customer's phone is verified, and the staff member took the order by phone.
    const needsProof = !target && !(account.phoneVerified && account.phone === body.sender.phone);
    const proofId = body.phone_check_id ?? null;
    // Staff cannot bring an SMS proof for another phone: a phone order's sender phone is the customer account's (R102).
    if (target && normalizePhone(body.sender.phone) !== normalizePhone(target.phone ?? ""))
      throw refuse("sender.phone", "phoneRequired");
    if (needsProof && !proofId) throw refuse("phone_check_id", "phoneRequired");

    // 5b. GH-187 (PRO-04, RV-19, RV-22): COD only for a merchant, by the session AND the stored account (the order is owned by
    // the session's company, and the database trigger of 0023 refuses COD on an order with no company as the last line). The
    // cash ceiling counts all the cash of the order: COD total + the price when the payment is cashDelivery or cashPickup
    // (Helmi's rule of 11 Dec). Refusing an order above it is a team decision (#189): our addition, the cahier only sets the
    // ceiling per driver (R304). The ceiling is the admin setting `cash_ceiling_b2b_millimes` (0023), read in step 2.
    const codRefusal = codProblem(
      {
        codMillimes: cod,
        parcelCount: parcels.length,
        merchant: target
          ? target.role === "merchant"
          : actor.role === "merchant" && account.role === "merchant",
        paymentMode: body.payment_mode,
        orderTotalMillimes: quote.totalMillimes,
      },
      settings.cashCeilingB2bMillimes,
    );
    // A guard only: step 0b already refused a wrong length, so this branch is not reached today.
    if (codRefusal === "length")
      throw new ApiError("VALIDATION_FAILED", [{ name: "parcel.cod_millimes", reason: "length" }]);
    if (codRefusal) throw refuse("parcel.cod_millimes", codRefusal);
    const codMillimes = codAmountsOf(cod, parcels.length);

    // 6. The proof, last of all the refusals. A proof for another sender phone lets this order through; the
    // account is marked verified only when the proved phone is the account's own.
    if (needsProof && proofId) {
      // RV-22: a spent proof is never restored. A database failure after this costs the user one more SMS; restoring it could let one proof be used twice.
      if (!(await this.d.checks.consume(proofId, body.sender.phone, "order")))
        throw refuse("phone_check_id", "invalid");
    }

    const plan: OrderPlan = {
      scope: ctx.scope,
      at,
      actor,
      customer: target,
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
        ),
      ),
      addressUnconfirmed: !(quote.departurePinned && quote.arrivalPinned),
      nullLines: quote.lines.filter((l) => l.millimes === null).map((l) => l.kind),
      markPhoneVerified: needsProof && proofId !== null && account.phone === body.sender.phone,
      returnFeeApplies,
      // R209: the account's own phone_verified_at as it was BEFORE this order (read above). The proof of this order marks the account
      // verified for the next orders; it does not confirm this one (supervisor, #22).
      autoConfirm: (f) =>
        canAutoConfirm({
          status: f.status,
          phoneVerified: account.phoneVerified,
          accountActive: account.status === "active",
          addressesPinned: !f.addressUnconfirmed,
          totalMillimes: f.totalMillimes,
          capMillimes: f.settings.autoConfirmMaxMillimes,
          lines: f.lines,
        }),
      newTrackingNumber: this.d.newTrackingNumber ?? randomTrackingCode,
      bodyHash,
    };
    try {
      return await port.insert(plan);
    } catch (error) {
      if (!(error instanceof ScopeTaken) || !ctx.scope) throw error;
      // The same key created the order in another transaction: answer that order (R202).
      const done = await port.findByScope(actor, ctx.scope);
      // #193: the other call's order is not visible yet: the #139 "busy" answer, ask again with the same key.
      if (!done) throw new ApiError("STATE_CONFLICT", BUSY_FIELDS);
      if (done.bodyHash !== bodyHash) throw new ApiError("KEY_REUSED");
      return done.order;
    }
  }

  // ---- GET /v1/orders, GET /v1/orders/{id} ------------------------------------------------------------------

  async list(actor: Actor, input: ListInput): Promise<OrderListOut> {
    const { q: text, service, zone, driver_id: driverId, unassigned, late, ...rest } = input;
    const sent = staffOnlyFields({ q: text, service, zone, driver_id: driverId, unassigned, late });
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
      q.staff = { search, service, zone, driverId, unassigned, late, at: this.now() };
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

  /** The two limits, in this order: the 120 a minute (counted), then the misses already made (read). */
  private async trackingGate(ip: string): Promise<{ missKey: string }> {
    const ipKey = this.d.keys.mac("tracking-ip", ip);
    const all = await this.d.limiter.hit(
      `rl:tracking:${ipKey}`,
      TRACKING_LIMITS.perIp.limit,
      TRACKING_LIMITS.perIp.windowMs,
    );
    if (!all.allowed) throw new ApiError("TOO_MANY_ATTEMPTS", [], secs(all.retryAfterMs));
    const missKey = `rl:tracking-miss:${ipKey}`;
    const seen = await this.d.limiter.peek(missKey);
    if (seen.count >= TRACKING_LIMITS.misses.limit)
      throw new ApiError("TOO_MANY_ATTEMPTS", [], secs(seen.retryAfterMs));
    return { missKey };
  }
}
