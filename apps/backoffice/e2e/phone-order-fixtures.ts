import type { components } from "@fastgo/contract";
import { ID_B, ORDER_RECEIVED } from "./orders-fixtures";

// Fake services, customers and quotes for the phone order (BO-04 DR04) e2e. Typed on the contract. Fake names and Tunisian-format fake phones.

type Catalog = components["schemas"]["ServiceCatalog"];
type Quote = components["schemas"]["Quote"];
type Customer = components["schemas"]["CustomerLookup"];

export const ZONE_LAC = "7a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0b01";
export const ZONE_BARDO = "7a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0b02";
export const QUOTE_ID = "9c1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d01";
export const CUSTOMER_ID = "5e1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0e01";
export const MERCHANT_ID = "5e1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0e02";

export const CATALOG: Catalog = {
  offers: [
    {
      code: "express",
      from_price_millimes: null,
      packaging_price_millimes: null,
      cutoff_time: null,
    },
    {
      code: "standard",
      from_price_millimes: null,
      packaging_price_millimes: null,
      cutoff_time: null,
    },
    {
      code: "scheduled",
      from_price_millimes: null,
      packaging_price_millimes: null,
      cutoff_time: null,
    },
  ],
  parcel_types: [
    { code: "document", max_weight_g: null, max_side_cm: null },
    { code: "small", max_weight_g: null, max_side_cm: null },
    { code: "medium", max_weight_g: null, max_side_cm: null },
    { code: "large", max_weight_g: null, max_side_cm: null },
  ],
  forbidden_objects: null,
  extras: [
    { code: "fragile", fee_millimes: null },
    { code: "declaredValue", fee_millimes: null },
    { code: "retry", fee_millimes: null },
    { code: "return", fee_millimes: null },
  ],
  terms: {
    quote_validity_minutes: 15,
    claim_report_delay_hours: 48,
    claim_answer_hours: 48,
    promise_express_hours: 12,
    promise_standard_days: 1,
  },
  zones: [
    {
      id: ZONE_LAC,
      name: "Lac 2",
      name_ar: "البحيرة 2",
      name_en: "Lac 2",
      governorate: "Tunis",
      governorate_ar: "تونس",
      governorate_en: "Tunis",
    },
    {
      id: ZONE_BARDO,
      name: "Bardo",
      name_ar: "باردو",
      name_en: "Bardo",
      governorate: "Tunis",
      governorate_ar: "تونس",
      governorate_en: "Tunis",
    },
  ],
};

/** A caller's account: a customer with a verified phone. */
export const CUSTOMER: Customer = {
  id: CUSTOMER_ID,
  kind: "customer",
  name: "Amel B.",
  phone_verified: true,
};
export const MERCHANT: Customer = {
  id: MERCHANT_ID,
  kind: "merchant",
  name: "Boutique Yasmine",
  phone_verified: true,
};
export const UNVERIFIED: Customer = { ...CUSTOMER, phone_verified: false };
export const CALLER_PHONE = "20 123 456";
export const CALLER_E164 = "+21620123456";

/** 8,330 TND: three lines with an amount, VAT and stamp not confirmed yet (null). */
export const QUOTE: Quote = {
  id: QUOTE_ID,
  service: "standard",
  parcel_type: "small",
  departure: { zone_id: ZONE_LAC, zone_name: "Lac 2" },
  arrival: { zone_id: ZONE_BARDO, zone_name: "Bardo" },
  parcels: [{ weight_g: 2000 }],
  packaging: false,
  fragile: false,
  lines: [
    { kind: "base", unit_millimes: 5000, count: 1, millimes: 5000 },
    { kind: "distance", unit_millimes: 2000, count: 1, millimes: 2000 },
    { kind: "weight", unit_millimes: 0, count: 1, millimes: 0 },
    { kind: "options", unit_millimes: 0, count: 1, millimes: 0 },
    { kind: "packaging", unit_millimes: 0, count: 1, millimes: 0 },
    { kind: "surcharge", unit_millimes: 1330, count: 1, millimes: 1330 },
    { kind: "vat", unit_millimes: null, count: 1, millimes: null },
    { kind: "stamp", unit_millimes: null, count: 1, millimes: null },
  ],
  total_millimes: 8330,
  tax_basis: null,
  amount_ht_millimes: null,
  amount_ttc_millimes: null,
  departure_pinned: false,
  arrival_pinned: false,
  surcharges: [
    { code: "night", millimes: 500, ceiling_millimes: 900 },
    { code: "demand", millimes: 830, ceiling_millimes: 1000 },
  ],
  surcharge: null,
  announced_fees: {
    retry_fee_millimes: 0,
    return_fee_millimes: 5_000,
    travel_fee_millimes: 5_000,
  },
  code_value_threshold_millimes: null,
  quoted_at: "2026-12-10T08:00:00Z",
  expires_at: "2026-12-10T08:15:00Z",
};

/** The order the API answers with, and the same order for A03 once the page has opened it. */
export const CREATED = { ...ORDER_RECEIVED, id: ID_B, tracking_number: "FG-7K4M-2QXP" };
