/**
 * PRO-08: why an order waits, was refused or was left out (`ShopifyOrder.reason`), as a key of
 * `shopifyApp.reason`. The words are those of the WooCommerce extension where it has the same case.
 */
const REASONS = {
  notPaid: "notPaid",
  manual: "manual",
  notConnected: "notConnected",
  notReady: "notReady",
  phone: "phone",
  address: "address",
  codCurrency: "codCurrency",
  noSlot: "noSlot",
  onHold: "onHold",
  unknown: "unknown",
  interrupted: "interrupted",
  shopifyAccess: "shopifyAccess",
  nothingToShip: "nothingToShip",
  localPickup: "localPickup",
  country: "country",
  canceledInShop: "canceledInShop",
  alreadyFulfilled: "alreadyFulfilled",
  refunded: "refunded",
  tooOld: "tooOld",
  // The refusals of `createPartnerOrder`, `<field>:<reason>`.
  "recipient.city:outOfZone": "cityUnknown",
  "pickup.city:outOfZone": "pickupCity",
  "account:phoneNotVerified": "phoneNotVerified",
  "account:accountSuspended": "suspended",
  "account:contractRequired": "liveContract",
  "payment_mode:contractRequired": "contract",
  "parcels:contractRequired": "codContract",
  "payment_mode:invoiceOverdue": "overdue",
  "payment_mode:creditLimitExceeded": "credit",
  "pickup.start_at:slotInvalid": "slot",
  "parcels.0.weight_g:tooHeavy": "heavy",
  "parcels:codAboveCeiling": "codTooHigh",
} as const;

export type ReasonKey = (typeof REASONS)[keyof typeof REASONS] | "other";

export const reasonKey = (reason: string): ReasonKey =>
  Object.hasOwn(REASONS, reason) ? REASONS[reason as keyof typeof REASONS] : "other";
