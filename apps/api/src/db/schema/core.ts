import { getTableColumns, sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  customType,
  check,
  date,
  doublePrecision,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  uuid,
  smallint,
  time,
} from "drizzle-orm/pg-core";

/**
 * Typed view of the tables. The SQL files in `migrations/` are the source of truth (RLS, roles,
 * triggers and PostGIS live there only); a test compares this file with the migrated database.
 */
export const core = pgSchema("core");

/** PostGIS `geography`, read and written as EWKT text by the queries that need it. */
const geography = (name: string, shape: string) =>
  customType<{ data: string }>({ dataType: () => `geography(${shape}, 4326)` })(name);

/** Money in millimes. A `bigint` read as a JS number: 2^53 millimes is far above any amount. */
export const millimes = (name: string) => bigint(name, { mode: "number" });

const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

export const zones = core.table("zones", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull().unique(),
  nameAr: text("name_ar").notNull(),
  nameEn: text("name_en").notNull(),
  governorate: text("governorate"),
  area: geography("area", "MultiPolygon"),
  active: boolean("active").notNull().default(true),
  dailyCapacity: integer("daily_capacity"),
});

export const services = core.table("services", {
  code: text("code").primaryKey(),
  active: boolean("active").notNull().default(true),
});

/** ADM2 (R206): a price grid, general (`contractId` null) or of one merchant contract. A null fee keeps the setting. */
export const priceLists = core.table("price_lists", {
  id: uuid("id").primaryKey().defaultRandom(),
  contractId: uuid("contract_id"),
  version: integer("version").notNull(),
  status: text("status").notNull().default("draft"),
  effectiveOn: date("effective_on").notNull(),
  validFrom: timestamp("valid_from", { withTimezone: true }),
  distanceMillimes: millimes("distance_millimes"),
  weightIncludedG: integer("weight_included_g"),
  weightPerKgMillimes: millimes("weight_per_kg_millimes"),
  fragileMillimes: millimes("fragile_millimes"),
  createdBy: uuid("created_by"),
  createdAt: createdAt(),
  approvedBy: uuid("approved_by"),
  approvedAt: timestamp("approved_at", { withTimezone: true }),
});

/** GES-10 (0179): the merchant quotes. Content never changes; written by definers only. */
export const merchantQuotes = core.table("merchant_quotes", {
  id: uuid("id").primaryKey().defaultRandom(),
  number: text("number").notNull(),
  ticketRef: text("ticket_ref"),
  companyId: uuid("company_id"),
  shop: text("shop").notNull(),
  phoneE164: text("phone_e164").notNull(),
  email: text("email"),
  validUntil: date("valid_until").notNull(),
  creditLimitMillimes: millimes("credit_limit_millimes").notNull(),
  paymentTermsDays: integer("payment_terms_days").notNull(),
  codCycle: text("cod_cycle").notNull(),
  codOffsetsOverdue: boolean("cod_offsets_overdue").notNull(),
  prices: jsonb("prices").notNull(),
  fees: jsonb("fees").notNull(),
  status: text("status").notNull().default("draft"),
  createdBy: uuid("created_by").notNull(),
  createdAt: createdAt(),
  approvedBy: uuid("approved_by"),
  approvedAt: timestamp("approved_at", { withTimezone: true }),
  closedBy: uuid("closed_by"),
  closedAt: timestamp("closed_at", { withTimezone: true }),
  contractId: uuid("contract_id"),
  priceListId: uuid("price_list_id"),
  contractedBy: uuid("contracted_by"),
  contractedAt: timestamp("contracted_at", { withTimezone: true }),
});

/** CMD-10, R204 (0131): the promo codes. Content never changes; `status` is draft, approved or stopped. */
export const promoCodes = core.table("promo_codes", {
  id: uuid("id").primaryKey().defaultRandom(),
  code: text("code").notNull(),
  kind: text("kind").notNull(),
  percent: integer("percent"),
  amountMillimes: millimes("amount_millimes"),
  maxDiscountMillimes: millimes("max_discount_millimes"),
  startsOn: date("starts_on").notNull(),
  endsOn: date("ends_on").notNull(),
  maxUses: integer("max_uses").notNull(),
  maxUsesPerCustomer: integer("max_uses_per_customer").notNull(),
  status: text("status").notNull().default("draft"),
  createdBy: uuid("created_by").notNull(),
  createdAt: createdAt(),
  approvedBy: uuid("approved_by"),
  approvedAt: timestamp("approved_at", { withTimezone: true }),
  stoppedBy: uuid("stopped_by"),
  stoppedAt: timestamp("stopped_at", { withTimezone: true }),
});

/** BO-18 (0172): the campaigns. Content never changes; `status` is draft, approved or stopped. */
export const campaigns = core.table("campaigns", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  audience: text("audience").notNull(),
  sms: jsonb("sms").$type<{ fr: string; ar: string; en: string }>(),
  email: jsonb("email").$type<Record<"fr" | "ar" | "en", { subject: string; body: string }>>(),
  startsOn: date("starts_on").notNull(),
  endsOn: date("ends_on").notNull(),
  status: text("status").notNull().default("draft"),
  createdBy: uuid("created_by").notNull(),
  createdAt: createdAt(),
  approvedBy: uuid("approved_by"),
  approvedAt: timestamp("approved_at", { withTimezone: true }),
  stoppedBy: uuid("stopped_by"),
  stoppedAt: timestamp("stopped_at", { withTimezone: true }),
  queuedAt: timestamp("queued_at", { withTimezone: true }),
  cutShort: boolean("cut_short").notNull().default(false),
});

/** BO-18 (0172): one message of a campaign to one person on one channel; for definers only. No address is kept. */
export const campaignMessages = core.table("campaign_messages", {
  id: uuid("id").primaryKey().defaultRandom(),
  campaignId: uuid("campaign_id").notNull(),
  accountId: uuid("account_id").notNull(),
  channel: text("channel").notNull(),
  status: text("status").notNull().default("queued"),
  attempts: integer("attempts").notNull().default(0),
  lastTryAt: timestamp("last_try_at", { withTimezone: true }),
  sentAt: timestamp("sent_at", { withTimezone: true }),
  createdAt: createdAt(),
  tokenHash: customType<{ data: Buffer }>({ dataType: () => "bytea" })("token_hash"),
  optedOutAt: timestamp("opted_out_at", { withTimezone: true }),
});

/** ZA8 (0195): the growing pause of the campaign SMS; at most one row, the worker only. */
export const campaignSmsPause = core.table("campaign_sms_pause", {
  id: boolean("id").primaryKey().default(true),
  pauses: integer("pauses").notNull(),
  pausedUntil: timestamp("paused_until", { withTimezone: true }).notNull(),
});

/** BO-18 (0195): when a person agreed to offers or withdrew. Only added to, by the trigger on `core.accounts`. */
export const offerConsents = core.table("offer_consents", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  accountId: uuid("account_id")
    .notNull()
    .references(() => accounts.id),
  agreed: boolean("agreed").notNull(),
  source: text("source", {
    enum: ["profile", "message_link", "one_click", "account_closed", "other"],
  }).notNull(),
  at: timestamp("at", { withTimezone: true }).notNull(),
  recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * The rows of a grid, per zone (R204, R206). `zoneId` null = every zone. `withPackaging = false` is the base
 * price; `true` is the packaging supplement per parcel. One row per grid, service, packaging and zone.
 */
export const prices = core.table("prices", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  priceListId: uuid("price_list_id")
    .notNull()
    .references(() => priceLists.id),
  serviceCode: text("service_code")
    .notNull()
    .references(() => services.code),
  withPackaging: boolean("with_packaging").notNull(),
  millimes: millimes("millimes"),
  zoneId: uuid("zone_id").references(() => zones.id),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** One row (`id` is always true). A null is a value GOFAST has not given. */
export const pricingSettings = core.table("pricing_settings", {
  id: boolean("id").primaryKey().default(true),
  distanceMillimes: millimes("distance_millimes").notNull().default(0),
  weightIncludedG: integer("weight_included_g").notNull().default(2000),
  weightPerKgMillimes: millimes("weight_per_kg_millimes").notNull().default(0),
  retryFeeMillimes: millimes("retry_fee_millimes").notNull().default(0),
  returnFeeMillimes: millimes("return_fee_millimes").notNull().default(5000),
  /** BOR5 R505 (0094): the travel fee of a pickup made impossible by the customer, PROVISIONAL. */
  travelFeeMillimes: millimes("travel_fee_millimes").notNull().default(5000),
  /** GES-02 (0133): how long an uploaded document of each kind is kept, in months. Null: not decided, nothing is erased. */
  documentOrderMonths: integer("document_order_months"),
  documentCustomerMonths: integer("document_customer_months"),
  documentContractMonths: integer("document_contract_months"),
  documentDriverMonths: integer("document_driver_months"),
  documentVehicleMonths: integer("document_vehicle_months"),
  documentStaffMonths: integer("document_staff_months"),
  /** FE-02, FE-03 (0162): the cut-off times (minutes after midnight, Tunis), the limits of the parcel types, the forbidden objects. */
  cutoffExpressTime: integer("cutoff_express_time"),
  cutoffStandardTime: integer("cutoff_standard_time"),
  cutoffScheduledTime: integer("cutoff_scheduled_time"),
  parcelDocumentMaxWeightG: integer("parcel_document_max_weight_g"),
  parcelSmallMaxWeightG: integer("parcel_small_max_weight_g"),
  parcelMediumMaxWeightG: integer("parcel_medium_max_weight_g"),
  parcelLargeMaxWeightG: integer("parcel_large_max_weight_g"),
  parcelDocumentMaxSideCm: integer("parcel_document_max_side_cm"),
  parcelSmallMaxSideCm: integer("parcel_small_max_side_cm"),
  parcelMediumMaxSideCm: integer("parcel_medium_max_side_cm"),
  parcelLargeMaxSideCm: integer("parcel_large_max_side_cm"),
  forbiddenObjects: jsonb("forbidden_objects").$type<{ fr: string; ar: string; en: string }>(),
  /** R803, GH-239 (0168): the claims a customer may open in a rolling hour, PROVISIONAL. */
  claimsPerHour: integer("claims_per_hour").notNull().default(20),
  /** ZA3 (0192), PROVISIONAL: the delivery values, stamped on each new quote and order. */
  deliveryAttemptsMax: integer("delivery_attempts_max").notNull().default(2),
  recipientAnswerHours: integer("recipient_answer_hours").notNull().default(24),
  depotKeepingHours: integer("depot_keeping_hours").notNull().default(48),
  codeValueThresholdMillimes: millimes("code_value_threshold_millimes"),
  quoteValidityMinutes: integer("quote_validity_minutes").notNull().default(15),
  weightToleranceFlatG: integer("weight_tolerance_flat_g").notNull().default(500),
  weightToleranceFlatUpToG: integer("weight_tolerance_flat_up_to_g").notNull().default(5000),
  weightTolerancePercent: integer("weight_tolerance_percent").notNull().default(10),
  claimReportDelayHours: integer("claim_report_delay_hours").notNull().default(48),
  claimFlatCapMillimes: millimes("claim_flat_cap_millimes").notNull().default(100000),
  claimReopenDays: integer("claim_reopen_days").notNull().default(30),
  claimAnswerHours: integer("claim_answer_hours").notNull().default(48),
  /** AL20 (0197): the number drivers call, as E.164 digits; NULL until set. */
  driverManagerPhone: bigint("driver_manager_phone", { mode: "number" }),
  /** FE-12 (0204): the address of the head office and its point, or NULL while none is set. */
  headOffice: jsonb("head_office").$type<{
    fr: string;
    ar: string;
    en: string;
    lat: number;
    lng: number;
  }>(),
  maxParcels: integer("max_parcels").notNull().default(10),
  maxParcelWeightG: integer("max_parcel_weight_g"),
  taxBasis: text("tax_basis"),
  vatMillimes: millimes("vat_millimes"),
  stampMillimes: millimes("stamp_millimes"),
  fragileFeeMillimes: millimes("fragile_fee_millimes"),
  declaredValueFeeMillimes: millimes("declared_value_fee_millimes"),
  rainActive: boolean("rain_active").notNull().default(false),
  rainSurchargeMillimes: millimes("rain_surcharge_millimes"),
  rainCeilingMillimes: millimes("rain_ceiling_millimes"),
  /** ADM4 (0092, R207): the night and high-demand surcharges, null until GOFAST gives them; a surcharge is never on while a value is missing. */
  nightActive: boolean("night_active").notNull().default(false),
  nightSurchargeMillimes: millimes("night_surcharge_millimes"),
  nightCeilingMillimes: millimes("night_ceiling_millimes"),
  /** The night hours in Africa/Tunis. */
  nightStartHour: integer("night_start_hour"),
  nightEndHour: integer("night_end_hour"),
  demandActive: boolean("demand_active").notNull().default(false),
  demandSurchargeMillimes: millimes("demand_surcharge_millimes"),
  demandCeilingMillimes: millimes("demand_ceiling_millimes"),
  /** D7: the fee after the driver arrived (5 DT), PROVISIONAL (0012). */
  cancelFeeMillimes: millimes("cancel_fee_millimes").notNull().default(5000),
  /** D8: automatic confirmation up to this total (100 DT), PROVISIONAL (0012). */
  autoConfirmMaxMillimes: millimes("auto_confirm_max_millimes").notNull().default(100000),
  /** R209, BO-05 (0112), PROVISIONAL (issue #106): this many refused orders in that many days and an agent confirms. Null: check off. */
  autoConfirmRefusalsCount: integer("auto_confirm_refusals_count").default(3),
  autoConfirmRefusalsDays: integer("auto_confirm_refusals_days").notNull().default(30),
  /** GH-187 R304: the B2B cash ceiling of an order (1 000 DT), PROVISIONAL, admin-editable (0023). */
  cashCeilingB2bMillimes: millimes("cash_ceiling_b2b_millimes").notNull().default(1000000),
  /** GH-234 R304: the B2C cash ceiling (500 DT, sourced), the warning level (80 %) and the handover cutoff hour (18, Africa/Tunis): PROVISIONAL (plan #234, approved by Helmi 15 Dec 2026), admin-editable (0033). */
  cashCeilingB2cMillimes: millimes("cash_ceiling_b2c_millimes").notNull().default(500000),
  cashWarnPercent: integer("cash_warn_percent").notNull().default(80),
  cashHandoverCutoffHour: integer("cash_handover_cutoff_hour").notNull().default(18),
  /** GH-466 (0124, PROVISIONAL): the hours a driver has to answer a cash count with a gap before it is settled without them. */
  cashAnswerHours: integer("cash_answer_hours").notNull().default(48),
  /** GH-290 (0044, G-40, PROVISIONAL): a driver is present when a request of his phone is more recent than this. */
  driverPresenceSeconds: integer("driver_presence_seconds").notNull().default(300),
  /** GH-293 (0046, R303, G-39, PROVISIONAL): the logistics manager is alerted after this many refusals of one order. NULL: no alert. */
  missionRefusalsAlert: integer("mission_refusals_alert").default(3),
  /** GH-296 (0048, R303, G-32, PROVISIONAL): an offer made through the app ends this many seconds after it was made. NULL: no limit. */
  missionOfferSeconds: integer("mission_offer_seconds").default(120),
  /** BO-15 (0132): automatic dispatch offers from this many minutes before the window. NULL (as the platform comes): off. */
  autoDispatchLeadMinutes: integer("auto_dispatch_lead_minutes"),
  /** GH-230 (0050, R403, PROVISIONAL): a proof farther than this many metres from the recipient's address raises an alert. NULL: off. */
  proofDistanceAlertM: integer("proof_distance_alert_m").default(500),
  /** GH-230 (0050, R404, PROVISIONAL): this many delivery-proof alerts of one driver in the window escalate to operations. NULL: off. */
  driverAlertsEscalateCount: integer("driver_alerts_escalate_count").default(3),
  /** GH-230 (0050, R404, PROVISIONAL): the window of that count, in hours. NULL: off. */
  driverAlertsWindowHours: integer("driver_alerts_window_hours").default(168),
  /** ADM3 (0086, SUI-01): the delivery promise, hours after the pickup (Express) and days to the Tunis midnight (Standard). Admin-editable. */
  promiseExpressHours: integer("promise_express_hours").notNull().default(12),
  promiseStandardDays: integer("promise_standard_days").notNull().default(1),
  /** BOR4 (0093, R210, values of Helmi, 22 Dec 2026): an order still `received` this many minutes after it was made alerts the agents. Express is sooner. */
  confirmAlertExpressMinutes: integer("confirm_alert_express_minutes").notNull().default(15),
  confirmAlertStandardMinutes: integer("confirm_alert_standard_minutes").notNull().default(60),
});

/** A public quote: no owner, a keyed hash of each address and no address text. */
export const quotes = core.table("quotes", {
  id: uuid("id").primaryKey().defaultRandom(),
  departureKeyHash: text("departure_key_hash").notNull(),
  arrivalKeyHash: text("arrival_key_hash").notNull(),
  serviceCode: text("service_code")
    .notNull()
    .references(() => services.code),
  parcelType: text("parcel_type").notNull(),
  parcels: jsonb("parcels").notNull(),
  packaging: boolean("packaging").notNull(),
  fragile: boolean("fragile").notNull(),
  declaredValueMillimes: millimes("declared_value_millimes"),
  departureZoneId: uuid("departure_zone_id")
    .notNull()
    .references(() => zones.id),
  arrivalZoneId: uuid("arrival_zone_id")
    .notNull()
    .references(() => zones.id),
  departurePinned: boolean("departure_pinned").notNull(),
  arrivalPinned: boolean("arrival_pinned").notNull(),
  lines: jsonb("lines").notNull(),
  totalMillimes: millimes("total_millimes").notNull(),
  taxBasis: text("tax_basis"),
  amountHtMillimes: millimes("amount_ht_millimes"),
  amountTtcMillimes: millimes("amount_ttc_millimes"),
  /** R207: the surcharges of the price by name, amount and ceiling (0092). */
  surcharges: jsonb("surcharges").notNull().default([]),
  /** R207: the pickup slot start the night surcharge was decided for (0092); null: none was given. */
  pickupStartAt: timestamp("pickup_start_at", { withTimezone: true }),
  priceListValidFrom: timestamp("price_list_valid_from", { withTimezone: true }).notNull(),
  /** R504, R505 (0107): the fees the quote announces, written by the database from the settings. */
  retryFeeMillimes: millimes("retry_fee_millimes").notNull().default(0),
  returnFeeMillimes: millimes("return_fee_millimes").notNull().default(5000),
  travelFeeMillimes: millimes("travel_fee_millimes").notNull().default(5000),
  /** ZA3 (0192): the declared-value threshold the quote was made with, written by the database; null: none. */
  codeValueThresholdMillimes: millimes("code_value_threshold_millimes"),
  /** CMD-10 (0131): the promo code priced in the discount line. */
  promoCodeId: uuid("promo_code_id").references(() => promoCodes.id),
  quotedAt: timestamp("quoted_at", { withTimezone: true }).notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

export const accounts = core.table("accounts", {
  id: uuid("id").primaryKey().defaultRandom(),
  kind: text("kind").notNull(),
  role: text("role").notNull(),
  fullName: text("full_name"),
  // 0022 (GH-205): the first word of full_name, generated by the database; never written.
  firstName: text("first_name").generatedAlwaysAs(
    sql`nullif(split_part(btrim(full_name), ' ', 1), '')`,
  ),
  phoneE164: text("phone_e164").unique(),
  phoneVerifiedAt: timestamp("phone_verified_at", { withTimezone: true }),
  // 0171 (R209): the phone was proved by a code read to an agent, so the first phone order waits for an agent.
  phoneProvedToStaff: boolean("phone_proved_to_staff").notNull().default(false),
  sessionsValidFrom: timestamp("sessions_valid_from", { withTimezone: true })
    .notNull()
    .default(sql`'epoch'`),
  email: text("email"),
  // 0103 (#213): set once a code sent to `email` was typed back, or Google proved it. Written by definers only.
  emailVerifiedAt: timestamp("email_verified_at", { withTimezone: true }),
  googleSub: text("google_sub").unique(),
  // 0042 (GH-212): when a new account accepted the terms. Written by the sign-up definers only.
  termsAcceptedAt: timestamp("terms_accepted_at", { withTimezone: true }),
  passwordHash: text("password_hash"),
  locale: text("locale").notNull().default("fr"),
  status: text("status").notNull().default("active"),
  closedAt: timestamp("closed_at", { withTimezone: true }),
  // 0089 (ADM5): the last back-office sign-in, written by a definer only.
  lastSignInAt: timestamp("last_sign_in_at", { withTimezone: true }),
  notifySms: boolean("notify_sms").notNull().default(true),
  notifyEmail: boolean("notify_email").notNull().default(true),
  notifyOffers: boolean("notify_offers").notNull().default(false),
  createdAt: createdAt(),
  // BOR8 (0101): both set while staff have suspended the customer.
  suspendedAt: timestamp("suspended_at", { withTimezone: true }),
  suspensionReason: text("suspension_reason"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const companies = core.table("companies", {
  id: uuid("id").primaryKey().defaultRandom(),
  legalName: text("legal_name").notNull(),
  taxNumber: text("tax_number"),
  billingAddressId: uuid("billing_address_id"),
  status: text("status").notNull().default("active"),
  createdAt: createdAt(),
  // BOR8 (0101): both set while staff have suspended the customer.
  suspendedAt: timestamp("suspended_at", { withTimezone: true }),
  suspensionReason: text("suspension_reason"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const companyMembers = core.table(
  "company_members",
  {
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id),
    role: text("role").notNull(),
    createdAt: createdAt(),
    /** MER6 (0076): the membership ended; never deleted. */
    removedAt: timestamp("removed_at", { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.companyId, t.accountId] })],
);

/** SEC2 (0214): a person invited into a company, who has no account from it. The definers write it; the worker deletes the old ones. */
export const teamInvitations = core.table("team_invitations", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: uuid("company_id")
    .notNull()
    .references(() => companies.id),
  // null once canceled, with the e-mail (CHECK team_invitations_person)
  name: text("name"),
  phoneE164: text("phone_e164"),
  email: text("email"),
  role: text("role").notNull(),
  invitedBy: uuid("invited_by").references(() => accounts.id),
  locale: text("locale").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  canceledAt: timestamp("canceled_at", { withTimezone: true }),
});

export const addresses = core.table(
  "addresses",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerAccountId: uuid("owner_account_id").references(() => accounts.id),
    ownerCompanyId: uuid("owner_company_id").references(() => companies.id),
    label: text("label"),
    line: text("line"), // null only once erased_at is set (0016, CHECK addresses_erased_line)
    landmark: text("landmark").notNull().default(""),
    location: geography("location", "Point"),
    zoneId: uuid("zone_id").references(() => zones.id),
    isPickupPoint: boolean("is_pickup_point").notNull().default(false),
    isDefault: boolean("is_default").notNull().default(false), // 0196: the company's default pickup point
    landmarkByRecipient: boolean("landmark_by_recipient").notNull().default(false), // 0175
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    erasedAt: timestamp("erased_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  () => [check("addresses_one_owner", sql`num_nonnulls(owner_account_id, owner_company_id) = 1`)],
);

export const recipients = core.table("recipients", {
  id: uuid("id").primaryKey().defaultRandom(),
  ownerAccountId: uuid("owner_account_id").references(() => accounts.id),
  ownerCompanyId: uuid("owner_company_id").references(() => companies.id),
  name: text("name"), // null only once erased_at is set (0016)
  phoneE164: text("phone_e164"),
  addressId: uuid("address_id").references(() => addresses.id),
  locale: text("locale").notNull().default("fr"),
  archivedAt: timestamp("archived_at", { withTimezone: true }),
  erasedAt: timestamp("erased_at", { withTimezone: true }),
  createdAt: createdAt(),
});

const tstz = (name: string) => timestamp(name, { withTimezone: true });

export const orders = core.table("orders", {
  id: uuid("id").primaryKey().defaultRandom(),
  trackingNumber: text("tracking_number").notNull().unique(),
  ownerAccountId: uuid("owner_account_id").references(() => accounts.id),
  ownerCompanyId: uuid("owner_company_id").references(() => companies.id),
  createdBy: uuid("created_by").references(() => accounts.id),
  idempotencyScope: text("idempotency_scope").unique(),
  service: text("service").notNull(),
  paymentMode: text("payment_mode").notNull(),
  freightPayer: text("freight_payer").notNull(),
  recipientLocale: text("recipient_locale").notNull().default("fr"),
  status: text("status").notNull().default("received"),
  totalMillimes: millimes("total_millimes").notNull(),
  pickupAddressId: uuid("pickup_address_id")
    .notNull()
    .references(() => addresses.id),
  recipientId: uuid("recipient_id")
    .notNull()
    .references(() => recipients.id),
  createdAt: createdAt(),
  updatedAt: tstz("updated_at").notNull().defaultNow(),
  /** Set by a trigger when the status enters an end state; R406 closes the recipient link 24 h later. */
  endedAt: tstz("ended_at"),
  /** QA5 (0167, PRO-07): the shop's own order number, on a partner order only. */
  shopReference: text("shop_reference"),
  // GH-22 (0011): what the quote and the form give. Nullable: a row made before the API has no quote.
  quoteId: uuid("quote_id"),
  lines: jsonb("lines"),
  nullLines: text("null_lines").array(),
  priceListValidFrom: tstz("price_list_valid_from"),
  /** ADM2 (0083, R206): the grid the order was priced on; set at its creation, never changed. -> price_lists. */
  priceListId: uuid("price_list_id"),
  /** CMD-10 (0131): the promo code of the order; set at its creation, never changed. -> promo_codes. */
  promoCodeId: uuid("promo_code_id"),
  /** ADM4 (0092, R207): the surcharges of the order by name, written at creation and by core.edit_order. */
  surcharges: jsonb("surcharges").notNull().default([]),
  departureZoneId: uuid("departure_zone_id").references(() => zones.id),
  arrivalZoneId: uuid("arrival_zone_id").references(() => zones.id),
  addressUnconfirmed: boolean("address_unconfirmed").notNull().default(false),
  /** R209, BO-05 (0112): why the system left the order to an agent, as found at its creation. */
  holdReasons: text("hold_reasons")
    .array()
    .notNull()
    .default(sql`'{}'`),
  senderName: text("sender_name"),
  senderPhone: text("sender_phone"),
  pickupSlotStart: tstz("pickup_slot_start"),
  pickupSlotEnd: tstz("pickup_slot_end"),
  deliverySlotStart: tstz("delivery_slot_start"),
  deliverySlotEnd: tstz("delivery_slot_end"),
  deliveryInstructions: text("delivery_instructions").notNull().default(""),
  content: text("content"),
  fragile: boolean("fragile").notNull().default(false),
  packaging: boolean("packaging").notNull().default(false),
  declaredValueMillimes: bigint("declared_value_millimes", { mode: "number" }),
  freightPayerAccepted: boolean("freight_payer_accepted").notNull().default(false),
  termsAcceptedAt: tstz("terms_accepted_at"),
  /** R202: a keyed MAC of the request body, set with the idempotency scope (0011). */
  idempotencyBodyHash: text("idempotency_body_hash"),
  // GH-22 (0012): set by the cancel definer only.
  canceledAt: tstz("canceled_at"),
  cancelFee: text("cancel_fee"),
  cancelFeeMillimes: bigint("cancel_fee_millimes", { mode: "number" }),
  /**
   * R504, R505 (0107): the fees the order announced, written by the database at creation (from its quote, else the settings); the
   * application never chooses them. The default only lets a typed insert leave them out.
   */
  retryFeeMillimes: bigint("retry_fee_millimes", { mode: "number" }).notNull().default(0),
  returnFeeMillimes: bigint("return_fee_millimes", { mode: "number" }).notNull().default(5000),
  travelFeeMillimes: bigint("travel_fee_millimes", { mode: "number" }).notNull().default(5000),
  /** ZA3 (0192): the delivery values the order was told, written by the database at creation; never chosen by the application. */
  deliveryAttemptsMax: integer("delivery_attempts_max").notNull().default(2),
  recipientAnswerHours: integer("recipient_answer_hours").notNull().default(24),
  depotKeepingHours: integer("depot_keeping_hours").notNull().default(48),
  codeValueThresholdMillimes: bigint("code_value_threshold_millimes", { mode: "number" }),
  /** ZA4 (0194): the weight gap, report delay and flat cap the order keeps, written by the database at creation. */
  weightToleranceFlatG: integer("weight_tolerance_flat_g").notNull().default(500),
  weightToleranceFlatUpToG: integer("weight_tolerance_flat_up_to_g").notNull().default(5000),
  weightTolerancePercent: integer("weight_tolerance_percent").notNull().default(10),
  claimReportDelayHours: integer("claim_report_delay_hours").notNull().default(48),
  claimFlatCapMillimes: bigint("claim_flat_cap_millimes", { mode: "number" })
    .notNull()
    .default(100000),
  canceledBy: uuid("canceled_by").references(() => accounts.id),
});

export const parcels = core.table("parcels", {
  id: uuid("id").primaryKey().defaultRandom(),
  orderId: uuid("order_id")
    .notNull()
    .references(() => orders.id),
  barcode: text("barcode").unique(),
  /** 1 to n, the order of the parcels in the request (0011). An old row has none. */
  position: integer("position"),
  size: text("size").notNull(),
  weightDeclaredG: integer("weight_declared_g").notNull(),
  weightMeasuredG: integer("weight_measured_g"),
  declaredValueMillimes: millimes("declared_value_millimes").notNull().default(0),
  codMillimes: millimes("cod_millimes").notNull().default(0),
  proofLevel: text("proof_level").notNull(),
  attempts: integer("attempts").notNull().default(0),
  status: text("status").notNull().default("to_collect"),
  /** INV4 R606 (0069): who caused the return (`none`, `gofast`); set by `core.hand_back_parcel`. */
  returnFault: text("return_fault"),
  /** WA5 (0202): the driver who disappeared with it, until staff get it back or the parcel ends. */
  recoverFrom: uuid("recover_from").references(() => accounts.id),
  /** WA5 (0202): a `returning` parcel got back at the depot, so its last failure no longer says who carries it. Emptied by any change of state. */
  recoveredAt: tstz("recovered_at"),
  createdAt: createdAt(),
  updatedAt: tstz("updated_at").notNull().defaultNow(),
});

export const missions = core.table("missions", {
  id: uuid("id").primaryKey().defaultRandom(),
  orderId: uuid("order_id")
    .notNull()
    .references(() => orders.id),
  driverId: uuid("driver_id").references(() => accounts.id),
  kind: text("kind").notNull(),
  status: text("status").notNull().default("proposed"),
  endReason: text("end_reason"),
  /** BO-15 (0132): set by `core.unassign_mission`: staff took it back, the server leaves the order to them. */
  takenBack: boolean("taken_back").notNull().default(false),
  offeredAt: tstz("offered_at").notNull().defaultNow(),
  expiresAt: tstz("expires_at"),
  /** GH-205 DA3 (0033): set by `core.accept_mission`. */
  acceptedAt: tstz("accepted_at"),
  arrivedAt: tstz("arrived_at"),
  finishedAt: tstz("finished_at"),
  /** GH-205 DA3 (0033): the motivated refusal (LIV-03), set by `core.refuse_mission`. */
  refusalReason: text("refusal_reason"),
  createdAt: createdAt(),
});

export const statusEvents = core.table("status_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  eventId: uuid("event_id").notNull().unique().defaultRandom(),
  orderId: uuid("order_id")
    .notNull()
    .references(() => orders.id),
  subjectType: text("subject_type").notNull(),
  subjectId: uuid("subject_id").notNull(),
  fromStatus: text("from_status"),
  toStatus: text("to_status").notNull(),
  actorId: uuid("actor_id").references(() => accounts.id),
  occurredAt: tstz("occurred_at").notNull().defaultNow(),
  receivedAt: tstz("received_at").notNull().defaultNow(),
  location: geography("location", "Point"),
  /** GH-205 DA3 (0033): the id the driver's phone gave the event, unique per actor. */
  clientEventId: uuid("client_event_id"),
  /** Orders events that share an instant (0011). */
  seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity(),
  /** GH-26 R3 (0028): one of the five failure reasons, or null for free text. Only the definers write it; the app login cannot read it. */
  reasonCode: text("reason_code"),
  reasonNote: text("reason_note"),
  /** GH-290 (0044): how a mission was given, `app` or `phone`; null on every other event. */
  via: text("via"),
  /** GH-230 RV-23 (0037): null = an event of 0033 (`arrived`) or a staff move; else `pickedUp` or `pickupFailed`. */
  clientEventType: text("client_event_type"),
  /** Null = no position or no estimate. */
  accuracyM: doublePrecision("accuracy_m"),
  clockUntrusted: boolean("clock_untrusted").notNull().default(false),
});

export const proofs = core.table("proofs", {
  id: uuid("id").primaryKey().defaultRandom(),
  parcelId: uuid("parcel_id")
    .notNull()
    .references(() => parcels.id),
  kind: text("kind").notNull(),
  codeVerified: boolean("code_verified").notNull().default(false),
  capturedAt: tstz("captured_at").notNull().defaultNow(),
  location: geography("location", "Point"),
  fileId: text("file_id"),
  validatedBy: uuid("validated_by").references(() => accounts.id),
  createdAt: createdAt(),
});

export const deliveryCodes = core.table("delivery_codes", {
  id: uuid("id").primaryKey().defaultRandom(),
  parcelId: uuid("parcel_id")
    .notNull()
    .unique()
    .references(() => parcels.id),
  codeHash: text("code_hash").notNull(),
  failedAttempts: integer("failed_attempts").notNull().default(0),
  expiresAt: tstz("expires_at").notNull(),
  // 0047 (R402): the offline fingerprint; the three are set together or none. The app has no right on them (the definers read them).
  offlineSalt: customType<{ data: Buffer }>({ dataType: () => "bytea" })("offline_salt"),
  offlineIterations: integer("offline_iterations"),
  offlineFingerprint: text("offline_fingerprint"),
  // 0047 (SUI-02): the code sealed by the API for the recipient link (not built); no grant to the app, nothing reads it yet.
  codeSealed: text("code_sealed"),
  createdAt: createdAt(),
});

export const recipientLinks = core.table("recipient_links", {
  id: uuid("id").primaryKey().defaultRandom(),
  orderId: uuid("order_id")
    .notNull()
    .references(() => orders.id),
  tokenHash: text("token_hash").notNull().unique(),
  locale: text("locale").notNull().default("fr"),
  expiresAt: tstz("expires_at").notNull(),
  createdAt: createdAt(),
});

/**
 * The app login cannot read a `*_hash` column, so `select().from(accounts)` and `.returning()` (which
 * list every column) fail as `fastgo_app`. Query code uses these column sets instead:
 * `tx.select(accountColumns).from(accounts)`, `.returning(deliveryCodeColumns)`.
 */
function withoutHashes<T extends Record<string, { name: string }>, K extends keyof T>(
  columns: T,
  ...hashes: K[]
): Omit<T, K> {
  const drop = new Set<PropertyKey>(hashes);
  return Object.fromEntries(Object.entries(columns).filter(([key]) => !drop.has(key))) as Omit<
    T,
    K
  >;
}
// BOR8 (0101): the reason of a suspension is read through core.customer_suspension only, like a hash.
export const accountColumns = withoutHashes(
  getTableColumns(accounts),
  "passwordHash",
  "suspensionReason",
);
// 0047: the offline fingerprint (salt, iterations, fingerprint) is read by the definers only, like the hash.
export const deliveryCodeColumns = withoutHashes(
  getTableColumns(deliveryCodes),
  "codeHash",
  "offlineSalt",
  "offlineIterations",
  "offlineFingerprint",
  "codeSealed",
);
export const recipientLinkColumns = withoutHashes(getTableColumns(recipientLinks), "tokenHash");

export const outbox = core.table("outbox", {
  id: uuid("id").primaryKey().defaultRandom(),
  topic: text("topic").notNull(),
  payload: jsonb("payload").notNull().default({}),
  createdAt: createdAt(),
  attempts: integer("attempts").notNull().default(0),
  processedAt: tstz("processed_at"),
  // SUI-07 (0155): the WhatsApp try of a notice; NULL = not tried. `waiting`: no SMS before `whatsapp_until`.
  whatsappState: text("whatsapp_state"),
  whatsappUntil: tstz("whatsapp_until"),
  whatsappCheckAt: tstz("whatsapp_check_at"),
});

export const tickets = core.table("tickets", {
  id: uuid("id").primaryKey().defaultRandom(),
  orderId: uuid("order_id").references(() => orders.id),
  // GH-27 (0032): NULL only for a contact request (category `contact`, opened by nobody signed in); CHECK tickets_party.
  openedBy: uuid("opened_by").references(() => accounts.id),
  category: text("category").notNull(),
  status: text("status").notNull().default("open"),
  closedAt: tstz("closed_at"),
  // GH-24 S3 (0031): the FIRST closing time, set once by a trigger and never cleared; the R804 window starts here.
  firstClosedAt: tstz("first_closed_at"),
  archivedAt: tstz("archived_at"),
  createdAt: createdAt(),
  // GH-24 (0031): `T-` and at least 4 digits, set by the database (default core.ticket_ref(nextval(...))); the app never writes it.
  ref: text("ref").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  // BO-12 (0088): staff only, written by their definers. `waiting_since`: since when the customer waits for an answer (R804).
  priority: text("priority").notNull().default("normal"),
  assigneeId: uuid("assignee_id").references(() => accounts.id),
  waitingSince: tstz("waiting_since"),
  // R801 (0128): when the damage or the loss was found, in Tunis, as stated at the opening. NULL for another category or an older claim.
  foundOn: date("found_on"),
  foundTime: time("found_time"),
  // Why staff took it after the delay. The app login has no SELECT on it: the staff read it through core.claim_staff_view.
  lateReason: text("late_reason"),
  // ZA4 (0194): the reopening and answer times the claim keeps, written by the database at its opening.
  claimReopenDays: integer("claim_reopen_days").notNull().default(30),
  claimAnswerHours: integer("claim_answer_hours").notNull().default(48),
});

export const ticketMessages = core.table("ticket_messages", {
  id: uuid("id").primaryKey().defaultRandom(),
  ticketId: uuid("ticket_id")
    .notNull()
    .references(() => tickets.id),
  // GH-27 (0032): NULL exactly for the text of a contact request (author_kind `contact`).
  authorId: uuid("author_id").references(() => accounts.id),
  body: text("body").notNull(),
  isInternal: boolean("is_internal").notNull().default(false),
  createdAt: createdAt(),
  // GH-24 (0031): who wrote it, `client` or `staff`; an answer never carries a staff id or name. GH-27 (0032): or `contact`. No default (GH-24 S2): the writer says which.
  authorKind: text("author_kind").notNull(),
});

/** GH-27 (0032): an uploaded file. Stored unscanned (`scanned_at` NULL) and served to nobody until the scan (#215). */
export const files = core.table("files", {
  id: uuid("id").primaryKey().defaultRandom(),
  storageKey: text("storage_key").notNull().unique(),
  mimeType: text("mime_type").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  sha256: text("sha256").notNull(),
  scannedAt: tstz("scanned_at"),
  createdAt: createdAt(),
  /** GH-413 (0110): the name of a claim attachment; null for the other files. */
  fileName: text("file_name"),
  /** GH-413: a contact form's file the scan refused; never with `scannedAt`. */
  refusedAt: tstz("refused_at"),
});

/** GH-413 (0110): an upload not sent yet; sending deletes the row, the worker erases it after 24 h. */
export const claimUploads = core.table("claim_uploads", {
  fileId: uuid("file_id")
    .primaryKey()
    .references(() => files.id),
  accountId: uuid("account_id")
    .notNull()
    .references(() => accounts.id),
  createdAt: tstz("created_at").notNull(),
});

/** GH-62 (0121): a driver application; only definers read or write it. */
export const driverApplications = core.table("driver_applications", {
  id: uuid("id").primaryKey().defaultRandom(),
  reference: text("reference").unique(),
  status: text("status").notNull().default("draft"),
  tokenHash: text("token_hash").notNull().unique(),
  startedAt: tstz("started_at").notNull(),
  storedUploads: integer("stored_uploads").notNull().default(0),
  /** #502 (0125): the turn given to the last upload received. */
  lastTurn: bigint("last_turn", { mode: "number" }).notNull().default(0),
  fullName: text("full_name"),
  phoneE164: text("phone_e164"),
  vehicleKind: text("vehicle_kind"),
  submittedAt: tstz("submitted_at"),
  decidedAt: tstz("decided_at"),
  decidedBy: uuid("decided_by").references(() => accounts.id),
  refusalReason: text("refusal_reason"),
  driverId: uuid("driver_id").references(() => accounts.id),
});

/** GH-62 (0121): the documents of a driver application, one per kind. */
export const driverApplicationFiles = core.table(
  "driver_application_files",
  {
    applicationId: uuid("application_id")
      .notNull()
      .references(() => driverApplications.id),
    kind: text("kind").notNull(),
    fileId: uuid("file_id")
      .notNull()
      .unique()
      .references(() => files.id),
    createdAt: tstz("created_at").notNull(),
    turn: bigint("turn", { mode: "number" }).notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.applicationId, t.kind] })],
);

/** GES-02 (0133): the uploads of the documents library; exactly one link, the one of the kind. Definers only. */
export const documents = core.table("documents", {
  id: uuid("id").primaryKey().defaultRandom(),
  kind: text("kind").notNull(),
  orderId: uuid("order_id").references(() => orders.id),
  companyId: uuid("company_id").references(() => companies.id),
  accountId: uuid("account_id").references(() => accounts.id),
  driverId: uuid("driver_id").references(() => accounts.id),
  vehicleId: uuid("vehicle_id").references(() => vehicles.id),
  expenseId: uuid("expense_id").references((): AnyPgColumn => fleetExpenses.id),
  // GES-06 (0153): references gestion.staff_files, which only the definers read (not declared here)
  staffFileId: uuid("staff_file_id"),
  // GES-10 (0191)
  purchaseId: uuid("purchase_id").references((): AnyPgColumn => supplierPurchases.id),
  fileId: uuid("file_id")
    .notNull()
    .unique()
    .references(() => files.id),
  expiresOn: date("expires_on"),
  createdBy: uuid("created_by")
    .notNull()
    .references(() => accounts.id),
  createdAt: tstz("created_at").notNull(),
  removedAt: tstz("removed_at"),
  removedBy: uuid("removed_by").references(() => accounts.id),
});

/** GH-27 (0032): the files of a ticket (one for a contact request). */
export const ticketFiles = core.table(
  "ticket_files",
  {
    ticketId: uuid("ticket_id")
      .notNull()
      .references(() => tickets.id),
    fileId: uuid("file_id")
      .notNull()
      .unique()
      .references(() => files.id),
    /** GH-413 (0110): both null for a contact form's file. */
    messageId: uuid("message_id"),
    position: smallint("position"),
  },
  (t) => [primaryKey({ columns: [t.ticketId, t.fileId] })],
);

/** GH-27 (0032): who sent a contact request. Written by core.create_contact_request only; read by staff with #44. */
export const ticketContacts = core.table("ticket_contacts", {
  ticketId: uuid("ticket_id")
    .primaryKey()
    .references(() => tickets.id),
  requestType: text("request_type").notNull(),
  name: text("name").notNull(),
  phoneE164: text("phone_e164").notNull(),
  email: text("email").notNull(),
  trackingCode: text("tracking_code"),
  // 0164 (R904): the language of the receipt.
  locale: text("locale", { enum: ["fr", "ar", "en"] })
    .notNull()
    .default("fr"),
});

// 0022 (GH-205 DA1): the driver's phones. The app never writes them (definers in the migration); hashes are not readable by the app.
export const driverDevices = core.table("driver_devices", {
  id: uuid("id").primaryKey().defaultRandom(),
  driverId: uuid("driver_id")
    .notNull()
    .references(() => accounts.id),
  /** 0106: unique among the phones in use only (`driver_devices_hash_active`). */
  deviceHash: text("device_hash").notNull(),
  pinHash: text("pin_hash").notNull(),
  /** AL20 (0197): the last PIN change on this phone. */
  pinChangedAt: timestamp("pin_changed_at", { withTimezone: true }),
  label: text("label"),
  enrolledAt: timestamp("enrolled_at", { withTimezone: true }).notNull().defaultNow(),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
  /** LIVE3 (0061): the last time the phone had /v1/live open (R305 `callOnly`). */
  liveSeenAt: timestamp("live_seen_at", { withTimezone: true }),
  removedAt: timestamp("removed_at", { withTimezone: true }),
  /** GH-293 (0046, R305): `android` or `ios`; NULL when not known. */
  platform: text("platform"),
});

// 0106 (BO-11, #189): the open phone registrations; the definers only.
export const driverPhoneRegistrations = core.table("driver_phone_registrations", {
  driverId: uuid("driver_id")
    .primaryKey()
    .references(() => accounts.id),
  openedBy: uuid("opened_by")
    .notNull()
    .references(() => accounts.id),
  openedAt: timestamp("opened_at", { withTimezone: true }).notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  failedAttempts: integer("failed_attempts").notNull().default(0),
});

// 0022 (GH-205): the driver's availability (LIV-02), written by DA2.
export const driverDuty = core.table("driver_duty", {
  driverId: uuid("driver_id")
    .primaryKey()
    .references(() => accounts.id),
  onDuty: boolean("on_duty").notNull().default(false),
  since: timestamp("since", { withTimezone: true }),
  /** GH-293 (0046): the latest recorded position time, each capped at its reception; never backwards. */
  positionAt: timestamp("position_at", { withTimezone: true }),
});

// 0046 (GH-293): the periods a driver was on duty, kept by a trigger on `driver_duty`. NULL `ends_at`: open.
export const driverDutyPeriods = core.table("driver_duty_periods", {
  id: uuid("id").primaryKey().defaultRandom(),
  driverId: uuid("driver_id")
    .notNull()
    .references(() => accounts.id),
  startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
  endsAt: timestamp("ends_at", { withTimezone: true }),
});

// 0046 (GH-293, LIV-02, R305): the positions of a driver on duty. Personal data (D9: 90 days): no login of the app reads them.
export const driverPositions = core.table("driver_positions", {
  id: uuid("id").primaryKey().defaultRandom(),
  driverId: uuid("driver_id")
    .notNull()
    .references(() => accounts.id),
  eventId: uuid("event_id").notNull(),
  occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull(),
  location: customType<{ data: string }>({ dataType: () => "geometry(Point, 4326)" })(
    "location",
  ).notNull(),
  accuracyM: doublePrecision("accuracy_m").notNull(),
});

// 0044 (GH-290, R302): the zones and the licence of a driver. Staff write them (Logistique, Admin), nobody else.
export const driverProfiles = core.table("driver_profiles", {
  driverId: uuid("driver_id")
    .primaryKey()
    .references(() => accounts.id),
  licenceUntil: date("licence_until"),
});
/** GES-03 (0142): the vehicles, with the papers R302 checks. Read and written by the definers only. */
export const vehicles = core.table("vehicles", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name"),
  kind: text("kind"),
  plate: text("plate"),
  driverId: uuid("driver_id").references(() => accounts.id),
  applicationId: uuid("application_id").references(() => driverApplications.id),
  insuranceUntil: date("insurance_until"),
  inspectionUntil: date("inspection_until"),
  retiredAt: tstz("retired_at"),
  createdAt: tstz("created_at").notNull(),
});
export const driverZones = core.table(
  "driver_zones",
  {
    driverId: uuid("driver_id")
      .notNull()
      .references(() => accounts.id),
    zoneId: uuid("zone_id")
      .notNull()
      .references(() => zones.id),
  },
  (t) => [primaryKey({ columns: [t.driverId, t.zoneId] })],
);

/** LIV-11 (0154): the weekly hours of a driver, 1 = Monday, Africa/Tunis; written by the definers only, as the next two. */
export const driverShifts = core.table(
  "driver_shifts",
  {
    driverId: uuid("driver_id")
      .notNull()
      .references(() => accounts.id),
    weekday: smallint("weekday").notNull(),
    startTime: time("start_time").notNull(),
    endTime: time("end_time").notNull(),
  },
  (t) => [primaryKey({ columns: [t.driverId, t.weekday] })],
);
/** LIV-11 (0154): where, on that weekday; among the driver's own zones. */
export const driverShiftZones = core.table(
  "driver_shift_zones",
  {
    driverId: uuid("driver_id").notNull(),
    weekday: smallint("weekday").notNull(),
    zoneId: uuid("zone_id").notNull(),
  },
  (t) => [primaryKey({ columns: [t.driverId, t.weekday, t.zoneId] })],
);
/** LIV-11 (0154): a day the driver said they cannot work. */
export const driverUnavailableDays = core.table(
  "driver_unavailable_days",
  {
    driverId: uuid("driver_id")
      .notNull()
      .references(() => accounts.id),
    day: date("day").notNull(),
    createdAt: tstz("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.driverId, t.day] })],
);

/** BOR5 R505 (0094): the decision on the fee of one failed pickup, append-only; written by the definers only. */
export const pickupFees = core.table("pickup_fees", {
  missionId: uuid("mission_id")
    .primaryKey()
    .references(() => missions.id),
  orderId: uuid("order_id")
    .notNull()
    .references(() => orders.id),
  decision: text("decision").notNull(),
  amountMillimes: bigint("amount_millimes", { mode: "number" }).notNull(),
  decidedBy: uuid("decided_by")
    .notNull()
    .references(() => accounts.id),
  decidedAt: tstz("decided_at").notNull(),
});

/** BO-15 A07 (0138): an ordered round of one Tunis day; written by the definers only. */
export const rounds = core.table("rounds", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  startAt: tstz("start_at").notNull(),
  driverId: uuid("driver_id").references(() => accounts.id),
  revision: integer("revision").notNull().default(1),
  createdBy: uuid("created_by")
    .notNull()
    .references(() => accounts.id),
  createdAt: tstz("created_at").notNull(),
  canceledAt: tstz("canceled_at"),
  recurringRoundId: uuid("recurring_round_id").references(() => recurringRounds.id),
  recurringDay: date("recurring_day"),
});

/** GES-09 (0146): a round that comes back on fixed weekdays; written by the definers only. */
export const recurringRounds = core.table("recurring_rounds", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  weekdays: smallint("weekdays").array().notNull(),
  startTime: time("start_time").notNull(),
  revision: integer("revision").notNull().default(1),
  createdBy: uuid("created_by")
    .notNull()
    .references(() => accounts.id),
  createdAt: tstz("created_at").notNull(),
  stoppedAt: tstz("stopped_at"),
});

/** GES-09 (0146): the merchants whose orders a recurring round collects. */
export const recurringRoundCompanies = core.table(
  "recurring_round_companies",
  {
    recurringRoundId: uuid("recurring_round_id")
      .notNull()
      .references(() => recurringRounds.id),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id),
  },
  (t) => [primaryKey({ columns: [t.recurringRoundId, t.companyId] })],
);

/** BO-15 A07 (0138): one stop of a round, an order and a leg, in order. */
export const roundStops = core.table("round_stops", {
  id: uuid("id").primaryKey().defaultRandom(),
  roundId: uuid("round_id")
    .notNull()
    .references(() => rounds.id),
  orderId: uuid("order_id")
    .notNull()
    .references(() => orders.id),
  leg: text("leg").notNull(),
  position: integer("position").notNull(),
  missionId: uuid("mission_id").references(() => missions.id),
  /** ZA6 (0189): the latest mission of the order and leg when the stop joined; set by a trigger. */
  joinedAfter: uuid("joined_after").references(() => missions.id),
});

/** ZA6 (0189): the pauses of automatic dispatch, at most one in force. Definers only. */
export const autoDispatchPauses = core.table("auto_dispatch_pauses", {
  id: uuid("id").primaryKey().defaultRandom(),
  pausedAt: timestamp("paused_at", { withTimezone: true }).notNull(),
  pausedBy: uuid("paused_by")
    .notNull()
    .references(() => accounts.id),
  resumedAt: timestamp("resumed_at", { withTimezone: true }),
  resumedBy: uuid("resumed_by").references(() => accounts.id),
});
/** ZA6 (0189): during a pause, since when the server would search each leg (the delay of `noDriverFound`). The worker's pass only. */
export const autoDispatchPauseWaits = core.table(
  "auto_dispatch_pause_waits",
  {
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id),
    leg: text("leg").notNull(),
    since: timestamp("since", { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.orderId, t.leg] })],
);

/** FE-13 (0135), APP-04 (0160): the browsers and app devices an account is notified on. Secrets: reached through definers only, never read with this view. */
export const pushSubscriptions = core.table("push_subscriptions", {
  id: uuid("id").primaryKey().defaultRandom(),
  accountId: uuid("account_id").notNull(),
  /** `browser` (with keys) or `app` (the endpoint is a Firebase installation id, no keys). */
  kind: text("kind").notNull().default("browser"),
  endpoint: text("endpoint").notNull().unique(),
  p256dh: text("p256dh"),
  auth: text("auth"),
  createdAt: createdAt(),
  refreshedAt: timestamp("refreshed_at", { withTimezone: true }).notNull(),
});

/** GES-07 (0149): the typed mileage readings. The four tables of the fleet are read and written by the definers only. */
export const vehicleMileage = core.table("vehicle_mileage", {
  id: uuid("id").primaryKey().defaultRandom(),
  vehicleId: uuid("vehicle_id")
    .notNull()
    .references(() => vehicles.id),
  readOn: date("read_on").notNull(),
  km: integer("km").notNull(),
  // 0201: both set on a replaced odometer, both NULL otherwise
  replacedKm: integer("replaced_km"),
  replacementReason: text("replacement_reason"),
  createdBy: uuid("created_by")
    .notNull()
    .references(() => accounts.id),
  createdAt: tstz("created_at").notNull(),
  removedAt: tstz("removed_at"),
  removedBy: uuid("removed_by").references(() => accounts.id),
});

export const vehicleMaintenance = core.table("vehicle_maintenance", {
  id: uuid("id").primaryKey().defaultRandom(),
  vehicleId: uuid("vehicle_id")
    .notNull()
    .references(() => vehicles.id),
  work: text("work").notNull(),
  dueOn: date("due_on"),
  dueKm: integer("due_km"),
  // 0201: the replacements in force when `due_km` was typed; no foreign key, readings are never deleted
  dueReplacements: uuid("due_replacements").array().notNull().default([]),
  doneOn: date("done_on"),
  doneKm: integer("done_km"),
  note: text("note"),
  createdBy: uuid("created_by")
    .notNull()
    .references(() => accounts.id),
  createdAt: tstz("created_at").notNull(),
  removedAt: tstz("removed_at"),
  removedBy: uuid("removed_by").references(() => accounts.id),
});

export const equipment = core.table("equipment", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  reference: text("reference"),
  driverId: uuid("driver_id").references(() => accounts.id),
  vehicleId: uuid("vehicle_id").references(() => vehicles.id),
  condition: text("condition").notNull(),
  note: text("note"),
  createdBy: uuid("created_by")
    .notNull()
    .references(() => accounts.id),
  createdAt: tstz("created_at").notNull(),
});

export const fleetExpenses = pgSchema("gestion").table("fleet_expenses", {
  id: uuid("id").primaryKey().defaultRandom(),
  category: text("category").notNull(),
  amountMillimes: millimes("amount_millimes").notNull(),
  spentOn: date("spent_on").notNull(),
  vehicleId: uuid("vehicle_id").references(() => vehicles.id),
  paymentMethod: text("payment_method").notNull(),
  fuelMl: integer("fuel_ml"),
  mileageKm: integer("mileage_km"),
  supplier: text("supplier"),
  note: text("note"),
  createdBy: uuid("created_by")
    .notNull()
    .references(() => accounts.id),
  createdAt: tstz("created_at").notNull(),
  removedAt: tstz("removed_at"),
  removedBy: uuid("removed_by").references(() => accounts.id),
});

/** GES-10 (0180): the supplier purchases, and the fleet expenses each covers. Written and read through definers only. */
export const supplierPurchases = pgSchema("gestion").table("supplier_purchases", {
  id: uuid("id").primaryKey().defaultRandom(),
  supplier: text("supplier").notNull(),
  reference: text("reference"),
  boughtOn: date("bought_on").notNull(),
  amountMillimes: millimes("amount_millimes").notNull(),
  note: text("note"),
  createdBy: uuid("created_by")
    .notNull()
    .references(() => accounts.id),
  createdAt: tstz("created_at").notNull(),
  removedAt: tstz("removed_at"),
  removedBy: uuid("removed_by").references(() => accounts.id),
});

export const supplierPurchaseExpenses = pgSchema("gestion").table("supplier_purchase_expenses", {
  expenseId: uuid("expense_id")
    .primaryKey()
    .references(() => fleetExpenses.id),
  purchaseId: uuid("purchase_id")
    .notNull()
    .references(() => supplierPurchases.id),
});

/** ESP-07 (0145): the one rating of a delivery. Written and read through definers only, never with this view. */
export const deliveryRatings = core.table("delivery_ratings", {
  id: uuid("id").primaryKey().defaultRandom(),
  orderId: uuid("order_id")
    .notNull()
    .unique()
    .references(() => orders.id),
  driverId: uuid("driver_id")
    .notNull()
    .references(() => accounts.id),
  ratedBy: text("rated_by", { enum: ["customer", "recipient"] }).notNull(),
  authorId: uuid("author_id").references(() => accounts.id),
  stars: smallint("stars").notNull(),
  tags: text("tags").array().notNull().default([]),
  comment: text("comment").notNull().default(""),
  ratedAt: timestamp("rated_at", { withTimezone: true }).notNull(),
});

/** ZB7 (0186): the internal notes of the staff on an order. No right for the app login: definers only, never read with this view. */
export const orderNotes = core.table("order_notes", {
  id: uuid("id").primaryKey().defaultRandom(),
  seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity(),
  orderId: uuid("order_id")
    .notNull()
    .references(() => orders.id),
  authorId: uuid("author_id")
    .notNull()
    .references(() => accounts.id),
  body: text("body").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
});

/** ESP-07 (0157): the messages of a delivery's chat. No right for the app login: definers only, never read with this view. */
export const deliveryMessages = core.table("delivery_messages", {
  id: uuid("id").primaryKey().defaultRandom(),
  seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity(),
  orderId: uuid("order_id")
    .notNull()
    .references(() => orders.id),
  missionId: uuid("mission_id")
    .notNull()
    .references(() => missions.id),
  sender: text("sender", { enum: ["customer", "driver"] }).notNull(),
  authorId: uuid("author_id")
    .notNull()
    .references(() => accounts.id),
  body: text("body").notNull(),
  sentAt: timestamp("sent_at", { withTimezone: true }).notNull(),
  readAt: timestamp("read_at", { withTimezone: true }),
});

/** XA3 (0152): the API keys of a company. No right for the app login: definers only, never read with this view. */
export const apiKeys = core.table("api_keys", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: uuid("company_id")
    .notNull()
    .references(() => companies.id),
  createdBy: uuid("created_by")
    .notNull()
    .references(() => accounts.id),
  name: text("name").notNull(),
  mode: text("mode", { enum: ["live", "test"] }).notNull(),
  keyHash: text("key_hash").notNull().unique(),
  last4: text("last4").notNull(),
  createdAt: createdAt(),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
});

/** XA3 (0152): what a test key made. No order: nothing of delivery or money reads it. */
export const partnerTestOrders = core.table("partner_test_orders", {
  id: uuid("id").primaryKey(),
  companyId: uuid("company_id")
    .notNull()
    .references(() => companies.id),
  scope: text("scope").notNull().unique(),
  answer: jsonb("answer").notNull(),
  createdAt: createdAt(),
});

/** XA4 (0156): the webhooks of a company. No right for the app login: definers only, never read with this view. */
export const webhooks = core.table("webhooks", {
  id: uuid("id").primaryKey(),
  companyId: uuid("company_id")
    .notNull()
    .references(() => companies.id),
  mode: text("mode", { enum: ["live", "test"] }).notNull(),
  url: text("url").notNull(),
  secretSealed: customType<{ data: Buffer }>({ dataType: () => "bytea" })(
    "secret_sealed",
  ).notNull(),
  createdBy: uuid("created_by")
    .notNull()
    .references(() => accounts.id),
  createdAt: createdAt(),
  lastAt: timestamp("last_at", { withTimezone: true }),
  lastOk: boolean("last_ok"),
  lastStatus: integer("last_status"),
});

/** XA4 (0156): one row per event and webhook (`id` is the `webhook-id`), written by triggers, sent by the worker. */
export const webhookDeliveries = core.table("webhook_deliveries", {
  id: uuid("id").primaryKey().defaultRandom(),
  webhookId: uuid("webhook_id").notNull(), // no foreign key: 0156 says why
  seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity(),
  orderId: uuid("order_id").notNull(),
  trackingNumber: text("tracking_number").notNull(),
  /** QA5 (0167): the event, the shop's reference; the statuses are those of `order.status_changed` only. */
  type: text("type", { enum: ["order.status_changed", "order.weight_price_changed"] })
    .notNull()
    .default("order.status_changed"),
  reference: text("reference"),
  status: text("status"),
  previousStatus: text("previous_status"),
  occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull(),
  doneAt: timestamp("done_at", { withTimezone: true }),
  createdAt: createdAt(),
  state: text("state", { enum: ["pending", "sent", "failed"] })
    .notNull()
    .default("pending"),
});

/** CLX4 (0159): one row per e-mail that left or may have, to stay under the provider's daily limit. No address; the worker only. */
export const emailSends = core.table("email_sends", {
  id: uuid("id").primaryKey().defaultRandom(),
  kind: text("kind", { enum: ["code", "invitation", "notice", "receipt"] }).notNull(),
  sentAt: timestamp("sent_at", { withTimezone: true }).notNull(),
});

/** #733 (0205): one row per SMS that left or may have, to stay under the platform's daily ceiling. No phone; the worker only. */
export const smsSends = core.table("sms_sends", {
  id: uuid("id").primaryKey().defaultRandom(),
  kind: text("kind", {
    enum: ["code", "newPhoneCode", "callerCode", "notice", "campaign"],
  }).notNull(),
  sentAt: timestamp("sent_at", { withTimezone: true }).notNull(),
});

/** CMD-11 (0181): a finished order repeated on chosen weekdays; no personal data, the content is read from the source order. */
export const recurringOrders = core.table("recurring_orders", {
  id: uuid("id").primaryKey().defaultRandom(),
  ownerAccountId: uuid("owner_account_id").references(() => accounts.id),
  ownerCompanyId: uuid("owner_company_id").references(() => companies.id),
  sourceOrderId: uuid("source_order_id")
    .notNull()
    .references(() => orders.id),
  weekdays: smallint("weekdays").array().notNull(),
  pickupStart: time("pickup_start").notNull(),
  pickupEnd: time("pickup_end").notNull(),
  paymentMode: text("payment_mode", { enum: ["cashPickup", "cashDelivery", "account"] }).notNull(),
  freightPayerAccepted: boolean("freight_payer_accepted").notNull(),
  agreedTotalMillimes: bigint("agreed_total_millimes", { mode: "number" }).notNull(),
  agreedRetryFeeMillimes: bigint("agreed_retry_fee_millimes", { mode: "number" }),
  agreedReturnFeeMillimes: bigint("agreed_return_fee_millimes", { mode: "number" }),
  agreedTravelFeeMillimes: bigint("agreed_travel_fee_millimes", { mode: "number" }),
  agreedBy: uuid("agreed_by")
    .notNull()
    .references(() => accounts.id),
  agreedAt: timestamp("agreed_at", { withTimezone: true }).notNull(),
  nextDay: date("next_day").notNull(),
  nextStartAt: timestamp("next_start_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  stoppedAt: timestamp("stopped_at", { withTimezone: true }),
});

/** CMD-11 (0181): what became of one day of a recurring order, one row at most. */
export const recurringOrderDays = core.table(
  "recurring_order_days",
  {
    recurringOrderId: uuid("recurring_order_id")
      .notNull()
      .references(() => recurringOrders.id),
    day: date("day").notNull(),
    startAt: timestamp("start_at", { withTimezone: true }).notNull(),
    endAt: timestamp("end_at", { withTimezone: true }).notNull(),
    state: text("state", { enum: ["ordered", "waiting", "skipped", "missed"] }).notNull(),
    reason: text("reason"),
    orderId: uuid("order_id").references(() => orders.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.recurringOrderId, t.day] })],
);
