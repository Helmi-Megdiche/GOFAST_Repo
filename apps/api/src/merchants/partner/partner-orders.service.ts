import { createHash, randomInt, randomUUID } from "node:crypto";
import type { components } from "@fastgo/contract";
import { cleanFreeText } from "@fastgo/domain";
import { ApiError, type FieldError } from "../../http/errors.ts";
import { canonical } from "../../http/idempotency.ts";
import type { Actor } from "../../http/session.ts";
import { jsonbRefuses } from "../../http/text.ts";
import type { OrderCreate, OrderOut, OrdersService } from "../../orders/orders.service.ts";
import type { PricingService } from "../../pricing/pricing.service.ts";
import { fold } from "../../text/fold.ts";
import { priceCompanyOrder } from "../company-order.ts";
import type { ImportsPort } from "../import/imports.service.ts";
import { zoneIndex } from "../import/lines.ts";
import { keyModeOf, liveRefused, type PartnerKeyPort } from "./partner-keys.ts";

export type PartnerOrderIn = components["schemas"]["PartnerOrderCreate"];
export type PartnerOrderOut = components["schemas"]["PartnerOrder"];
export type PartnerOrderList = components["schemas"]["PartnerOrderList"];

export type WeightPriceAnswerIn = components["schemas"]["WeightPriceAnswer"];
export type WeightPriceOut = components["schemas"]["WeightPrice"];
export type ListPartnerQuery = { cursor?: string; limit: number; reference?: string };

export type TestOrdersPort = {
  byScope(actor: Actor, scope: string): Promise<PartnerOrderOut | null>;
  get(actor: Actor, id: string): Promise<PartnerOrderOut | null>;
  /** Stores the answer of a scope once; answers what is stored. */
  record(actor: Actor, scope: string, order: PartnerOrderOut, at: Date): Promise<PartnerOrderOut>;
  list(actor: Actor, q: ListPartnerQuery): Promise<PartnerOrderList | "badCursor">;
};

/** What the merchant is told of a price beside its total: the surcharges inside it (R207) and the fees that may follow (R504, R505). */
export type Announced = Pick<PartnerOrderOut, "surcharges" | "announced_fees">;
/** What a real order keeps and `Order` does not give: what was announced, and the shop's reference. */
export type Kept = Announced & Pick<PartnerOrderOut, "reference">;
const FEES = ["retry_fee_millimes", "return_fee_millimes", "travel_fee_millimes"] as const;

type Deps = {
  /** Who sends the order, and the pin of its pickup point: `OrderImportsRepo`. */
  senders: Pick<ImportsPort, "sender" | "pickupPin">;
  orders: Pick<
    OrdersService,
    "check" | "create" | "findCreated" | "list" | "get" | "answerWeightPrice"
  >;
  pricing: Pick<PricingService, "quote" | "listServices">;
  tests: TestOrdersPort;
  /** SEC3 (R104): asked here too, because a linked shop comes with no key. */
  contractApproved: PartnerKeyPort["contractApproved"];
  /** Read on real orders of the company, which keep them from their quote; by order id. */
  announced(actor: Actor, orderIds: string[]): Promise<Map<string, Kept>>;
  /** The public origin of the site, for `tracking_url`. */
  webUrl?: string;
  now?: () => Date;
};

/** A real order as the merchant's software reads it. */
export const partnerOrderOf = (o: OrderOut, kept: Kept, webUrl?: string): PartnerOrderOut => ({
  id: o.id,
  test: false,
  tracking_number: o.tracking_number,
  status: o.status,
  service: o.service,
  payment_mode: o.payment_mode,
  total_millimes: o.total_millimes,
  surcharges: kept.surcharges,
  announced_fees: kept.announced_fees,
  cod_total_millimes: o.cod_total_millimes,
  recipient_name: o.recipient.name,
  created_at: o.created_at,
  eta_at: o.eta_at,
  parcels: o.parcels.map((p, i) => ({
    index: i + 1,
    barcode: p.barcode,
    weight_g: p.weight_declared_g,
    status: p.status,
    cod_millimes: p.cod_millimes,
  })),
  reference: kept.reference,
  // the public page by number, never the recipient's personal link
  tracking_url: webUrl ? `${webUrl}/fr/suivi?n=${o.tracking_number}` : null,
  weight_price: o.weight_price ?? null,
});

/** The names `createQuote` and `createOrder` give a field, as the names of the partner body; null: the sender's phone. */
const FIELD_NAMES: [RegExp, string | null][] = [
  [/^departure$/, "pickup.city"],
  [/^arrival$/, "recipient.city"],
  [/^parcel\.parcels(?=\.|$)/, "parcels"],
  [/^parcel\.cod_millimes\.(\d+)$/, "parcels.$1.cod_millimes"],
  [/^parcel\.cod_millimes$/, "parcels"],
  [/^parcel\.content$/, "content"],
  [/^parcel\.type$/, "parcel_type"],
  [/^parcel\.fragile$/, "fragile"],
  [/^service\.code$/, "service"],
  [/^sender\.address\.landmark$/, "pickup.landmark"],
  [/^sender\.address(\.text)?$/, "pickup.address"],
  [/^(sender\.slot(\..*)?|pickup_start_at)$/, "pickup.start_at"],
  [/^recipient\.address\.landmark$/, "recipient.landmark"],
  [/^recipient\.address(\.text)?$/, "recipient.address"],
  [/^quote_id$/, "accepted_total_millimes"],
  [/^(sender\.phone|phone_check_id)$/, null],
];

export function partnerField(f: FieldError): FieldError {
  for (const [pattern, to] of FIELD_NAMES) {
    if (!pattern.test(f.name)) continue;
    return to === null
      ? { name: "account", reason: "phoneNotVerified" }
      : { ...f, name: f.name.replace(pattern, to) };
  }
  return f;
}

/** A refusal of the quote or of the order, said on the fields of the partner body; anything else is thrown as it is. */
async function named<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (
      error instanceof ApiError &&
      (error.code === "RULE_REFUSED" || error.code === "VALIDATION_FAILED")
    )
      throw new ApiError(error.code, error.fields.map(partnerField));
    throw error;
  }
}

const TRACKING_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const testTracking = () =>
  `TEST-${Array.from({ length: 8 }, () => TRACKING_ALPHABET[randomInt(TRACKING_ALPHABET.length)]).join("")}`;

/**
 * XA3 (PRO-07, EX13): the orders of a merchant's own software. The price and every refusal are those of `createQuote` and
 * `createOrder` (through `priceCompanyOrder`, shared with the import, and `OrdersService`). ONLY a `live` key writes an order: any
 * other actor ends in the test table.
 */
export class PartnerOrdersService {
  private readonly now: () => Date;
  constructor(private readonly d: Deps) {
    this.now = d.now ?? (() => new Date());
  }

  /** `requestScope` is the company, route, mode and Idempotency-Key of the call (R202). */
  async create(actor: Actor, body: PartnerOrderIn, requestScope: string): Promise<PartnerOrderOut> {
    const mode = keyModeOf(actor);
    // From the content, as an import's id: a retry after a crash finds its order, and another body never finds it.
    const scope = `partner:${createHash("sha256")
      .update(canonical([requestScope, body]))
      .digest("hex")}`;
    if (mode === "live") {
      const done = await this.d.orders.findCreated(actor, scope);
      if (done) return this.real(actor, done);
      if (!(await this.d.contractApproved(actor))) throw liveRefused();
    } else {
      const done = await this.d.tests.byScope(actor, scope);
      if (done) return done;
    }

    const sender = await this.d.senders.sender(actor);
    if (!sender?.active) throw new ApiError("ACCESS_DENIED");
    if (!sender.phone)
      throw new ApiError("RULE_REFUSED", [{ name: "account", reason: "phoneNotVerified" }]);
    if (sender.suspended)
      throw new ApiError("RULE_REFUSED", [{ name: "account", reason: "accountSuspended" }]);

    const { pickup, recipient } = body;
    // A test order is kept as `jsonb` (`addTestOrder`): the check is the same for a live key, so that both modes answer the same.
    const bad = (
      [
        ["reference", body.reference],
        ["content", body.content],
        ["pickup.address", pickup.address],
        ["pickup.landmark", pickup.landmark],
        ["pickup.city", pickup.city],
        ["recipient.name", recipient.name],
        ["recipient.address", recipient.address],
        ["recipient.landmark", recipient.landmark],
        ["recipient.city", recipient.city],
        ["recipient.instructions", recipient.instructions],
      ] as const
    ).filter(([, v]) => v !== undefined && jsonbRefuses(v));
    if (bad.length > 0)
      throw new ApiError(
        "VALIDATION_FAILED",
        bad.map(([name]) => ({ name, reason: "invalid" })),
      );

    const zones = zoneIndex((await this.d.pricing.listServices()).zones);
    const from = zones.get(fold(pickup.city));
    const to = zones.get(fold(recipient.city));
    if (!from || !to)
      throw new ApiError("RULE_REFUSED", [
        ...(from ? [] : [{ name: "pickup.city", reason: "outOfZone" }]),
        ...(to ? [] : [{ name: "recipient.city", reason: "outOfZone" }]),
      ]);

    const pin = await this.d.senders.pickupPin(actor, {
      text: pickup.address,
      landmark: pickup.landmark ?? "",
      zoneId: from,
    });

    const { body: order, ...announced } = await named(() =>
      priceCompanyOrder(
        this.d.pricing,
        actor,
        { companyName: sender.companyName, phone: sender.phone! },
        {
          service: body.service,
          parcelType: body.parcel_type,
          paymentMode: body.payment_mode,
          fragile: body.fragile ?? false,
          pickup: {
            text: pickup.address,
            landmark: pickup.landmark ?? "",
            zoneId: from,
            slot: { start_at: pickup.start_at, end_at: pickup.end_at },
            pin,
          },
          recipient: {
            name: recipient.name,
            phone: recipient.phone,
            text: recipient.address,
            landmark: recipient.landmark ?? "",
            zoneId: to,
            instructions: recipient.instructions ?? "",
          },
          parcels: body.parcels.map((p) => ({
            weightG: p.weight_g,
            codMillimes: p.cod_millimes ?? 0,
          })),
          content: body.content,
        },
      ),
    );
    // RV-05: every amount that is not the one the shop expected, together.
    const expected = [
      ["accepted_total_millimes", order.accepted_total_millimes] as const,
      ...FEES.map((fee) => [`accepted_${fee}`, announced.fees[fee]] as const),
    ];
    const changed = expected.filter(
      ([name, now]) => body[name] !== undefined && body[name] !== now,
    );
    if (changed.length > 0)
      throw new ApiError(
        "RULE_REFUSED",
        changed.map(([name]) => ({ name, reason: "quoteChanged" })),
      );

    if (mode === "live")
      return this.real(actor, await this.createOnce(actor, order, scope, body.reference));
    await named(() => this.d.orders.check(actor, order, { placesNone: true }));
    const at = this.now();
    const told = { surcharges: announced.surcharges, announced_fees: announced.fees };
    return this.d.tests.record(actor, scope, this.testOrder(body, order, told, at), at);
  }

  private async realAll(actor: Actor, orders: OrderOut[]): Promise<PartnerOrderOut[]> {
    if (orders.length === 0) return [];
    const announced = await this.d.announced(
      actor,
      orders.map((o) => o.id),
    );
    return orders.map((o) => partnerOrderOf(o, announced.get(o.id)!, this.d.webUrl));
  }

  private async real(actor: Actor, order: OrderOut): Promise<PartnerOrderOut> {
    return (await this.realAll(actor, [order]))[0]!;
  }

  /** No confirmation e-mail, as in the import (provisional). */
  private async createOnce(
    actor: Actor,
    order: OrderCreate,
    scope: string,
    shopReference?: string,
  ): Promise<OrderOut> {
    try {
      return await named(() =>
        this.d.orders.create(actor, order, { scope, confirmationEmail: false, shopReference }),
      );
    } catch (error) {
      // The scope is this very call's: an order found on it with "another body" is the same call that ran twice (a lost lease),
      // each run with its own quote.
      if (!(error instanceof ApiError) || error.code !== "KEY_REUSED") throw error;
      const done = await this.d.orders.findCreated(actor, scope);
      if (!done) throw error;
      return done;
    }
  }

  private testOrder(
    body: PartnerOrderIn,
    order: OrderCreate,
    announced: Announced,
    at: Date,
  ): PartnerOrderOut {
    const tracking = testTracking();
    const cod = body.parcels.map((p) => p.cod_millimes ?? 0);
    return {
      id: randomUUID(),
      test: true,
      tracking_number: tracking,
      status: "received",
      service: body.service,
      payment_mode: body.payment_mode,
      total_millimes: order.accepted_total_millimes,
      ...announced,
      cod_total_millimes: cod.reduce((sum, c) => sum + c, 0),
      recipient_name: body.recipient.name,
      created_at: at.toISOString(),
      eta_at: null,
      parcels: body.parcels.map((p, i) => ({
        index: i + 1,
        barcode: `${tracking}-${i + 1}`,
        weight_g: p.weight_g,
        status: "to_collect",
        cod_millimes: cod[i]!,
      })),
      reference: body.reference ?? null,
      tracking_url: null,
      weight_price: null,
    };
  }

  /** A live key lists the real orders of the company, a test key its test orders: never both. */
  async list(actor: Actor, q: ListPartnerQuery): Promise<PartnerOrderList> {
    // RV-22: PostgreSQL text cannot hold a NUL (22021): a 400 here, not a 500 from the query.
    if (q.reference !== undefined && jsonbRefuses(q.reference))
      throw new ApiError("VALIDATION_FAILED", [{ name: "reference", reason: "invalid" }]);
    // SEC8: stored clean, so looked for clean.
    if (q.reference !== undefined) q = { ...q, reference: cleanFreeText(q.reference) };
    if (keyModeOf(actor) === "live") {
      const page = await this.d.orders.list(actor, q);
      return { items: await this.realAll(actor, page.items), next_cursor: page.next_cursor };
    }
    const page = await this.d.tests.list(actor, q);
    if (page === "badCursor")
      throw new ApiError("VALIDATION_FAILED", [{ name: "cursor", reason: "invalid" }]);
    return page;
  }

  async get(actor: Actor, id: string): Promise<PartnerOrderOut> {
    if (keyModeOf(actor) === "live") return this.real(actor, await this.d.orders.get(actor, id));
    const order = await this.d.tests.get(actor, id);
    if (!order) throw new ApiError("NOT_FOUND");
    return order;
  }

  /** R208: as on the website. A test order is never weighed, so no price waits on it. */
  async answerWeightPrice(
    actor: Actor,
    id: string,
    body: WeightPriceAnswerIn,
  ): Promise<WeightPriceOut> {
    if (keyModeOf(actor) === "live") {
      // Read as the key's company first (RLS): the definer asks only that the person be a member of the order's company.
      await this.d.orders.get(actor, id);
      return this.d.orders.answerWeightPrice(actor, id, body);
    }
    if (!(await this.d.tests.get(actor, id))) throw new ApiError("NOT_FOUND");
    throw new ApiError("STATE_CONFLICT", [{ name: "decision", reason: "notWaiting" }]);
  }
}
