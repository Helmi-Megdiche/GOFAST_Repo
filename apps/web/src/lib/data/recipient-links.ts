import type { Locale } from "@fastgo/i18n";
import {
  FINAL_ORDER_STATES,
  FINAL_PARCEL_STATES,
  RECIPIENT_LINK_AFTER_DELIVERY_MS,
} from "@fastgo/domain";
import { mockDelay } from "./delay";
import { readTable, writeRow } from "./mock-db";
import {
  ACCOUNT_ORDERS,
  DELIVERY_CODES,
  RECIPIENT_LINKS,
  type AccountOrder,
  type DeliveryCode,
} from "./order-model";
import type { OrderStatus, ParcelStatus } from "./states";

/** The recipient's view of the delivery (SUI-02, R406): their own data only. Codes, millimes and ISO dates; the page owns every word. */
export type RecipientLinkView = {
  trackingNumber: string;
  status: OrderStatus;
  etaUtc: string | null;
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
  parcels: { position: number; status: ParcelStatus; deliveryCode: string | null }[];
};

export type RecipientLinkResult =
  | { status: "found"; link: RecipientLinkView }
  /** Unknown, expired and closed links are one answer: the page never says why. */
  | { status: "not-found" }
  /** Api only: 429, 5xx or a cut. */
  | { status: "unavailable" };

/** Row of fg.mock.recipientLinks, keyed by the token (ADR-3). */
type RecipientLinkRow = { orderCode: string; locale: Locale; expiresAt: string | null };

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

/** Mock of GET /v1/recipient-links/:token. The same rules as the API: a link past its expiry is a not-found, a final or expired code is null. */
export async function lookupRecipientLink(
  token: string,
  now: number = Date.now(),
): Promise<RecipientLinkResult> {
  await mockDelay();
  // loaded here: the fixtures import this file to mint their links, a static import would be a cycle
  const { seedOrderFixtures } = await import("./fixtures/orders");
  const { orderHistory, parcelsOf } = await import("./account-orders");
  seedOrderFixtures();
  const row = readTable<RecipientLinkRow>(RECIPIENT_LINKS)[token];
  if (!row || (row.expiresAt !== null && Date.parse(row.expiresAt) <= now))
    return { status: "not-found" };
  const order = readTable<AccountOrder>(ACCOUNT_ORDERS)[row.orderCode];
  if (!order) return { status: "not-found" };
  const parcels = parcelsOf(order.code).filter((p) => p.status !== "canceled");
  const codes = readTable<DeliveryCode>(DELIVERY_CODES);
  // What is still to pay at the door (as the API view): the COD of the parcels not over, the freight while the order is not over.
  const over = (status: string) =>
    FINAL_PARCEL_STATES.some((s) => s === status) || status === "returning";
  const cod = parcels.reduce((sum, p) => sum + (over(p.status) ? 0 : (p.codMillimes ?? 0)), 0);
  const freight =
    order.freightPayer === "recipient" && !FINAL_ORDER_STATES.includes(order.status)
      ? order.totalMillimes
      : 0;
  return {
    status: "found",
    link: {
      trackingNumber: order.code,
      status: order.status,
      etaUtc: order.etaUtc,
      history: orderHistory(order.code),
      locale: row.locale,
      senderName: null,
      amountDueMillimes: cod + freight,
      address: order.recipient.address,
      landmark: null,
      instructions: "",
      parcels: parcels.map((p) => {
        const code = codes[p.id];
        const live =
          code && !over(p.status) && (code.expiresAt === null || Date.parse(code.expiresAt) > now);
        return { position: p.index, status: p.status, deliveryCode: live ? code.code : null };
      }),
    },
  };
}
