import type { components } from "@fastgo/contract";
import { normalizePhone, tunisDayOf, tunisTimeToUtc } from "@fastgo/domain";
import { fold } from "../../text/fold.ts";
import { storedText } from "../../text/stored.ts";

export type ShopifySettings = components["schemas"]["ShopifySettings"];
type PartnerOrderIn = components["schemas"]["PartnerOrderCreate"];

type Address = {
  name: string | null;
  firstName: string | null;
  lastName: string | null;
  company: string | null;
  phone: string | null;
  address1: string | null;
  address2: string | null;
  zip: string | null;
  city: string | null;
  countryCodeV2: string | null;
};

/** What `ORDER_QUERY` answers. */
export type ShopifyOrderData = {
  name: string;
  createdAt: string;
  cancelledAt: string | null;
  requiresShipping: boolean;
  note: string | null;
  phone: string | null;
  displayFinancialStatus: string | null;
  paymentGatewayNames: string[];
  totalOutstandingSet: { shopMoney: { amount: string; currencyCode: string } };
  shippingAddress: Address | null;
  billingAddress: { phone: string | null } | null;
  fulfillmentOrders: {
    nodes: { status: string; deliveryMethod: { methodType: string } | null }[];
  };
  lineItems: {
    nodes: {
      name: string;
      unfulfilledQuantity: number;
      requiresShipping: boolean;
      weight: { unit: string; value: number } | null;
    }[];
  };
};

export type Decision =
  | { kind: "send"; body: PartnerOrderIn }
  /** Shopify has not made the fulfillment orders yet. */
  | { kind: "later" }
  | { kind: "skipped" | "refused" | "waiting"; reason: string };

const HOUR = 3_600_000;
const YOUNG_MS = 10 * 60_000;
/** PROVISIONAL (cahier silent): an older order never leaves by itself. */
const OLD_MS = 14 * 86_400_000;
const CLOSED = new Set(["CLOSED", "CANCELLED", "INCOMPLETE"]);
export const DELIVERED_BY_US = new Set(["SHIPPING", "LOCAL"]);
const GRAMS: Record<string, number> = {
  GRAMS: 1,
  KILOGRAMS: 1000,
  OUNCES: 28.349523125,
  POUNDS: 453.59237,
};

/** A decimal amount of Shopify in millimes, read as text: no float product. */
export function millimes(amount: string): number {
  const m = /^(\d+)(?:\.(\d*))?$/.exec(amount.trim());
  if (!m) return 0;
  const decimals = (m[2] ?? "").padEnd(4, "0");
  return Number(m[1]) * 1000 + Number(decimals.slice(0, 3)) + (decimals[3]! >= "5" ? 1 : 0);
}

/** A text of the shop as the API stores it, at most `max` characters, the limits of the API. */
const cut = (text: string | null | undefined, max = 300): string => storedText(text ?? "", max);

/** The next pickup window in the two coming weeks, [start, end] in ms; the rule of `Payload::slot` (WooCommerce). */
export function slot(
  s: Pick<ShopifySettings, "pickup_days" | "pickup_from" | "pickup_to" | "lead_hours">,
  now: number,
): [number, number] | null {
  const ready = Math.ceil((now + s.lead_hours * HOUR) / 900_000) * 900_000;
  const today = Date.parse(`${tunisDayOf(now)}T00:00:00Z`);
  for (let day = 0; day <= 14; day++) {
    const weekday = new Date(today + day * 86_400_000).getUTCDay() || 7;
    if (!s.pickup_days.includes(weekday)) continue;
    const from = tunisTimeToUtc(now, day, s.pickup_from);
    const start = Math.max(ready, from);
    const end = tunisTimeToUtc(now, day, s.pickup_to);
    // Less than an hour left, or the whole day when it is shorter: the next day.
    if (end - start >= Math.min(HOUR, end - from)) return [start, end];
  }
  return null;
}

function weight(order: ShopifyOrderData, usual: number): number {
  let sum = 0;
  let missing = false;
  for (const line of order.lineItems.nodes) {
    if (!line.requiresShipping || line.unfulfilledQuantity <= 0) continue;
    const one = line.weight ? line.weight.value * (GRAMS[line.weight.unit] ?? 0) : 0;
    if (one > 0) sum += one * line.unfulfilledQuantity;
    else missing = true;
  }
  const grams = Math.ceil(Math.round(sum * 1000) / 1000);
  return Math.max(1, missing ? Math.max(grams, usual) : grams);
}

const utc = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z");

/** What to do with an order, as `class-payload.php` does for WooCommerce. Pure: `now` is given. */
export function decide(
  order: ShopifyOrderData | null,
  o: { settings: ShopifySettings; asked: boolean; city: string | null; now: number },
): Decision {
  const skipped = (reason: string): Decision => ({ kind: "skipped", reason });
  const refused = (reason: string): Decision => ({ kind: "refused", reason });
  const waiting = (reason: string): Decision => ({ kind: "waiting", reason });
  const s = o.settings;

  if (!order) return skipped("nothingToShip");
  if (order.cancelledAt) return skipped("canceledInShop");
  if (!order.requiresShipping) return skipped("nothingToShip");
  const age = o.now - Date.parse(order.createdAt);
  const parts = order.fulfillmentOrders.nodes;
  if (parts.length === 0) return age < YOUNG_MS ? { kind: "later" } : refused("nothingToShip");
  const open = parts.filter((p) => !CLOSED.has(p.status));
  if (open.length === 0) return skipped("alreadyFulfilled");
  const ours = open.filter(
    (p) => !p.deliveryMethod || DELIVERED_BY_US.has(p.deliveryMethod.methodType),
  );
  if (ours.length === 0) return skipped("localPickup");
  const to = order.shippingAddress;
  if (!to) return refused("address");
  if (to.countryCodeV2 !== "TN") return skipped("country");
  const paid = order.displayFinancialStatus ?? "";
  if (["REFUNDED", "VOIDED", "EXPIRED"].includes(paid)) return skipped("refunded");
  if (ours.some((p) => p.status === "ON_HOLD" || p.status === "SCHEDULED"))
    return refused("onHold");

  let cod = 0;
  if (!["PAID", "AUTHORIZED", "PARTIALLY_REFUNDED"].includes(paid)) {
    // SEC8: a name of which nothing is left (a setting saved before the rule may be one) is the name of nothing.
    const cash = fold(s.cod_payment_name);
    const toDriver =
      cash !== "" &&
      (paid === "PENDING" || paid === "PARTIALLY_PAID") &&
      order.paymentGatewayNames.some((n) => fold(n) === cash);
    if (!toDriver) return waiting("notPaid");
    const left = order.totalOutstandingSet.shopMoney;
    if (left.currencyCode !== "TND") return refused("codCurrency");
    cod = millimes(left.amount);
  }
  if (age > OLD_MS && !o.asked) return skipped("tooOld");

  const phone = [to.phone, order.phone, order.billingAddress?.phone]
    .map((typed) => (typed ? normalizePhone(typed) : null))
    .find((p) => p !== null);
  if (!phone) return refused("phone");
  const name = cut(to.name) || cut(`${to.firstName ?? ""} ${to.lastName ?? ""}`) || cut(to.company);
  const buyerCity = cut(to.city);
  const city = cut(o.city) || buyerCity;
  let address = [to.address1, to.address2, to.zip]
    .map((part) => (part ?? "").trim())
    .filter(Boolean)
    .join(", ");
  if (!name || !cut(address) || !city) return refused("address");
  // The driver still reads the city the buyer wrote.
  if (o.city && buyerCity && city !== buyerCity) address += `, ${buyerCity}`;
  if (!s.automatic && !o.asked) return waiting("manual");
  const window = slot(s, o.now);
  if (!window) return refused("noSlot");

  const content = order.lineItems.nodes
    .filter((line) => line.unfulfilledQuantity > 0)
    .map((line) => `${line.unfulfilledQuantity} x ${line.name}`)
    .join(", ");
  const reference = cut(order.name, 100);
  return {
    kind: "send",
    body: {
      ...(reference ? { reference } : {}),
      service: s.service,
      parcel_type: s.parcel_type,
      fragile: false,
      parcels: [{ weight_g: weight(order, s.default_weight_g), cod_millimes: cod }],
      content: cut(content) || reference || "-",
      payment_mode: s.payment_mode,
      pickup: {
        address: s.pickup_address,
        landmark: s.pickup_landmark,
        city: s.pickup_city,
        start_at: utc(window[0]),
        end_at: utc(window[1]),
      },
      recipient: {
        name,
        phone,
        address: cut(address),
        landmark: "",
        city,
        instructions: cut(order.note),
      },
    },
  };
}
