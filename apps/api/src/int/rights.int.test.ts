import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Db, type Tx } from "../db/index.ts";
import type { Actor } from "../http/session.ts";
import { expectDbError, startTestDb, type TestDb } from "./harness.ts";

let db: TestDb;
const opened: Db[] = [];
const open = (url: string) => {
  const d = new Db(url, 2);
  opened.push(d);
  return d;
};
const USER = "00000000-0000-4000-8000-0000000000aa";
const staff = (role: Actor["role"]): Actor => ({ userId: USER, accountId: USER, role });

beforeAll(async () => {
  db = await startTestDb();
});
afterAll(async () => {
  await Promise.all(opened.map((d) => d.close()));
  await db?.stop();
});

// Every table of core and gestion must be listed here: a new table without a decision fails.
// app = table-level rights of fastgo_app; appCols = rights granted column by column (INSERT, UPDATE);
// ro = what fastgo_readonly may read; rls = false only for reference tables and idempotency_keys (RLS is enabled but not forced on it since 0016, for the eraser's policies).
type Cols = Partial<Record<"SELECT" | "INSERT" | "UPDATE", string[]>>;
type Expect = { app: string[]; appCols?: Cols; ro: "no-hash" | "all" | "none"; rls: boolean };
const REFERENCE: Expect = { app: ["SELECT"], ro: "all", rls: false };
const OWNED: Expect = { app: ["INSERT", "SELECT", "UPDATE"], ro: "no-hash", rls: true };
const EXPECTED: Record<string, Expect> = {
  // CLX4 (0159): the count of the e-mails sent, the worker only: no address, no staff role reads it.
  "core.email_sends": { app: [], ro: "none", rls: true },
  "core.sms_sends": { app: [], ro: "none", rls: true },
  // ZA8 (0195, #603): the pause of the campaign SMS, the worker only.
  "core.campaign_sms_pause": { app: [], ro: "none", rls: true },
  // BO-18 (0195): the dated agreements, read under the RLS of the accounts; written by the trigger's definer only.
  "core.offer_consents": { app: ["SELECT"], ro: "none", rls: true },
  // LIV-07 (0111) RV-04: the requests for an agent's validation: written and read by definers only, nothing for the app or the read-only login.
  "core.agent_validations": { app: [], ro: "none", rls: true },
  // RA9 (0126): the reweighed prices, read under RLS (the customer and staff, never a driver); the definers of fastgo_order_writer write them.
  "core.order_weight_prices": { app: ["SELECT"], ro: "none", rls: true },
  // BO-15 (0132) RV-21: why automatic dispatch chose; written and read by the definers of fastgo_order_writer only.
  "core.auto_dispatch_choices": { app: [], ro: "none", rls: true },
  // BO-15 A07 (0138) RV-21: the ordered rounds; written and read by the definers of fastgo_order_writer only.
  "core.rounds": { app: [], ro: "none", rls: true },
  "core.round_stops": { app: [], ro: "none", rls: true },
  // LIV-11 (0154) RV-21: the weekly hours of a driver and the days they cannot work, as the rounds.
  "core.driver_shifts": { app: [], ro: "none", rls: true },
  "core.driver_shift_zones": { app: [], ro: "none", rls: true },
  "core.driver_unavailable_days": { app: [], ro: "none", rls: true },
  // GES-09 (0146) RV-21: the recurring rounds, as the rounds.
  "core.recurring_rounds": { app: [], ro: "none", rls: true },
  "core.recurring_round_companies": { app: [], ro: "none", rls: true },
  // CMD-11 (0181): the recurring orders, written by the app under RLS, column by column; the worker reaches them through two definers only.
  "core.recurring_orders": {
    app: ["SELECT"],
    appCols: {
      INSERT: [
        "agreed_at",
        "agreed_by",
        "agreed_retry_fee_millimes",
        "agreed_return_fee_millimes",
        "agreed_total_millimes",
        "agreed_travel_fee_millimes",
        "created_at",
        "freight_payer_accepted",
        "next_day",
        "next_start_at",
        "owner_account_id",
        "owner_company_id",
        "payment_mode",
        "pickup_end",
        "pickup_start",
        "source_order_id",
        "weekdays",
      ],
      UPDATE: [
        "agreed_at",
        "agreed_by",
        "agreed_retry_fee_millimes",
        "agreed_return_fee_millimes",
        "agreed_total_millimes",
        "agreed_travel_fee_millimes",
        "next_day",
        "next_start_at",
        "stopped_at",
      ],
    },
    ro: "no-hash",
    rls: true,
  },
  "core.recurring_order_days": {
    app: ["SELECT"],
    appCols: {
      INSERT: [
        "created_at",
        "day",
        "decided_at",
        "end_at",
        "order_id",
        "reason",
        "recurring_order_id",
        "start_at",
        "state",
      ],
      UPDATE: ["decided_at", "order_id", "reason", "state"],
    },
    ro: "no-hash",
    rls: true,
  },
  "core.parcel_weight_prices": { app: [], ro: "none", rls: true },
  // FE-13 (0135): the browsers and their secret keys: definers of fastgo_order_writer only, no staff role reads them.
  "core.push_subscriptions": { app: [], ro: "none", rls: true },
  // ESP-07 (0145): the ratings of the deliveries, written and read by the definers of fastgo_order_writer only.
  "core.delivery_ratings": { app: [], ro: "none", rls: true },
  // ESP-07 (0157): the chat of a delivery, written and read by the definers of fastgo_order_writer only; no staff role reads it.
  "core.delivery_messages": { app: [], ro: "none", rls: true },
  // SUI-08 (0206): who asked for a masked call, never a number; written and read by the definers of fastgo_order_writer only.
  "core.masked_calls": { app: [], ro: "none", rls: true },
  // ZB7 (0186): the staff's internal notes on an order, added and read by the definers of fastgo_order_writer only.
  "core.order_notes": { app: [], ro: "none", rls: true },
  // ZA6 (0189): the pauses of automatic dispatch, written and read by the definers of fastgo_order_writer only.
  "core.auto_dispatch_pauses": { app: [], ro: "none", rls: true },
  "core.auto_dispatch_pause_waits": { app: [], ro: "none", rls: true },
  "core.zones": REFERENCE,
  "core.services": REFERENCE,
  // ADM2 (0083): the price grids and their rows. A contract grid is a commercial secret: read under RLS (the commercial staff), written by
  // the definers of fastgo_invoice_writer; pricing reads them through core.price_grid_at only.
  "core.prices": { app: ["SELECT"], ro: "none", rls: true },
  "core.price_lists": { app: ["SELECT"], ro: "none", rls: true },
  // GES-10 (0179): the merchant quotes, read under RLS (management, operations, accountant, admin), written by the definers of
  // fastgo_invoice_writer. Nothing for the read-only login (commercial prices, a phone).
  "core.merchant_quotes": { app: ["SELECT"], ro: "none", rls: true },
  // CMD-10 (0131): the promo codes, read under RLS (management, operations, accountant, admin), written by the definers of fastgo_invoice_writer.
  "core.promo_codes": { app: ["SELECT"], ro: "none", rls: true },
  // BO-18 (0172): the campaigns, read under RLS (management, operations, admin), written by the definers of fastgo_invoice_writer. Their
  // messages (who was written to) are for definers only.
  "core.campaigns": { app: ["SELECT"], ro: "none", rls: true },
  "core.campaign_messages": { app: [], ro: "none", rls: true },
  "core.pricing_settings": REFERENCE,
  // GH-10: a public quote has no owner; the app inserts and reads it, never updates or deletes (no hash column).
  "core.quotes": { app: ["INSERT", "SELECT"], ro: "no-hash", rls: true },
  // Column grants only (no table-level right): hash hidden from the app, 7 columns updatable.
  "core.accounts": {
    app: [],
    appCols: {
      // 0103 (#213): no `email`; only definers write it, after a proof or at sign-up.
      UPDATE: ["full_name", "locale", "notify_email", "notify_offers", "notify_sms", "updated_at"],
    },
    ro: "no-hash",
    rls: true,
  },
  // BOR8 (0101): column by column: the suspension is written by its definer only, and its reason is never read by the app.
  "core.companies": {
    app: ["INSERT"],
    appCols: {
      SELECT: [
        "billing_address_id",
        "created_at",
        "id",
        "legal_name",
        "status",
        "suspended_at",
        "tax_number",
        "updated_at",
      ],
      UPDATE: [
        "billing_address_id",
        "created_at",
        "id",
        "legal_name",
        "status",
        "tax_number",
        "updated_at",
      ],
    },
    ro: "no-hash",
    rls: true,
  },
  "core.company_members": OWNED,
  // GH-122 RV-21 (0014): the address book changes only the columns a person edits; the owner and the zone never move. CMD-02: the pin too.
  // GH-23 (0016): INSERT is column by column too, so the app can never write erased_at (a row that looks erased); only close_account does.
  "core.addresses": {
    app: ["SELECT"],
    appCols: {
      INSERT: [
        "archived_at",
        "created_at",
        "is_pickup_point",
        "label",
        "landmark",
        "line",
        "location",
        "owner_account_id",
        "owner_company_id",
        "zone_id",
      ],
      UPDATE: ["archived_at", "is_default", "label", "landmark", "line", "location", "zone_id"],
    },
    ro: "no-hash",
    rls: true,
  },
  "core.recipients": {
    app: ["SELECT"],
    appCols: {
      INSERT: [
        "address_id",
        "archived_at",
        "created_at",
        "locale",
        "name",
        "owner_account_id",
        "owner_company_id",
        "phone_e164",
      ],
      UPDATE: ["archived_at", "locale", "name", "phone_e164"],
    },
    ro: "no-hash",
    rls: true,
  },
  // RV-21: no table-level UPDATE on orders and no INSERT or UPDATE on parcels, only these columns.
  "core.orders": {
    app: ["SELECT"],
    // Insert: what the API sets (no status, created_at, updated_at, ended_at, id). Update: no updated_at (trigger).
    appCols: {
      INSERT: [
        "address_unconfirmed",
        "arrival_zone_id",
        "content",
        "created_by",
        "declared_value_millimes",
        "delivery_instructions",
        "delivery_slot_end",
        "delivery_slot_start",
        "departure_zone_id",
        "fragile",
        "freight_payer",
        "freight_payer_accepted",
        "idempotency_body_hash",
        "idempotency_scope",
        "lines",
        "null_lines",
        "owner_account_id",
        "owner_company_id",
        "packaging",
        "payment_mode",
        "pickup_address_id",
        "pickup_slot_end",
        "pickup_slot_start",
        "price_list_id", // ADM2 (0083): the grid of the order, set once
        "price_list_valid_from",
        "promo_code_id", // CMD-10 (0131): the code of the order, set once
        "quote_id",
        "recipient_id",
        "recipient_locale",
        "sender_name",
        "sender_phone",
        "service",
        "shop_reference", // QA5 (0167): the shop's own order number, set once
        "surcharges", // ADM4 (0092): the surcharges by name
        "terms_accepted_at",
        "total_millimes",
        "tracking_number",
      ],
      UPDATE: ["pickup_address_id", "recipient_id"], // GH-22 RV-21: no `status`, the definers move it
    },
    ro: "no-hash",
    rls: true,
  },
  "core.parcels": {
    app: ["SELECT"],
    appCols: {
      INSERT: [
        "barcode",
        "cod_millimes",
        "declared_value_millimes",
        "order_id",
        "position",
        "proof_level",
        "size",
        "weight_declared_g",
      ],
      UPDATE: [
        "barcode",
        "declared_value_millimes",
        "proof_level",
        "size",
        "weight_declared_g",
        "weight_measured_g",
      ], // GH-22 RV-01: no `status`, the definers move it; GH-187 (0023): no `cod_millimes`, frozen at order time; `proof_level` stays, the CHECK parcels_cod_proof_level keeps COD at the strongest
    },
    ro: "no-hash",
    rls: true,
  },
  "core.missions": { app: ["SELECT"], ro: "no-hash", rls: true }, // GH-22 RV-01: no UPDATE; GH-26 S4: no INSERT either, the definers (assign_mission, unassign_mission) write a mission
  // GH-96: no table-level SELECT, so the driver's position and the actor stay hidden from the app.
  // GH-26 S4 (0028): no INSERT for the app any more; every event is written by a definer.
  "core.status_events": {
    app: [],
    appCols: {
      SELECT: [
        "event_id",
        "from_status",
        "id",
        "occurred_at",
        "order_id",
        "received_at",
        "seq",
        "subject_id",
        "subject_type",
        "to_status",
      ],
    },
    ro: "none",
    rls: true,
  },
  "core.proofs": { app: ["INSERT", "SELECT"], ro: "none", rls: true },
  // Hash columns are hidden from the app: column grants only, so no table-level SELECT. No INSERT either (0047, RV-21): the codes are made
  // by `make_delivery_codes`, no route inserts one as the app.
  "core.delivery_codes": { app: [], ro: "none", rls: true },
  "core.recipient_links": { app: ["INSERT"], ro: "none", rls: true },
  "core.outbox": { app: ["INSERT"], ro: "none", rls: true },
  // GH-24 B1 (RV-21, 0031): the app reads claims and their messages and writes neither; create, reply and reopen are definers owned by
  // fastgo_claim_writer.
  // R801 (0128): no table-level SELECT, so `late_reason` (why staff took a late claim) stays hidden from the app.
  "core.tickets": {
    app: [],
    appCols: {
      SELECT: [
        "claim_answer_hours",
        "claim_reopen_days",
        "archived_at",
        "assignee_id",
        "category",
        "closed_at",
        "created_at",
        "first_closed_at",
        "found_on",
        "found_time",
        "id",
        "opened_by",
        "order_id",
        "priority",
        "ref",
        "status",
        "updated_at",
        "waiting_since",
      ],
    },
    ro: "none",
    rls: true,
  },
  "core.ticket_messages": { app: ["SELECT"], ro: "none", rls: true },
  // GH-27 (RV-21, 0032): the contact form's tables. The app neither writes nor reads them (core.create_contact_request writes them; the
  // staff list comes with #44, and no file is read before the virus scan, #215). Nothing for the readonly login (names, phones, e-mails).
  "core.files": { app: [], ro: "none", rls: true },
  "core.ticket_files": { app: [], ro: "none", rls: true },
  "core.ticket_contacts": { app: [], ro: "none", rls: true },
  // GH-413 (RV-21, 0110): the uploads not sent yet, reached through definers only.
  "core.claim_uploads": { app: [], ro: "none", rls: true },
  // GH-62 (0121): the driver applications, names and phones: definers only.
  "core.driver_applications": { app: [], ro: "none", rls: true },
  "core.driver_application_files": { app: [], ro: "none", rls: true },
  // GES-02 (0133): the uploads of the documents library, definers only.
  "core.documents": { app: [], ro: "none", rls: true },
  // BO-12 (0088): the reply templates, read and written by the definers of fastgo_order_writer only.
  "gestion.ticket_templates": { app: [], ro: "none", rls: true },
  "core.idempotency_keys": {
    app: ["DELETE", "INSERT", "SELECT", "UPDATE"],
    ro: "none",
    rls: false,
  },
  // GH-182 RV-21: the app reads its own return fees, never `settled_by`, and writes none (the return flow will, through a definer).
  "core.return_charges": {
    app: [],
    appCols: {
      SELECT: [
        "account_id",
        "amount_millimes",
        "created_at",
        "id",
        "order_id",
        "parcel_id",
        "settled_at",
      ],
    },
    ro: "none",
    rls: true,
  },
  // GH-25 T60: the encrypted second-factor secrets. No right for the app, the worker or the read-only login: two definers answer.
  "core.staff_totp": { app: [], ro: "none", rls: true },
  // ADM5 (0089) RV-21: the invitations hold a token hash and an encrypted secret: no right for any login, the definers answer.
  "core.staff_invitations": { app: [], ro: "none", rls: true },
  "core.team_invitations": { app: [], ro: "none", rls: true }, // SEC2 (0214)
  // ADM5 DR34: the role changes, read under RLS (management and admin), written by the definers of fastgo_staff_auth.
  "gestion.role_changes": { app: ["SELECT"], ro: "none", rls: true },
  // GH-26 R1 (0028): the declarations of a loss. No right for the app, the worker or the read-only login: the definers of 26a write and read.
  "core.loss_declarations": { app: [], ro: "none", rls: true },
  "gestion.audit_events": { app: ["INSERT", "SELECT"], ro: "none", rls: true },
  // ADM1 (0080, R805): the chain over the audit log: the app reads it (management and admin, RLS), the worker links it.
  "gestion.audit_seals": { app: ["SELECT"], ro: "none", rls: true },
  // GH-234 (0035) RV-21: the cash tables. The app reads them under RLS and writes none: the definers of fastgo_cash_writer do. Nothing for the
  // read-only login (money tied to a driver).
  "gestion.cash_sessions": { app: ["SELECT"], ro: "none", rls: true },
  "gestion.cash_entries": { app: ["SELECT"], ro: "none", rls: true },
  "gestion.cash_receipts": { app: ["SELECT"], ro: "none", rls: true },
  "gestion.staff_alerts": { app: ["SELECT"], ro: "none", rls: true },
  // INV1 (0063) RV-21: the invoices. The app reads them under RLS and writes none: `issue_invoice` of fastgo_invoice_writer does. The counter is the
  // writer's alone. Nothing for the read-only login (a buyer's name and address).
  "gestion.invoices": { app: ["SELECT"], ro: "none", rls: true },
  // INV2 (0065): the credit notes, the same: read under RLS, written by the definers of fastgo_invoice_writer.
  "gestion.credit_notes": { app: ["SELECT"], ro: "none", rls: true },
  // MER1 (0068): the merchant contracts, the same: read under RLS (a merchant its company's), written by the definers of fastgo_invoice_writer.
  "core.contracts": { app: ["SELECT"], ro: "none", rls: true },
  "gestion.invoice_lines": { app: ["SELECT"], ro: "none", rls: true },
  // MER2 (0072): the monthly drafts, the same: read under RLS (the finance staff), written by the definers of fastgo_invoice_writer.
  "gestion.invoice_drafts": { app: ["SELECT"], ro: "none", rls: true },
  "gestion.invoice_draft_lines": { app: ["SELECT"], ro: "none", rls: true },
  // MER4 (0075): the COD payouts, the same: read under RLS (a merchant its company's, the four DR30 roles all), written by the definers of
  // fastgo_invoice_writer.
  "gestion.cod_payouts": { app: ["SELECT"], ro: "none", rls: true },
  "gestion.cod_payout_lines": { app: ["SELECT"], ro: "none", rls: true },
  "gestion.cod_payout_deductions": { app: ["SELECT"], ro: "none", rls: true },
  "gestion.invoice_counters": { app: [], ro: "none", rls: true },
  // ADM3 (0086) DR34: the requested and approved changes of the settings. Read under RLS (management and admin), written by the definers of
  // fastgo_invoice_writer. Nothing for the read-only login.
  "gestion.setting_changes": { app: ["SELECT"], ro: "none", rls: true },
  // INV3 (0067) RV-21, DR26: the payments. The app reads them under RLS (the accountant only) and writes none: the definers of fastgo_invoice_writer do.
  "gestion.payments": { app: ["SELECT"], ro: "none", rls: true },
  // FIN-11 (0176) RV-21, DR26: the bank statements, their lines and matches. Read by the accountant under RLS, written by the definers only.
  "gestion.bank_statements": { app: ["SELECT"], ro: "none", rls: true },
  "gestion.bank_lines": { app: ["SELECT"], ro: "none", rls: true },
  "gestion.bank_line_payments": { app: ["SELECT"], ro: "none", rls: true },
  // INV4 (0069) RV-21, DR26: the refunds. The app reads them under RLS (the accountant only) and writes none: gestion.create_refund does.
  "gestion.refunds": { app: ["SELECT"], ro: "none", rls: true },
  // R202 (0098): the scope of the call that entered a payment or a refund. No right for the app or the read-only login: the definers write.
  "gestion.entry_keys": { app: [], ro: "none", rls: true },
  // INV5 (0071) RV-21, DR26: the proofs of the payments. The app reads them under RLS (the accountant only) and writes none:
  // attach_payment_proof (definer of fastgo_invoice_writer) does. Nothing for the read-only login.
  "gestion.payment_proofs": { app: ["SELECT"], ro: "none", rls: true },
  // RB1 (0105, R706): the weeks management marked as checked. No right for the app or the read-only login: two definers read and write.
  "gestion.weekly_checks": { app: [], ro: "none", rls: true },
  // XA10 (0143) GES-05: the month closings and their balances. No right for the app or the read-only login: definers read and write.
  "gestion.accounting_closings": { app: [], ro: "none", rls: true },
  "gestion.accounting_closing_balances": { app: [], ro: "none", rls: true },
  // MER5 (0073): the reports of the order imports. Read under RLS (the company's own); written whole by `record_order_import` of fastgo_order_writer.
  // Nothing for the read-only login (names of recipients).
  "core.order_imports": { app: ["SELECT"], ro: "none", rls: true },
  "core.order_import_lines": { app: ["SELECT"], ro: "none", rls: true },
  // XA3 (0152, PRO-07): the API keys (hashes): definers of fastgo_account_writer only, no right for any login. The test orders: the
  // company's own under RLS, written by `record_test_order`.
  "core.api_keys": { app: [], ro: "none", rls: true },
  "core.partner_test_orders": { app: ["SELECT"], ro: "none", rls: true },
  // XA4 (0156, PRO-07): the webhooks (sealed secrets) and their deliveries: no right for the app or the read-only login; definers, triggers
  // and the worker only.
  // XC8 (0208, PRO-08): the Shopify app. The app reaches the rows of the shop of the request only; `core.shopify_actor` reads the key.
  "core.shopify_shops": {
    app: ["DELETE", "INSERT", "SELECT"],
    appCols: {
      UPDATE: [
        "company_id",
        "connected_at",
        "key_id",
        "looked_at",
        "mode",
        "next_look_at",
        "settings",
      ],
    },
    ro: "none",
    rls: true,
  },
  "core.shopify_orders": {
    app: ["INSERT", "SELECT"],
    appCols: {
      UPDATE: [
        "asked",
        "attempts",
        "canceled_in_shop",
        "changed_at",
        "city",
        "data_requested_at",
        "mode",
        "name",
        "next_attempt_at",
        "order_id",
        "push_attempts",
        "push_error",
        "push_next_at",
        "pushed_status",
        "reason",
        "request",
        "sent_at",
        "state",
        "tracking_number",
      ],
    },
    ro: "none",
    rls: true,
  },
  "core.webhooks": { app: [], ro: "none", rls: true },
  "core.webhook_deliveries": { app: [], ro: "none", rls: true },
  // INV8 (0066): where each invoice is with TTN. Read under RLS through its invoice; written by the TTN definers of fastgo_invoice_writer.
  "gestion.ttn_submissions": { app: ["SELECT"], ro: "none", rls: true },
  // ZA5 (0187): the refusals kept when a credit note is sent again: no right for the app; written by resend_credit_note.
  "gestion.ttn_resends": { app: [], ro: "none", rls: true },
  // XA1 (0130, FIN-07): the invoice reminders. The app reads five columns under RLS (the finance staff); the definers of fastgo_invoice_writer
  // write. Nothing for the read-only login.
  "gestion.invoice_reminder_messages": {
    app: [],
    appCols: { SELECT: ["channel", "invoice_id", "sent_at", "status", "step"] },
    ro: "none",
    rls: true,
  },
  // LIV-08 (0054): the driver's cash entry of a mission. Read under RLS through the session; the one writer is enter_mission_cash.
  "gestion.mission_cash_entries": { app: ["SELECT"], ro: "none", rls: true },
  // GH-205 (0022) RV-21: the phones and the availability. The app reads (the phones by column, never a hash) and writes neither: the
  // definers of fastgo_driver_writer do. The read-only login gets nothing (a phone is tied to a person).
  "core.driver_devices": { app: [], ro: "none", rls: true },
  // 0106 (BO-11, #189): the open phone registrations; the definers of fastgo_driver_writer only.
  "core.driver_phone_registrations": { app: [], ro: "none", rls: true },
  "core.driver_duty": { app: ["SELECT"], ro: "none", rls: true },
  // GH-293 (0046): the duty periods and the positions of the drivers. Personal data (D9): no right for the app, the read-only login or the public reader;
  // the definers of fastgo_driver_writer write them, the worker deletes the old points.
  "core.driver_duty_periods": { app: [], ro: "none", rls: true },
  "core.driver_positions": { app: [], ro: "none", rls: true },
  // GH-290 (0044, R302): the zones and the licence of a driver. Staff write them under the RLS policies (Log and Adm), Dir and Ops read.
  "core.driver_profiles": { app: ["INSERT", "SELECT", "UPDATE"], ro: "none", rls: true },
  "core.driver_zones": { app: ["DELETE", "INSERT", "SELECT"], ro: "none", rls: true },
  // GES-03 (0142): the vehicles. No right for the app or the read-only login: the definers read and write.
  "core.vehicles": { app: [], ro: "none", rls: true },
  // GES-07 (0149): mileage, maintenance, equipment and expenses of the fleet. The definers of fastgo_driver_writer read and write.
  "core.vehicle_mileage": { app: [], ro: "none", rls: true },
  "core.vehicle_maintenance": { app: [], ro: "none", rls: true },
  "core.equipment": { app: [], ro: "none", rls: true },
  "gestion.fleet_expenses": { app: [], ro: "none", rls: true },
  // GES-10 (0180): the supplier purchases, through the definers only
  "gestion.supplier_purchases": { app: [], ro: "none", rls: true },
  "gestion.supplier_purchase_expenses": { app: [], ro: "none", rls: true },
  // GES-06 (0153): HR files, leave and clocking, through the definers only
  "gestion.staff_files": { app: [], ro: "none", rls: true },
  "gestion.staff_leaves": { app: [], ro: "none", rls: true },
  "gestion.staff_shifts": { app: [], ro: "none", rls: true },
  // GH-230 (0036): the failure photos. No right for the app, the worker or the read-only login: the definers of fastgo_driver_writer write
  // and read (the driver's own rows under the policy, staff through core.photo_file).
  "core.mission_photos": { app: [], ro: "none", rls: true },
  // GH-230 (0037): the failures of a pickup (a delivery later). No right for the app, the worker or the read-only login: the definers write.
  "core.mission_failures": { app: [], ro: "none", rls: true },
  // BOR5 (0094): the decisions on the fee of a failed pickup. Read under RLS (the staff who read orders), written by the definers.
  "core.pickup_fees": { app: ["SELECT"], ro: "no-hash", rls: true },
  // GH-230 (0047): the proof attempts (replay by event id, the R401 gate). No right for the app, the worker or the read-only login.
  "core.proof_attempts": { app: [], ro: "none", rls: true },
  // GH-38 SUI-03 (0057): the position a recipient shared and the window a recipient picked. No right for the app, the worker or the read-only
  // login: the definers of the recipient link write and read (the recipient has no account).
  "core.recipient_positions": { app: [], ro: "none", rls: true },
  "core.recipient_slot_choices": { app: [], ro: "none", rls: true },
};

// What the worker and the public reader (owner of the definer functions) may do. A table that is not
// listed gives them nothing.
type Rights = { t?: string[]; c?: Cols };
const WORKER: Record<string, Rights> = {
  // CLX4 (0159): a send takes its place under the daily limit, gives it back, and the old ones are purged.
  "core.email_sends": { t: ["DELETE", "INSERT", "SELECT"] },
  "core.sms_sends": { t: ["DELETE", "INSERT", "SELECT"] },
  "core.campaign_sms_pause": { t: ["DELETE", "INSERT", "SELECT", "UPDATE"] },
  "core.zones": { t: ["SELECT"] },
  "core.services": { t: ["SELECT"] },
  "core.pricing_settings": { t: ["SELECT"] },
  // GH-10: the purge of expired quotes (hourly): it reads the id and the expiry, and deletes; nothing else.
  "core.quotes": { t: ["DELETE"], c: { SELECT: ["expires_at", "id"] } },
  // SEC2 (0214): the purge of the team invitations past their date; it reads nothing of the person.
  "core.team_invitations": { t: ["DELETE"], c: { SELECT: ["expires_at", "id"] } },
  "core.idempotency_keys": { t: ["DELETE", "SELECT"] },
  // R202 (0098): the same purge for the scopes of the money entries: the expiry, and the delete.
  "gestion.entry_keys": { t: ["DELETE"], c: { SELECT: ["expires_at"] } },
  // GH-293 (0046, D9): the purge of the positions older than 90 days: it reads the id and the time of those (the policy shows it nothing newer) and deletes them.
  "core.driver_positions": { t: ["DELETE"], c: { SELECT: ["id", "occurred_at"] } },
  // BO-15 (0132, D9): the same purge for the choices of automatic dispatch.
  "core.auto_dispatch_choices": { t: ["DELETE"], c: { SELECT: ["decided_at", "id"] } },
  // ADM1 (0080): the worker links the entries: the id, the time and the fingerprint of one, never its details.
  "gestion.audit_events": { t: ["INSERT"], c: { SELECT: ["at", "fingerprint", "id"] } },
  "gestion.audit_seals": { t: ["INSERT", "SELECT"] },
  "core.status_events": { t: ["SELECT"], c: { UPDATE: ["location"] } },
  // SUI-07 (0155): the worker writes where the WhatsApp try of a notice stands.
  "core.outbox": {
    t: ["SELECT"],
    c: {
      UPDATE: [
        "attempts",
        "payload",
        "processed_at",
        "whatsapp_check_at",
        "whatsapp_state",
        "whatsapp_until",
      ],
    },
  },
  // XA3 (0152): the purge of the test orders older than 30 days: it reads the id and the time, and deletes.
  "core.partner_test_orders": { t: ["DELETE"], c: { SELECT: ["created_at", "id"] } },
  // XA4 (0156): the send of the webhooks: what one needs, the result of the last one, and the state of the events (purged after 30 days).
  "core.webhooks": {
    c: {
      SELECT: ["id", "last_at", "last_ok", "mode", "secret_sealed", "url"],
      UPDATE: ["last_at", "last_ok", "last_status"],
    },
  },
  "core.webhook_deliveries": {
    t: ["DELETE", "SELECT"],
    c: { UPDATE: ["attempts", "done_at", "next_attempt_at", "state"] },
  },
  // Frees the scope of an expired key (R202); the freeze trigger lets only the worker null it.
  // XC8 (0208): the status of a delivery, to tell Shopify.
  "core.orders": {
    c: { SELECT: ["id", "idempotency_scope", "status"], UPDATE: ["idempotency_scope"] },
  },
  "core.shopify_shops": { t: ["SELECT"], c: { UPDATE: ["looked_at", "next_look_at"] } },
  "core.shopify_orders": {
    t: ["INSERT", "SELECT"],
    c: {
      UPDATE: [
        "attempts",
        "changed_at",
        "mode",
        "name",
        "next_attempt_at",
        "order_id",
        "push_attempts",
        "push_error",
        "push_next_at",
        "pushed_status",
        "reason",
        "request",
        "sent_at",
        "state",
        "tracking_number",
      ],
    },
  },
};
// GH-23 (0016): the owner of close_account. Every policy of it reads core.app_user_id() (close-account-db.int.test.ts proves it).
const ERASER: Record<string, Rights> = {
  "core.accounts": {
    c: {
      SELECT: ["id", "phone_e164", "role", "status"],
      UPDATE: [
        "closed_at",
        "email",
        "full_name",
        "google_sub",
        "password_hash",
        "phone_e164",
        "phone_verified_at",
        "sessions_valid_from",
        "status",
        "updated_at",
      ],
    },
  },
  "core.addresses": {
    c: {
      SELECT: ["archived_at", "erased_at", "id", "owner_account_id"],
      UPDATE: ["archived_at", "erased_at", "label", "landmark", "line", "location"],
    },
  },
  "core.recipients": {
    c: {
      SELECT: ["address_id", "archived_at", "erased_at", "id", "owner_account_id"],
      UPDATE: ["archived_at", "erased_at", "name", "phone_e164"],
    },
  },
  "core.orders": {
    c: {
      SELECT: [
        "created_by",
        "delivery_instructions",
        "id",
        "owner_account_id",
        "owner_company_id", // #416 (0169): the orders of a company whose last member closes (policy on them only)
        "pickup_address_id",
        "recipient_id",
        "status",
      ],
      UPDATE: ["delivery_instructions"],
    },
  },
  // CLX8 (0104): it also adds and finishes the 'file.erase' rows (policies on the topic).
  "core.outbox": {
    t: ["DELETE"],
    c: {
      INSERT: ["payload", "topic"],
      SELECT: ["id", "payload", "processed_at", "topic"],
      UPDATE: ["attempts", "payload", "processed_at"],
    },
  },
  "core.idempotency_keys": { t: ["DELETE"], c: { SELECT: ["account_id", "scope"] } },
  // CLX8 (0104, D9): the erasure of the images of old proofs.
  "core.proofs": {
    c: {
      SELECT: ["captured_at", "created_at", "file_id", "id", "kind", "parcel_id"],
      UPDATE: ["file_id"],
    },
  },
  // #497 (0125): public_upload_usage adds the size and the time.
  "core.files": { t: ["DELETE"], c: { SELECT: ["created_at", "id", "size_bytes", "storage_key"] } },
  "core.mission_photos": { t: ["DELETE"], c: { SELECT: ["file_id", "id"] } },
  "core.mission_failures": { c: { SELECT: ["photo_id"] } },
  "core.ticket_files": { c: { SELECT: ["file_id"] } },
  "gestion.audit_events": {
    c: { INSERT: ["action", "actor_id", "actor_role", "details", "entity", "entity_id"] },
  },
  // GH-182: close_account reads the amount due (core.amount_due), its own rows only.
  "core.return_charges": {
    c: { SELECT: ["account_id", "amount_millimes", "parcel_id", "settled_at"] },
  },
  // INV3 (0067): the readers of the balance also read the invoices (R605: the fee part of an invoice's amount due), as themselves.
  "gestion.invoices": { c: { SELECT: ["company_id", "customer_id", "due_millimes", "id"] } },
  "gestion.invoice_lines": { c: { SELECT: ["invoice_id", "kind", "net_millimes", "parcel_id"] } },
  // GH-24 B3: close_account reads the person's unresolved claims (its own rows only, eraser_select).
  "core.tickets": { c: { SELECT: ["category", "opened_by", "order_id", "status"] } },
  // GH-413 (0110): expire_claim_uploads.
  "core.claim_uploads": { t: ["DELETE"], c: { SELECT: ["created_at", "file_id"] } },
  // GH-62 (0121): expire_driver_applications. The UPDATE right is for FOR UPDATE; the policy refuses every change.
  "core.driver_applications": {
    t: ["DELETE"],
    c: {
      SELECT: ["decided_at", "id", "reference", "started_at", "status", "submitted_at"],
      UPDATE: ["stored_uploads"],
    },
  },
  "core.driver_application_files": {
    t: ["DELETE"],
    c: { SELECT: ["application_id", "file_id"] },
  },
  // GES-02 (0133): expire_documents and the R105 erasure at the close of a private account. The UPDATE right is for FOR UPDATE.
  "core.documents": {
    t: ["DELETE"],
    c: {
      SELECT: ["account_id", "created_at", "expires_on", "file_id", "id", "kind"],
      UPDATE: ["removed_at"],
    },
  },
  "core.pricing_settings": {
    c: {
      SELECT: [
        "document_contract_months",
        "document_customer_months",
        "document_driver_months",
        "document_order_months",
        "document_staff_months", // GES-06 (0153)
        "document_vehicle_months",
      ],
    },
  },
};
const PUBLIC_READER: Record<string, Rights> = {
  "core.orders": {
    c: {
      SELECT: [
        "arrival_zone_id",
        "created_at",
        "delivery_attempts_max", // ZA3 (0192): the order's own values
        "delivery_instructions", // GH-38 0053: the instructions (consignes) of the recipient link
        "delivery_slot_end", // GH-272 0051: the promise of core.tracking
        "delivery_slot_start", // SUI-01 0211: the start of its window
        "departure_zone_id",
        "depot_keeping_hours", // ZA3 (0192): the order's own values
        "ended_at",
        "freight_payer", // GH-38 0053: the amount due of the recipient link
        "id",
        "owner_company_id", // GH-38 0053: the sender's company name
        "pickup_address_id",
        "recipient_answer_hours", // ZA3 (0192): the order's own values
        "recipient_id",
        "service", // GH-272 0051
        "status",
        "total_millimes", // GH-38 0053: the freight, when the recipient pays it
        "tracking_number",
        "updated_at",
      ],
    },
  },
  // GH-38 0053: the address line of the recipient link. WA2 0198: the billing address of a merchant who signs up.
  "core.addresses": {
    c: {
      SELECT: ["id", "landmark", "line", "zone_id"],
      INSERT: ["id", "line", "owner_company_id"],
    },
  },
  "core.recipients": { c: { SELECT: ["address_id", "id"] } },
  "core.zones": { c: { SELECT: ["id", "name", "name_ar", "name_en"] } },
  "core.status_events": {
    c: { SELECT: ["occurred_at", "order_id", "seq", "subject_type", "to_status"] },
  },
  // GH-22: the tracking counts and lists the states of the parcels (never a weight, a value or a barcode).
  "core.parcels": {
    // recover_from: WA5 (0202), no next delivery to plan for a parcel nobody has
    c: {
      SELECT: ["attempts", "cod_millimes", "id", "order_id", "position", "recover_from", "status"],
    },
  }, // GH-38 0053: the amount due; SUI-03: the failed attempts (the offer)
  "core.recipient_links": { t: ["SELECT"] },
  // GH-38 SUI-03 (0057): recipient_link_extra reads the latest failure of a parcel (never its note or photo), the choices and the time of a shared position.
  "core.mission_failures": { c: { SELECT: ["id", "occurred_at", "parcel_id", "reason_code"] } },
  "core.recipient_positions": { c: { SELECT: ["order_id", "shared_at"] } },
  "core.recipient_slot_choices": { t: ["SELECT"] },
  // GH-38 0053: the recipient link shows the company name of a merchant sender and the sealed code (the API opens the seal).
  "core.delivery_codes": { c: { SELECT: ["code_sealed", "expires_at", "parcel_id"] } },
  // Sign-up (core.create_account) inserts into these three identity tables and nowhere else.
  // mark_phone_verified, set_password and rehash_password change only these four columns; GH-212 (0042): link_google sets google_sub.
  // GH-214 (0123): mark_signed_up also writes terms_accepted_at.
  // #181 (review S2): the claim of a light account, which also writes the name, the e-mail and the locale, is a definer of
  // fastgo_account_writer, never of this role.
  "core.accounts": {
    t: ["INSERT", "SELECT"],
    c: {
      UPDATE: [
        "google_sub",
        "password_hash",
        "phone_verified_at",
        "sessions_valid_from",
        "terms_accepted_at",
        "updated_at",
      ],
    },
  },
  "core.companies": { c: { SELECT: ["id", "legal_name"] }, t: ["INSERT"] }, // GH-38 0053: the sender's company name
  "core.company_members": { t: ["INSERT", "SELECT"] },
  // GH-205 (0022): the pre-session reads of the driver sign-in (the hint, the sign-in row, the session's phone check).
  "core.driver_devices": {
    c: {
      SELECT: ["device_hash", "driver_id", "id", "pin_changed_at", "pin_hash", "removed_at"],
    },
  },
  "core.driver_duty": { c: { SELECT: ["driver_id", "on_duty"] } },
  // LIV-01 (0197): the number DriverMe gives
  "core.pricing_settings": { c: { SELECT: ["driver_manager_phone"] } },
};

// GH-181 (0034): the owner of the light-account definers (order_phone_account, light_account_for_order, claim_light_account,
// guest_order_owner), and GH-212 (0042): claim_light_account_google. It creates a light account, locks and claims one (the Google claim also
// sets google_sub and terms_accepted_at, on a row with no password and no Google id), reads the guest scopes and the return fees of a light
// account. It reads no order column but the scope and its owner. MER6 (0076): it writes a status and a phone only to erase a never-used
// invite; remove_member checks that it is the caller's company (the policy alone does not, #387).
const ACCOUNT_WRITER: Record<string, Rights> = {
  // XC8 (0208): `core.shopify_actor` reads which key connects a shop.
  "core.shopify_shops": { c: { SELECT: ["key_id", "shop"] } },
  // BO-18 (0195): the trigger that dates an agreement to offers.
  "core.offer_consents": { t: ["INSERT"] },
  // GES-06 (0153): the definers of the HR files, leave and clocking (never a DELETE).
  "gestion.staff_files": {
    t: ["SELECT"],
    c: {
      INSERT: ["account_id", "created_at", "full_name", "hired_on", "job", "status"],
      UPDATE: ["account_id", "full_name", "hired_on", "job", "left_on", "status"],
    },
  },
  "gestion.staff_leaves": {
    t: ["SELECT"],
    c: {
      INSERT: [
        "created_at",
        "created_by",
        "first_day",
        "kind",
        "last_day",
        "note",
        "staff_file_id",
      ],
      UPDATE: ["decided_at", "decided_by", "status"],
    },
  },
  "gestion.staff_shifts": {
    t: ["SELECT"],
    c: {
      INSERT: ["created_at", "created_by", "ended_at", "staff_file_id", "started_at"],
      UPDATE: ["ended_at", "removed_at", "removed_by"],
    },
  },
  // MER6 (0076, PRO-01): the team definers: the members of a company (never a DELETE).
  "core.company_members": {
    c: {
      SELECT: ["account_id", "company_id", "created_at", "removed_at", "role"],
      INSERT: ["account_id", "company_id", "created_at", "role"],
      UPDATE: ["removed_at", "role"],
    },
  },
  // SEC2 (0214): the team invitations; the company, the date and who invited never change.
  "core.team_invitations": {
    t: ["DELETE", "INSERT", "SELECT"],
    c: { UPDATE: ["canceled_at", "email", "name", "phone_e164", "role"] },
  },
  // XA3 (0152, PRO-07): the API keys (never deleted) and the test orders (the oldest above the cap are).
  "core.api_keys": { t: ["INSERT", "SELECT"], c: { UPDATE: ["last_used_at", "revoked_at"] } },
  "core.partner_test_orders": { t: ["DELETE", "INSERT", "SELECT"] },
  // XA4 (0156): the webhooks, deleted for good.
  "core.webhooks": { t: ["DELETE", "INSERT", "SELECT"] },
  "core.webhook_deliveries": { t: ["DELETE"], c: { SELECT: ["webhook_id"] } }, // they go with their webhook
  // BO-18 (0172): the way out of a campaign message stamps the row it finds by the hash of the token.
  "core.campaign_messages": {
    c: { SELECT: ["account_id", "id", "opted_out_at", "token_hash"], UPDATE: ["opted_out_at"] },
  },
  "core.accounts": {
    c: {
      SELECT: [
        "closed_at", // 0152: since when a key of a closed account is revoked
        "email",
        "email_verified_at", // 0103 (#213): release_unproved_email and set_verified_email
        "full_name",
        "google_sub",
        "id",
        "kind",
        "locale",
        "password_hash",
        "phone_e164",
        "phone_verified_at",
        "role",
        "sessions_valid_from",
        "status",
        "suspended_at",
        "suspension_reason",
        "terms_accepted_at", // APP-01 (0158): app_customer_account reads and keeps the first one
      ],
      INSERT: [
        "email",
        "full_name",
        "kind",
        "locale",
        "password_hash", // SEC2 (0214): a person who joins a company chose it
        "phone_e164",
        "phone_proved_to_staff", // 0171 (R209)
        "phone_verified_at",
        "role",
        "terms_accepted_at", // 0158
      ],
      UPDATE: [
        "closed_at",
        "email",
        "email_verified_at",
        "full_name",
        "google_sub",
        "locale",
        "notify_offers", // BO-18 (0172): the way out
        "password_hash",
        "phone_e164",
        "phone_proved_to_staff", // 0171 (R209)
        "phone_verified_at",
        "sessions_valid_from",
        "status",
        "suspended_at",
        "suspension_reason",
        "terms_accepted_at",
        "updated_at",
      ],
    },
  },
  "core.orders": { c: { SELECT: ["idempotency_scope", "owner_account_id"] } },
  // MER6 (0076): erasing a never-used invite: the pending SMS codes of that phone and the stored invite answers of the company.
  "core.outbox": {
    t: ["DELETE"],
    c: { SELECT: ["id", "payload", "processed_at", "topic"], UPDATE: ["attempts"] },
  },
  "core.idempotency_keys": { t: ["DELETE"], c: { SELECT: ["account_id", "body"] } },
  "core.return_charges": {
    c: { SELECT: ["account_id", "amount_millimes", "parcel_id", "settled_at"] },
  },
  // BOR7 (0095, DR13): the staff writers of a customer, and their audit lines.
  // WA2 (0198, FIN-01): the billing address of a company, a row of core.addresses written anew at each change.
  "core.companies": {
    c: {
      SELECT: [
        "billing_address_id",
        "id",
        "legal_name",
        "status",
        "suspended_at",
        "suspension_reason",
        "tax_number",
      ],
      INSERT: ["id", "legal_name", "tax_number"],
      UPDATE: [
        "billing_address_id",
        "legal_name",
        "suspended_at",
        "suspension_reason",
        "tax_number",
        "updated_at",
      ],
    },
  },
  "core.addresses": {
    c: {
      SELECT: ["id", "is_pickup_point", "line", "owner_company_id"],
      INSERT: ["created_at", "id", "line", "owner_company_id"],
    },
    t: ["DELETE"], // the replaced billing address (R105)
  },
  "gestion.audit_events": {
    c: { INSERT: ["action", "actor_id", "actor_role", "details", "entity", "entity_id"] },
  },
  // INV3 (0067): the readers of the balance also read the invoices (R605: the fee part of an invoice's amount due), as themselves.
  "gestion.invoices": { c: { SELECT: ["company_id", "customer_id", "due_millimes", "id"] } },
  "gestion.invoice_lines": { c: { SELECT: ["invoice_id", "kind", "net_millimes", "parcel_id"] } },
};

// GH-205 (0022): the owner of the driver writes (remove a phone, last seen, the staging account and enrolment). No hash is ever read
// back: it inserts the HMAC and the PIN hash it is given, and reads only what the checks need.
const DRIVER_WRITER: Record<string, Rights> = {
  // LIV-07 (0111): the driver's request, and `used_at` set by the verified proof.
  "core.agent_validations": {
    t: ["SELECT"],
    c: {
      INSERT: ["driver_id", "mission_id", "parcel_id", "requested_at"],
      UPDATE: ["used_at"],
    },
  },
  // GH-38 SUI-03 (0057): driver_missions shows the position the recipient shared (own missions), only while the link lives (no hash read).
  "core.recipient_positions": { t: ["SELECT"] },
  "core.recipient_links": { c: { SELECT: ["expires_at", "order_id"] } },
  "core.accounts": {
    c: {
      // 0106 (BO-11): the list reads the name and the phone; the opening of a registration moves a driver's number.
      // 0185 (ZB3): the day the access was closed, and the end of the driver's sessions.
      SELECT: [
        "closed_at",
        "full_name",
        "id",
        "phone_e164",
        "role",
        "sessions_valid_from",
        "status",
      ],
      INSERT: ["full_name", "kind", "phone_e164", "role"],
      // The lock of the account row (0033), and since 0106 the number of a driver: the policy lets it through on driver rows, for Logistique and Admin only.
      // 0185 (ZB3): the name, and the access closed or opened again, under the same policy.
      UPDATE: [
        "closed_at",
        "full_name",
        "phone_e164",
        "sessions_valid_from",
        "status",
        "updated_at",
      ],
    },
  },
  "core.driver_phone_registrations": {
    t: ["DELETE", "SELECT"],
    c: {
      INSERT: ["driver_id", "expires_at", "opened_at", "opened_by"],
      UPDATE: ["expires_at", "failed_attempts", "opened_at", "opened_by"],
    },
  },
  "core.driver_profiles": {
    // RB4 (0119): licence_until, for the drivers list
    c: { SELECT: ["driver_id", "licence_until"] },
  },
  // GES-03 (0142): save_vehicle, the fleet list and the vehicle an accepted application gets.
  "core.vehicles": {
    t: ["SELECT"],
    c: {
      INSERT: [
        "application_id",
        "created_at",
        "driver_id",
        "inspection_until",
        "insurance_until",
        "kind",
        "name",
        "plate",
      ],
      UPDATE: [
        "driver_id",
        "inspection_until",
        "insurance_until",
        "kind",
        "name",
        "plate",
        "retired_at",
      ],
    },
  },
  "core.driver_zones": { c: { SELECT: ["driver_id", "zone_id"] } },
  // GH-205 DA2 (0027): set_driver_duty reads the two columns of the missions that block going off duty, and writes the availability.
  "core.driver_duty": {
    c: {
      SELECT: ["driver_id", "on_duty", "position_at", "since"],
      INSERT: ["driver_id"],
      UPDATE: ["on_duty", "position_at", "since"], // GH-293 (0046): record_positions moves position_at
    },
  },
  // GH-293 (0046): the duty periods (written by the trigger, read by record_positions) and the positions of the caller (replay compares the content).
  "core.driver_duty_periods": { t: ["INSERT", "SELECT"], c: { UPDATE: ["ends_at"] } },
  "core.driver_positions": {
    c: {
      SELECT: ["accuracy_m", "driver_id", "event_id", "location", "occurred_at"],
      INSERT: ["accuracy_m", "driver_id", "event_id", "location", "occurred_at", "received_at"],
    },
  },
  // GH-205 DA3 (0033): the four mission definers. The refusal reason is written, never read back.
  "core.missions": {
    c: {
      SELECT: [
        "accepted_at",
        "arrived_at",
        "driver_id",
        "end_reason", // GH-230 (0036): a proposal taken back (`withdrawn`) is a mission that was never accepted
        "expires_at",
        "finished_at",
        "id",
        "kind",
        "offered_at",
        "order_id",
        "status",
      ],
      // GH-230 (0037): the pickup ends (`finished_at`, `end_reason`), and the delivery mission is created `proposed` for the same driver
      INSERT: ["driver_id", "kind", "offered_at", "order_id", "status"],
      UPDATE: [
        "accepted_at",
        "arrived_at",
        "end_reason",
        "finished_at",
        "refusal_reason",
        "status",
      ],
    },
  },
  // GH-230 (0036): create_mission_photo inserts the photo and its (already scanned) file; photo_file reads them back. No UPDATE on either
  // (RV-21): `used_at` is set by the failure-event definer (0037), the one column it may update.
  "core.mission_photos": {
    c: {
      SELECT: ["driver_id", "file_id", "id", "mission_id", "used_at"],
      INSERT: ["created_at", "driver_id", "file_id", "id", "mission_id"],
      UPDATE: ["used_at"],
    },
  },
  // GH-230 (0037): mission_pickup_failed writes the failure and never reads it back.
  "core.mission_failures": {
    c: {
      INSERT: [
        "client_event_id",
        "driver_id",
        "mission_id",
        "occurred_at",
        "order_id",
        "parcel_id",
        "photo_id",
        "reason_code",
        "reason_note",
        "received_at",
      ],
      // GH-230 (0049): the replay of a deliveryFailed reads its own failure rows.
      SELECT: ["client_event_id", "mission_id", "occurred_at", "parcel_id", "received_at"],
    },
  },
  // GH-62 (0121): the applications and their files; a replaced file is removed (own prefix only, by policy) and queued.
  "core.driver_applications": {
    t: ["SELECT"],
    c: {
      INSERT: ["started_at", "token_hash"],
      UPDATE: [
        "decided_at",
        "decided_by",
        "driver_id",
        "full_name",
        "last_turn", // #502 (0125)
        "phone_e164",
        "reference",
        "refusal_reason",
        "status",
        "stored_uploads",
        "submitted_at",
        "vehicle_kind",
      ],
    },
  },
  "core.driver_application_files": {
    t: ["DELETE", "SELECT"],
    c: { INSERT: ["application_id", "created_at", "file_id", "kind", "turn"] },
  },
  "core.outbox": { c: { INSERT: ["payload", "topic"] } },
  // GES-07 (0149): the fleet, and the receipts listed with an expense.
  "core.vehicle_mileage": {
    t: ["INSERT", "SELECT"],
    c: { UPDATE: ["removed_at", "removed_by"] },
  },
  "core.vehicle_maintenance": {
    t: ["INSERT", "SELECT"],
    c: {
      UPDATE: [
        "done_km",
        "done_on",
        "due_km",
        "due_on",
        "due_replacements",
        "note",
        "removed_at",
        "removed_by",
        "vehicle_id",
        "work",
      ],
    },
  },
  "core.equipment": {
    t: ["INSERT", "SELECT"],
    c: { UPDATE: ["condition", "driver_id", "name", "note", "reference", "vehicle_id"] },
  },
  "gestion.fleet_expenses": {
    t: ["INSERT", "SELECT"],
    c: {
      UPDATE: [
        "amount_millimes",
        "category",
        "fuel_ml",
        "mileage_km",
        "note",
        "payment_method",
        "removed_at",
        "removed_by",
        "spent_on",
        "supplier",
        "vehicle_id",
      ],
    },
  },
  // GES-10 (0180): the accountant's alone, by the policies
  "gestion.supplier_purchases": {
    t: ["INSERT", "SELECT"],
    c: {
      UPDATE: [
        "amount_millimes",
        "bought_on",
        "note",
        "reference",
        "removed_at",
        "removed_by",
        "supplier",
      ],
    },
  },
  "gestion.supplier_purchase_expenses": { t: ["DELETE", "INSERT", "SELECT"] },
  "core.documents": {
    c: {
      SELECT: [
        "created_at",
        "expense_id",
        "file_id",
        "id",
        "kind",
        "purchase_id", // GES-10 (0191)
        "removed_at",
      ],
    },
  },
  "core.files": {
    t: ["DELETE"],
    c: {
      SELECT: ["file_name", "id", "mime_type", "scanned_at", "size_bytes", "storage_key"],
      INSERT: [
        "created_at",
        "id",
        "mime_type",
        "scanned_at",
        "sha256",
        "size_bytes",
        "storage_key",
      ],
    },
  },
  "core.orders": {
    c: {
      SELECT: [
        "arrival_zone_id",
        "delivery_slot_end",
        "delivery_slot_start",
        "departure_zone_id",
        "ended_at", // GH-230 (0047): when a cancel ended the order (R402 `missionEnded`)
        "id",
        "payment_mode",
        "pickup_address_id",
        "pickup_slot_end",
        "pickup_slot_start",
        "recipient_id",
        "sender_name",
        "service",
        "status",
        "total_millimes",
        "tracking_number",
      ],
      UPDATE: ["status"],
    },
  },
  // GH-230 (0047): the codes of the parcels of his delivery missions. The hash and the salt are read by the definers only (the compare, the
  // offline check); the count of wrong codes is the one column updated.
  "core.delivery_codes": {
    c: {
      SELECT: [
        "code_hash",
        "expires_at",
        "failed_attempts",
        "id",
        "offline_fingerprint",
        "offline_iterations",
        "offline_salt",
        "parcel_id",
      ],
      INSERT: [
        "code_hash",
        "code_sealed",
        "expires_at",
        "offline_fingerprint",
        "offline_iterations",
        "offline_salt",
        "parcel_id",
      ],
      UPDATE: ["failed_attempts"],
    },
  },
  // GH-230 (0047): the proof by code. Written by parcel_proof, never read back.
  "core.proofs": {
    c: {
      // GH-230 (0050): file_id of an image proof; LIV-07 (0111): validated_by of the agentPhone proof
      INSERT: [
        "captured_at",
        "code_verified",
        "file_id",
        "id",
        "kind",
        "location",
        "parcel_id",
        "validated_by",
      ],
    },
  },
  "core.proof_attempts": {
    c: {
      SELECT: [
        "attempts_left",
        "client_event_id",
        "driver_id",
        "id",
        "mission_id",
        "occurred_at",
        "parcel_id",
        "reason",
        "verdict",
      ],
      INSERT: [
        "attempts_left",
        "checked_offline",
        "client_event_id",
        "clock_untrusted",
        "driver_id",
        "id",
        "mission_id",
        "occurred_at",
        "offline_failed_attempts",
        "parcel_id",
        "proof_id",
        "reason",
        "received_at",
        "verdict",
      ],
    },
  },
  // GH-230 (0047): the alerts of R401, R402, R404 and R407. Insert; (0050) the count of R404 reads the driver's own kind and time.
  "gestion.staff_alerts": {
    c: {
      SELECT: ["created_at", "driver_id", "kind"],
      INSERT: [
        "created_at",
        "dedupe_key",
        "details",
        "driver_id",
        "entity",
        "entity_id",
        "kind",
        "recipient_role",
        "rule",
      ],
    },
  },
  "core.parcels": {
    c: {
      SELECT: [
        "barcode", // GH-230 (0037): the scanned barcodes are matched to the order's parcels
        "cod_millimes",
        "id",
        "order_id",
        "position", // GH-230 (0047): the order of the parcels in the answers
        "proof_level",
        "size",
        "status",
        "weight_declared_g",
      ],
      UPDATE: ["status"], // GH-230 (0037): scanned -> taken, the rest -> canceled; (0047) -> in_transit, -> handed_over
    },
  },
  "core.addresses": { c: { SELECT: ["id", "landmark", "line", "location", "zone_id"] } },
  "core.recipients": { c: { SELECT: ["address_id", "id", "name"] } },
  "core.zones": { c: { SELECT: ["id", "name"] } },
  // GH-230 (0050): R403 and R404 read the three settings of the proofs
  "core.pricing_settings": {
    c: {
      SELECT: [
        "driver_alerts_escalate_count",
        "driver_alerts_window_hours",
        "proof_distance_alert_m",
      ],
    },
  },
  "core.status_events": {
    c: {
      SELECT: [
        "actor_id",
        "client_event_id",
        "client_event_type", // GH-230 (0037): the replay tells pickedUp from pickupFailed
        "from_status", // GH-230 (0047): when a parcel left in_transit (R402 `missionEnded`)
        "occurred_at",
        "order_id",
        "received_at",
        "seq", // 0097: the leg of a delivery mission reads the history in its own order
        "subject_id",
        "subject_type",
        "to_status",
      ],
      INSERT: [
        "accuracy_m", // GH-230 (0037): the position and the clock mark of the event
        "actor_id",
        "client_event_id",
        "client_event_type",
        "clock_untrusted",
        "from_status",
        "location",
        "occurred_at",
        "order_id",
        "reason_code",
        "reason_note",
        "received_at",
        "subject_id",
        "subject_type",
        "to_status",
      ],
    },
  },
  "core.driver_devices": {
    c: {
      SELECT: [
        "driver_id",
        "enrolled_at",
        "id",
        "last_seen_at",
        "live_seen_at", // LIVE3 (0061)
        "pin_hash", // LIV-01 (0197): change_driver_pin compares it under its lock
        "platform", // 0106: the drivers list
        "removed_at",
      ],
      INSERT: ["device_hash", "driver_id", "enrolled_at", "label", "pin_hash"],
      UPDATE: [
        "last_seen_at",
        "live_seen_at",
        "pin_changed_at", // LIV-01 (0197), with pin_hash
        "pin_hash",
        "platform",
        "removed_at",
      ], // GH-293 (0046): the enrolment sets the platform right after the insert
    },
  },
  "gestion.audit_events": { t: ["INSERT"] },
};

// GH-25: the owner of the second-factor definers (staff_totp_*). It reads and writes the secrets table and nothing else, and audits.
const STAFF_AUTH: Record<string, Rights> = {
  "core.staff_totp": {
    t: ["DELETE", "INSERT", "SELECT"],
    c: { UPDATE: ["failed_codes", "last_step", "locked_at"] },
  },
  // ADM5 (0089): the staff account definers; RLS holds them to kind `staff`, never a driver.
  "core.accounts": {
    c: {
      SELECT: [
        "created_at",
        "email",
        "full_name",
        "id",
        "kind",
        "last_sign_in_at",
        "locale",
        "password_hash",
        "role",
        "sessions_valid_from",
        "status",
      ],
      INSERT: [
        "closed_at",
        "created_at",
        "email",
        "full_name",
        "id",
        "kind",
        "locale",
        "role",
        "status",
      ],
      UPDATE: [
        "closed_at",
        "full_name",
        "last_sign_in_at",
        "password_hash",
        "role",
        "sessions_valid_from",
        "status",
        "updated_at",
      ],
    },
  },
  "core.staff_invitations": {
    t: ["DELETE", "INSERT", "SELECT"],
    c: { UPDATE: ["accepted_at", "expires_at", "secret_enc", "sent_at", "token_hash"] },
  },
  "gestion.role_changes": {
    t: ["INSERT", "SELECT"],
    c: { UPDATE: ["approved_at", "approved_by", "status"] },
  },
  // The invitation e-mail only (RLS): written, and an unsent one removed; UPDATE (attempts) is for FOR UPDATE, its check refuses a write.
  "core.outbox": {
    t: ["DELETE"],
    c: {
      SELECT: ["id", "payload", "processed_at", "topic"],
      INSERT: ["payload", "topic"],
      UPDATE: ["attempts"],
    },
  },
  "gestion.audit_events": { t: ["INSERT"] },
};

// GH-22: the owner of record_order_created and sms_tracking_payload. It writes the history of a new order and reads
// what the SMS needs; nothing else (no price, no address, no name).
const ORDER_WRITER: Record<string, Rights> = {
  // SEC3 (0215): the order path and the live webhooks ask whether the company has an approved contract (R104); no other column.
  "core.contracts": { c: { SELECT: ["company_id", "status"] } },
  // XA4 (0156): the two enqueue triggers. The UPDATE of one column is what `for key share` asks.
  "core.webhooks": { c: { SELECT: ["company_id", "id", "mode"] } },
  "core.webhook_deliveries": { t: ["INSERT"] },
  // ESP-07 (0145): the definers that store and read the ratings; R105 empties the comment only.
  "core.delivery_ratings": { t: ["INSERT", "SELECT"], c: { UPDATE: ["comment"] } },
  // ESP-07 (0157): the chat definers; a message is only marked read, and the purge and R105 delete.
  "core.delivery_messages": { t: ["DELETE", "INSERT", "SELECT"], c: { UPDATE: ["read_at"] } },
  // SUI-08 (0206): only the provider's answer is written after the insert; the purge and R105 delete.
  "core.masked_calls": { t: ["DELETE", "INSERT", "SELECT"], c: { UPDATE: ["state"] } },
  // ZB7 (0186): a note is never changed; R105 deletes.
  "core.order_notes": { t: ["DELETE", "INSERT", "SELECT"] },
  // ZA6 (0189): a pause is only ever ended.
  "core.auto_dispatch_pause_waits": { t: ["DELETE", "INSERT", "SELECT"] },
  "core.auto_dispatch_pauses": {
    t: ["INSERT", "SELECT"],
    c: { UPDATE: ["resumed_at", "resumed_by"] },
  },
  // FE-13 (0135): the definers that store, send to and forget the browsers of an account.
  "core.push_subscriptions": { t: ["DELETE", "INSERT", "SELECT", "UPDATE"] },
  // RA7 (0113): the list, the PATCH and the worker's close of the alerts of staff; no insert (the alerts are raised by the cash writer's).
  "gestion.staff_alerts": {
    c: {
      SELECT: [
        "created_at",
        "dedupe_key",
        "details", // RA10 (0114): the number of the invoice or credit note of a TTN alert
        "driver_id",
        "entity",
        "entity_id",
        "handled_at",
        "handled_by",
        "id",
        "kind",
        "recipient_role",
        "rule",
      ],
      // CLX4 (0159): the one alert of held e-mails (the policy takes that kind only).
      INSERT: ["created_at", "dedupe_key", "details", "entity", "kind", "recipient_role", "rule"],
      UPDATE: ["handled_at", "handled_by"],
    },
  },
  // RA9 (0126): the reweighed price.
  "gestion.cash_entries": { t: [], c: { SELECT: ["collected_millimes", "kind", "order_id"] } },
  "core.parcel_weight_prices": {
    t: ["INSERT", "SELECT"],
    c: { UPDATE: ["accepted_millimes", "extra_millimes"] },
  },
  // BO-15 (0132): the choices of automatic dispatch, written and read by its definers.
  "core.auto_dispatch_choices": { t: ["INSERT", "SELECT"], c: { UPDATE: ["candidates"] } },
  // BO-15 A07 (0138): the rounds and their stops.
  "core.rounds": { t: ["INSERT", "SELECT", "UPDATE"] },
  "core.round_stops": { t: ["DELETE", "INSERT", "SELECT", "UPDATE"] },
  // LIV-11 (0154): the planning of a driver.
  "core.driver_shifts": { t: ["DELETE", "INSERT", "SELECT", "UPDATE"] },
  "core.driver_shift_zones": { t: ["DELETE", "INSERT", "SELECT"] },
  "core.driver_unavailable_days": { t: ["DELETE", "INSERT", "SELECT"] },
  // GES-09 (0146): the recurring rounds and their merchants.
  "core.recurring_rounds": { t: ["INSERT", "SELECT", "UPDATE"] },
  "core.recurring_round_companies": { t: ["DELETE", "INSERT", "SELECT"] },
  // CMD-11 (0181): the worker's due list and the SMS of a day with no order.
  "core.recurring_orders": { t: ["SELECT"] },
  "core.recurring_order_days": { t: ["SELECT"] },
  "core.order_weight_prices": {
    t: ["INSERT", "SELECT"],
    c: { UPDATE: ["answered_at", "answered_by", "status"] },
  },
  // LIV-07 (0111): the agent's validation, the staff detail and the queue.
  "core.agent_validations": {
    t: ["SELECT"],
    c: {
      UPDATE: ["validated_at", "validated_by"],
    },
  },
  // #437 (0097): the codes of a delivery assigned by phone, and the removal of the code of a parcel back at the depot.
  "core.delivery_codes": {
    t: ["DELETE"],
    c: {
      SELECT: ["parcel_id"],
      INSERT: [
        "code_hash",
        "code_sealed",
        "expires_at",
        "offline_fingerprint",
        "offline_iterations",
        "offline_salt",
        "parcel_id",
      ],
    },
  },
  // GH-38 SUI-03 (0057): the PATCH of the recipient link (lock, apply), the sender's SMS and the erasure of the positions.
  "core.recipient_positions": { t: ["DELETE", "INSERT", "SELECT", "UPDATE"] },
  "core.recipient_slot_choices": { t: ["DELETE", "INSERT", "SELECT", "UPDATE"] },
  // SUI-03 (0057): the in-place landmark update checks that the address is no company's billing address.
  // BO-12 (0088): the name of a company on its claim.
  // GES-02 (0133): a contract is added to an active company only.
  // GES-09 (0146): the merchants of a recurring round, `suspended_at` to refuse a suspended one.
  "core.companies": {
    c: { SELECT: ["billing_address_id", "id", "legal_name", "status", "suspended_at"] },
  },
  // GES-02 (0133): the documents library: its uploads, the proof images and the papers of the accepted applications.
  // GES-06 (0153): the library names the person of an HR file.
  "gestion.staff_files": { c: { SELECT: ["full_name", "id"] } },
  // GES-10 (0191): a file is added to a purchase not removed; the update right serves its lock alone, the policy refuses every update.
  "gestion.supplier_purchases": {
    c: {
      SELECT: ["bought_on", "id", "reference", "removed_at", "supplier"],
      UPDATE: ["removed_at"],
    },
  },
  "core.documents": {
    c: {
      SELECT: [
        "account_id",
        "company_id",
        "created_at",
        "created_by",
        "driver_id",
        "expense_id", // GES-07 (0149)
        "expires_on",
        "file_id",
        "id",
        "kind",
        "order_id",
        "purchase_id", // GES-10 (0191)
        "removed_at",
        "staff_file_id", // GES-06 (0153)
        "vehicle_id", // GES-03 (0142)
      ],
      INSERT: [
        "account_id",
        "company_id",
        "created_at",
        "created_by",
        "driver_id",
        "expense_id", // GES-07 (0149)
        "expires_on",
        "file_id",
        "id",
        "kind",
        "order_id",
        "purchase_id", // GES-10 (0191)
        "staff_file_id",
        "vehicle_id",
      ],
      UPDATE: ["removed_at", "removed_by"],
    },
  },
  "core.mission_photos": { c: { SELECT: ["created_at", "file_id", "id"] } },
  "core.driver_applications": { c: { SELECT: ["driver_id", "id", "reference", "status"] } },
  "core.driver_application_files": {
    c: { SELECT: ["application_id", "created_at", "file_id", "kind"] },
  },
  "core.orders": {
    c: {
      SELECT: [
        "address_unconfirmed",
        "arrival_zone_id", // GH-293 (0046): the queue shows both zones
        "cancel_fee",
        "cancel_fee_millimes",
        "canceled_at",
        "claim_report_delay_hours",
        "created_at",
        "created_by",
        "declared_value_millimes", // BO-12 (0088): the cap of R802 on a claim
        "delivery_attempts_max", // ZA3 (0192): the order's own values
        "delivery_slot_end", // GH-26 B2 (0028): lock_reschedule reads the slots, reschedule_order sets the pickup window
        "delivery_slot_start",
        "departure_zone_id", // GH-290 (0044): the pickup délégation, read by driver_block_reasons
        "depot_keeping_hours", // ZA3 (0192): the order's own values
        "ended_at", // GH-38 SUI-03 (0057): the PATCH of the recipient link refuses a changed address once the order ended
        "fragile", // GH-293 (0046): the dispatch queue
        "id",
        "lines",
        "null_lines", // RA9 (0126): the base of a reweigh price
        "owner_account_id",
        "owner_company_id",
        "packaging", // XB5 (0140): orders_to_simulate
        "payment_mode", // GH-293 (0046): the dispatch queue
        "pickup_address_id", // GH-290 (0044): the zone of the pickup address when the order has none of its own
        "pickup_slot_end",
        "pickup_slot_start",
        "price_list_valid_from", // ADM4 (0092): the edit writes it back when only the night moved
        "promo_code_id", // XB5 (0140)
        "recipient_answer_hours", // ZA3 (0192): the order's own values
        "recipient_id",
        "recipient_locale",
        "return_fee_millimes", // INV4 (0069): hand_back_parcel charges the fee the order announced
        "sender_name", // BOR5 (0094): the list of failed pickups
        "sender_phone", // GH-38 SUI-03 (0057): the order has a sender to tell (no row when null)
        "service",
        "shop_reference", // QA5 (0167): the webhooks
        "status",
        "surcharges", // XB5 (0140): the surcharges a past order keeps in a price simulation
        "total_millimes",
        "tracking_number",
        "travel_fee_millimes", // BOR5 (0094): the fee the order announced
        "updated_at", // GH-293 (0046): the time of an order that has no `confirmed` event
      ],
      UPDATE: [
        // BO-04 DR06 (0059): core.edit_order writes the whole edit as this role; the app login has none of these
        "address_unconfirmed",
        "arrival_zone_id",
        "cancel_fee",
        "cancel_fee_millimes",
        "canceled_at",
        "canceled_by",
        "content",
        "declared_value_millimes",
        "delivery_instructions",
        "delivery_slot_end",
        "delivery_slot_start",
        "departure_zone_id",
        "fragile",
        "hold_reasons", // RA6 (0112): core.hold_order, R209
        "lines",
        "null_lines",
        "packaging",
        "pickup_address_id",
        "pickup_slot_end",
        "pickup_slot_start",
        "price_list_valid_from",
        "recipient_id", // GH-38 SUI-03 (0057): copy on write of a shared recipient row
        "recipient_locale", // R904: the next SMS to the recipient uses the language the recipient chose
        "sender_name",
        "service",
        "status",
        "surcharges", // ADM4 (0092)
        "total_millimes",
      ],
    },
  },
  // BO-12 (0088): the staff claim definers (queue, one claim, opening, answer, update).
  "core.tickets": {
    c: {
      SELECT: [
        "assignee_id",
        "category",
        "claim_answer_hours", // ZA4 (0194)
        "claim_reopen_days",
        "closed_at",
        "created_at",
        "first_closed_at",
        "found_on", // 0128 (R801), as found_time and late_reason
        "found_time",
        "id",
        "late_reason",
        "opened_by",
        "order_id",
        "priority",
        "ref",
        "status",
        "updated_at",
        "waiting_since",
      ],
      INSERT: [
        "category",
        "created_at",
        "found_on",
        "found_time",
        "late_reason",
        "opened_by",
        "order_id",
        "updated_at",
      ],
      UPDATE: [
        "assignee_id",
        "category",
        "closed_at",
        "found_on", // 0199 (R801), as found_time and late_reason
        "found_time",
        "late_reason",
        "priority",
        "status",
        "updated_at",
        "waiting_since",
      ],
    },
  },
  "core.ticket_messages": {
    c: {
      SELECT: ["author_id", "author_kind", "body", "created_at", "id", "is_internal", "ticket_id"],
      INSERT: ["author_id", "author_kind", "body", "created_at", "is_internal", "ticket_id"],
    },
  },
  "core.ticket_contacts": {
    // 0164: locale, for email_contact_receipt_payload.
    c: {
      SELECT: [
        "email",
        "locale",
        "name",
        "phone_e164",
        "request_type",
        "ticket_id",
        "tracking_code",
      ],
    },
  },
  // GH-413 (0110): a message takes its files; the verdict of a contact form's file.
  "core.ticket_files": {
    c: {
      SELECT: ["file_id", "message_id", "position", "ticket_id"],
      INSERT: ["file_id", "message_id", "position", "ticket_id"],
    },
  },
  "core.claim_uploads": {
    t: ["DELETE"],
    c: {
      SELECT: ["account_id", "created_at", "file_id"],
      INSERT: ["account_id", "created_at", "file_id"],
    },
  },
  "gestion.ticket_templates": {
    c: {
      SELECT: ["active", "body_ar", "body_en", "body_fr", "id", "title"],
      INSERT: ["body_ar", "body_en", "body_fr", "created_at", "title", "updated_at"],
      UPDATE: ["active", "body_ar", "body_en", "body_fr", "title", "updated_at"],
    },
  },
  // GH-26 (0028): `attempts` is read by lock_parcel (the API decides on it).
  // GH-293 (0046): `size` and `cod_millimes` for the dispatch queue (bulky, COD total).
  "core.parcels": {
    c: {
      SELECT: [
        "attempts",
        "barcode",
        "cod_millimes",
        "created_at", // SUI-05 (0085): the order of the parcels in the proofs
        "id",
        "order_id",
        "position",
        "recover_from", // WA5 (0202): the parcels of a driver who disappeared
        "recovered_at",
        "size",
        "status",
        "weight_declared_g", // BOR6 R208 (0099): the parcel screen and the scale
        "weight_measured_g",
      ], // barcode: GH-230 (0049), the parcel queue; position: BO-04 (0059)
      // BOR6 (0099): weight_measured_g, written by weigh_parcel
      UPDATE: [
        "proof_level",
        "recover_from",
        "recovered_at",
        "return_fault",
        "size",
        "status",
        "weight_declared_g",
        "weight_measured_g",
      ], // BO-04 DR06 (0059): core.edit_order; INV4 (0069): hand_back_parcel sets the fault
    },
  },
  // GH-230 (0049): the parcel queue reads the latest failure of a parcel.
  // BOR5 (0094): decide_pickup_fee and cancel_order write a decision; append-only.
  "core.pickup_fees": { t: ["INSERT", "SELECT"] },
  "core.mission_failures": {
    c: {
      SELECT: [
        "id",
        "mission_id",
        "occurred_at",
        "parcel_id",
        "photo_id",
        "reason_code",
        "reason_note",
      ],
    },
  },
  // GH-26 R1 (0028): declare_loss inserts, validate_loss sets the two validation columns; no other login touches the table.
  "core.loss_declarations": {
    t: ["INSERT", "SELECT"],
    c: { UPDATE: ["validated_at", "validated_by"] },
  },
  // GH-26 (0028): the declaration and the validation of a loss are audited (Q7); nothing else of 26a.
  "gestion.audit_events": {
    c: { INSERT: ["action", "actor_id", "actor_role", "details", "entity", "entity_id"] },
  },
  // GH-38 (0053): mint_recipient_link writes the link of an order (the hash of the token, never the token).
  // SUI-03 (0057): recipient_link_lock and recipient_link_apply read the link by its hash and set its language.
  "core.recipient_links": {
    c: {
      INSERT: ["expires_at", "locale", "order_id", "token_hash"],
      SELECT: ["expires_at", "id", "locale", "order_id", "token_hash"],
      UPDATE: ["expires_at", "locale"], // BO-04 DR06 (0059): edit_order ends the links sent to the old recipient phone
    },
  },
  "core.missions": {
    c: {
      SELECT: [
        "accepted_at", // GH-290 (0044): a phone assignment creates the mission accepted
        "arrived_at",
        "created_at",
        "driver_id",
        "end_reason",
        "expires_at",
        "finished_at", // RB4 (0119): core.driver_performance
        "id",
        "kind",
        "offered_at",
        "order_id",
        "status",
        "taken_back", // BO-15 (0132): auto_dispatch_state
      ],
      // GH-26 R4: assign_mission; GH-290: accepted_at (phone); GH-296 (0048): expires_at, the end of an app offer (R303, G-32)
      INSERT: [
        "accepted_at",
        "driver_id",
        "expires_at",
        "kind",
        "offered_at",
        "order_id",
        "status",
      ],
      UPDATE: ["end_reason", "finished_at", "status", "taken_back"], // taken_back: BO-15 (0132), unassign_mission
    },
  },
  // GH-23 (0016): UPDATE (updated_at) only so that the definers can lock the account row FOR SHARE; its UPDATE policy has WITH CHECK (false).
  // GH-221 (0039): find_customer reads the lookup columns (never the hashes or the Google id). GH-26 (0038_dashboard): `full_name` is the driver's name in the dashboard's orders at risk.
  "core.accounts": {
    c: {
      // SUI-03 (0057): sms_slot_payload reads the language of the sender's account
      SELECT: [
        "created_at", // LIV-11 (0154): the first month of a driver's history
        "email", // CLX1 (0082): email_order_payload, the address of the confirmation e-mail
        "first_name", // 0147: the driver, on the rating card (AC15)
        "full_name",
        "id",
        "kind",
        "locale",
        "notify_email", // CLX1 (0082)
        "phone_e164",
        "phone_verified_at",
        "role",
        "sessions_valid_from", // FE-13 (0135): push_payload, a password reset ends the notifications
        "status",
      ],
      UPDATE: ["updated_at"],
    },
  },
  // SUI-03 (0057): recipient_link_apply copies a shared recipient row when the landmark changes (copy on write).
  "core.recipients": {
    c: {
      SELECT: [
        "address_id",
        "archived_at",
        "id",
        "locale",
        "name",
        "owner_account_id",
        "owner_company_id",
        "phone_e164",
      ],
      INSERT: [
        "address_id",
        "archived_at",
        "locale",
        "name",
        "owner_account_id",
        "owner_company_id",
        "phone_e164",
      ],
    },
  },
  // GH-221 P2c (0041): phone_order_customer finds the company of a merchant (its orders belong to it) and the unpaid return fees of an
  // individual (R605). No policy of the app is widened; the staff member's rights are checked inside.
  // CMD-11 (0181): the role, to pick an admin of the company.
  "core.company_members": { c: { SELECT: ["account_id", "company_id", "removed_at", "role"] } },
  "core.return_charges": {
    c: {
      SELECT: ["account_id", "amount_millimes", "parcel_id", "settled_at"],
      // INV4 (0069): hand_back_parcel writes the charge of a returned parcel (never the settlement)
      INSERT: [
        "account_id",
        "amount_millimes",
        "company_id",
        "created_at",
        "order_id",
        "parcel_id",
      ],
    },
  },
  // INV3 (0067): the readers of the balance also read the invoices (R605: the fee part of an invoice's amount due), as themselves.
  "gestion.invoices": {
    c: { SELECT: ["company_id", "customer_id", "due_millimes", "id", "source_order_id"] },
  },
  "gestion.invoice_lines": { c: { SELECT: ["invoice_id", "kind", "net_millimes", "parcel_id"] } },
  "core.status_events": {
    c: {
      // occurred_at: core.history_time (the time of a change is never before the last event); seq and actor_id: order_event_actors (0039, who made each event); to_status: GH-26 (0038_dashboard) for the dashboard
      SELECT: [
        "actor_id",
        "from_status", // BOR6 (0099): the moves of one parcel
        "id",
        "occurred_at",
        "order_id",
        "reason_code", // BOR6 (0099)
        "reason_note", // BOR6 (0099)
        "seq",
        "subject_id", // 0097: since when a parcel waits for its delivery
        "subject_type",
        "to_status",
      ],
      INSERT: [
        "actor_id",
        "from_status",
        "occurred_at",
        "order_id",
        "reason_code", // GH-26 R3 (0028)
        "reason_note",
        "subject_id",
        "subject_type",
        "to_status",
        "via", // GH-290 (0044): how a mission was given, app or phone
      ],
    },
  },
  // GH-290 (0044, R302): what driver_block_reasons reads, and the zone of the pickup address. Never a phone, a hash or a position.
  // SUI-03 (0057): the landmark of the order's delivery address (copied first when it is shared with the address book)
  "core.addresses": {
    c: {
      SELECT: [
        "archived_at",
        "id",
        "label",
        "landmark",
        "landmark_by_recipient", // SUI-03 (0175)
        "line",
        "location",
        "owner_account_id",
        "owner_company_id",
        "zone_id",
      ],
      INSERT: [
        "archived_at",
        "landmark",
        "landmark_by_recipient", // SUI-03 (0175)
        "line",
        "location",
        "owner_account_id",
        "owner_company_id",
        "zone_id",
      ],
      UPDATE: ["landmark", "landmark_by_recipient"],
    },
  },
  // SUI-03 (0057): the sender's SMS row of a chosen window (template key and order only)
  "core.outbox": { c: { INSERT: ["payload", "topic"] } },
  "core.driver_duty": {
    c: { SELECT: ["driver_id", "on_duty", "position_at", "since"], UPDATE: ["since"] },
  }, // BOR1 (0081): since, the start of the duty the map shows. GH-293: position_at, the presence rule. GH-290 B1: the FOR SHARE lock of assign_mission (policy order_writer_lock, WITH CHECK false)
  // BOR1 (0081, D9): the latest point of a driver on duty; the policy shows nothing of a driver off duty or before his duty began
  "core.driver_positions": {
    c: { SELECT: ["accuracy_m", "driver_id", "location", "occurred_at", "received_at"] },
  },
  "core.driver_devices": {
    c: { SELECT: ["driver_id", "id", "last_seen_at", "live_seen_at", "platform", "removed_at"] },
  }, // GH-293: the phone most recently seen and its platform; LIVE3 (0061): live_seen_at, the callOnly rule
  "core.driver_profiles": { t: ["SELECT"] },
  // GES-03 (0142): R302 reads the vehicle of the driver. The UPDATE right is for FOR SHARE; the policy refuses every change.
  "core.vehicles": { t: ["SELECT"], c: { UPDATE: ["retired_at"] } },
  // GES-07 (0149): the receipt of an expense; FOR SHARE needs the UPDATE right.
  "gestion.fleet_expenses": {
    c: {
      SELECT: ["id", "removed_at", "spent_on", "supplier", "vehicle_id"],
      UPDATE: ["removed_at"],
    },
  },
  "core.driver_zones": { t: ["SELECT"] },
  // GH-293: the alert threshold of the queue; GH-296 (0048): the delay of an offer (G-32)
  "core.pricing_settings": {
    c: {
      SELECT: [
        "auto_dispatch_lead_minutes", // BO-15 (0132)
        "claim_answer_hours", // ZA4 (0194): the times stamped on a claim
        "claim_reopen_days",
        "confirm_alert_express_minutes", // BOR4 (0093): the delays of core.run_confirmation_alerts
        "confirm_alert_standard_minutes",
        "document_contract_months", // GES-02 (0133): keep_months of the library
        "document_customer_months",
        "document_driver_months",
        "document_order_months",
        "document_staff_months", // GES-06 (0153)
        "document_vehicle_months",
        "driver_presence_seconds",
        "mission_offer_seconds",
        "mission_refusals_alert",
        "return_fee_millimes", // INV4 (0069): the snapshot of the order and the hand-back
        "travel_fee_millimes", // BOR5 (0094)
      ],
    },
  },
  // MER5 (0073): the report of an import, written once by record_order_import (`id` is read by its ON CONFLICT).
  "core.order_imports": { t: ["INSERT"], c: { SELECT: ["id"] } },
  "core.order_import_lines": { t: ["INSERT"] },
  // GH-293 (0046): the names of the two zones of an order in the queue.
  // BOR1 (0081): the outlines of the map; ADM6 (0084): the zones admin reads the governorate and writes a zone.
  "core.zones": {
    c: {
      SELECT: [
        "active",
        "area",
        "daily_capacity",
        "governorate",
        "id",
        "name",
        "name_ar",
        "name_en",
      ],
      INSERT: ["active", "area", "daily_capacity", "governorate", "name", "name_ar", "name_en"],
      UPDATE: ["active", "area", "daily_capacity", "governorate", "name", "name_ar", "name_en"],
    },
  },
  // SUI-05 (0085): order_proofs and proof_file read the accepted proofs and their scanned files (policies: verified attempts, proof files).
  "core.proofs": {
    c: {
      SELECT: ["captured_at", "code_verified", "created_at", "file_id", "id", "kind", "parcel_id"],
    },
  },
  "core.proof_attempts": { c: { SELECT: ["parcel_id", "proof_id", "verdict"] } },
  "core.files": {
    c: {
      SELECT: [
        "created_at",
        "file_name",
        "id",
        "mime_type",
        "refused_at",
        "scanned_at",
        "size_bytes",
        "storage_key",
      ],
      INSERT: [
        "created_at",
        "file_name",
        "id",
        "mime_type",
        "scanned_at",
        "sha256",
        "size_bytes",
        "storage_key",
      ],
      UPDATE: ["refused_at", "scanned_at"],
    },
  },
};

// GH-24 B1, S5: the owner of create_claim, reply_claim and reopen_claim. Never `is_internal`, `archived_at`, `first_closed_at` (written by the
// trigger only), the category after the creation, or another column of the account than the lock column. `author_kind` is insertable (S2, no
// default: the definers write 'client' and the insert policy forces it); the app has no INSERT at all.
// GH-27: also the owner of create_contact_request (0032).
const CLAIM_WRITER: Record<string, Rights> = {
  // ZA4 (0194): the trigger that stamps a claim's times
  "core.pricing_settings": { c: { SELECT: ["claim_answer_hours", "claim_reopen_days"] } },
  "core.accounts": { c: { SELECT: ["id", "role", "status"], UPDATE: ["updated_at"] } },
  "core.company_members": { c: { SELECT: ["account_id", "company_id"] } },
  "core.orders": {
    c: { SELECT: ["id", "owner_account_id", "owner_company_id", "tracking_number"] },
  },
  "core.tickets": {
    c: {
      SELECT: [
        "claim_answer_hours",
        "claim_reopen_days",
        "closed_at",
        "created_at",
        "first_closed_at",
        "id",
        "opened_by",
        "order_id",
        "ref",
        "status",
        "updated_at",
        "waiting_since", // 0088: a reply or a reopen starts the wait again
      ],
      // GH-27: id and ref too, so create_contact_request makes them and never reads a contact ticket back.
      INSERT: [
        "category",
        "created_at",
        "found_on", // 0128 (R801)
        "found_time",
        "id",
        "opened_by",
        "order_id",
        "ref",
        "updated_at",
      ],
      UPDATE: ["closed_at", "status", "updated_at", "waiting_since"],
    },
  },
  "core.ticket_messages": {
    c: {
      SELECT: ["author_id", "created_at", "id", "ticket_id"],
      // GH-27: author_kind, which the policies hold to `client` (the caller's own message) or `contact` (no author), never `staff`.
      INSERT: ["author_id", "author_kind", "body", "created_at", "ticket_id"],
    },
  },
  // GH-27: insert only, inside create_contact_request; no read, no change.
  "core.ticket_contacts": { t: ["INSERT"] },
  "core.files": { t: ["INSERT"] },
  "core.ticket_files": { t: ["INSERT"] },
  // GH-27: the anonymous `contact.created` event only (its policy).
  "gestion.audit_events": { t: ["INSERT"] },
  // 0164 (FE-06): the receipt row only (its policy), inside create_contact_request.
  "core.outbox": { c: { INSERT: ["payload", "topic"] } },
};

// INV1 (0063): the owner of `issue_invoice` and of the trigger on core.orders. It reads what an invoice is made of, by column, and writes the three
// invoice tables (it can neither update nor delete an invoice, the guard trigger refuses it too).
const SETTING_COLUMNS = [
  "claims_per_hour", // GH-239 (0168)
  "delivery_attempts_max", // ZA3 (0192): the delivery values
  "recipient_answer_hours",
  "depot_keeping_hours",
  "code_value_threshold_millimes",
  // FE-02, FE-03 (0162)
  "cutoff_express_time",
  "cutoff_standard_time",
  "cutoff_scheduled_time",
  "parcel_document_max_weight_g",
  "parcel_small_max_weight_g",
  "parcel_medium_max_weight_g",
  "parcel_large_max_weight_g",
  "parcel_document_max_side_cm",
  "parcel_small_max_side_cm",
  "parcel_medium_max_side_cm",
  "parcel_large_max_side_cm",
  "forbidden_objects",
  "auto_confirm_max_millimes",
  "auto_confirm_refusals_count", // RA6 (0112)
  "auto_confirm_refusals_days",
  "confirm_alert_express_minutes", // BOR4 (0093)
  "confirm_alert_standard_minutes",
  "cancel_fee_millimes", // RA3 (0107): the four fees, asked and approved
  "retry_fee_millimes",
  "return_fee_millimes",
  "travel_fee_millimes",
  "auto_dispatch_lead_minutes", // BO-15 (0132)
  "cash_answer_hours", // GH-466 (0124)
  "cash_ceiling_b2b_millimes",
  "cash_ceiling_b2c_millimes",
  "cash_handover_cutoff_hour",
  "cash_warn_percent",
  // GES-02 (0133): how long an uploaded document is kept, asked and approved
  "document_contract_months",
  "document_customer_months",
  "document_driver_months",
  "document_order_months",
  "document_staff_months", // GES-06 (0153)
  "document_vehicle_months",
  "driver_alerts_escalate_count",
  "driver_alerts_window_hours",
  "driver_presence_seconds",
  "mission_offer_seconds",
  "mission_refusals_alert",
  "promise_express_hours",
  "promise_standard_days",
  "proof_distance_alert_m",
  // ADM4 (0092): the values of the surcharges (request and approval) and their switches (`core.switch_surcharge`).
  "demand_active",
  "demand_ceiling_millimes",
  "demand_surcharge_millimes",
  "night_active",
  "night_ceiling_millimes",
  "night_end_hour",
  "night_start_hour",
  "night_surcharge_millimes",
  "rain_active",
  "rain_ceiling_millimes",
  "rain_surcharge_millimes",
  // ZA4 (0194)
  "quote_validity_minutes",
  "weight_tolerance_flat_g",
  "weight_tolerance_flat_up_to_g",
  "weight_tolerance_percent",
  "claim_report_delay_hours",
  "claim_flat_cap_millimes",
  "claim_reopen_days",
  "claim_answer_hours",
  "driver_manager_phone", // AL20 (0197)
  "head_office", // FE-12 (0204)
].sort();
const INVOICE_WRITER: Record<string, Rights> = {
  // INV3: the caller's stored role (RV-19), its row locked FOR SHARE (UPDATE on one harmless column, the policy's CHECK is false)
  // BOR7 (0095): the customer records read the kind, the date and the phone (the search). 0108: the view `suspended` reads `suspended_at`.
  // XA1 (0130): the reminders read the address, the proofs, the choices and the language of a company's admins.
  "core.accounts": {
    c: {
      SELECT: [
        "created_at",
        "email",
        "email_verified_at",
        "full_name",
        "id",
        "kind",
        "locale",
        "notify_email",
        "notify_offers", // BO-18 (0172)
        "notify_sms",
        "phone_e164",
        "phone_verified_at",
        "role",
        "status",
        "suspended_at",
      ],
      UPDATE: ["updated_at"],
    },
  },
  // BO-18 (0172): the campaign definers insert, move a campaign and a message along by column.
  "core.campaigns": {
    t: ["INSERT", "SELECT"],
    c: {
      UPDATE: [
        "approved_at",
        "approved_by",
        "cut_short",
        "queued_at",
        "status",
        "stopped_at",
        "stopped_by",
      ],
    },
  },
  "core.campaign_messages": {
    t: ["INSERT", "SELECT"],
    c: { UPDATE: ["attempts", "last_try_at", "sent_at", "status", "token_hash"] },
  },
  "core.addresses": { c: { SELECT: ["id", "line"] } },
  "core.companies": {
    c: {
      SELECT: [
        "billing_address_id",
        "created_at",
        "id",
        "legal_name",
        "status",
        "suspended_at",
        "tax_number",
      ],
    },
  },
  "core.company_members": {
    c: { SELECT: ["account_id", "company_id", "created_at", "removed_at", "role"] },
  },
  // ADM2 (0083): the price grid definers insert, approve by column (the guard allows that one step) and read the rows, zones and services.
  "core.price_lists": {
    t: ["INSERT", "SELECT"],
    c: { UPDATE: ["approved_at", "approved_by", "status", "valid_from"] },
  },
  "core.prices": { t: ["INSERT", "SELECT"] },
  "core.services": { c: { SELECT: ["active", "code"] } },
  // GES-10 (0179): the quote definers insert and move a quote along by column, and read which contact ticket is a quote request.
  "core.merchant_quotes": {
    t: ["INSERT", "SELECT"],
    c: {
      UPDATE: [
        "approved_at",
        "approved_by",
        "closed_at",
        "closed_by",
        "company_id",
        "contract_id",
        "contracted_at",
        "contracted_by",
        "price_list_id",
        "status",
      ],
    },
  },
  "core.ticket_contacts": { c: { SELECT: ["request_type", "ticket_id"] } },
  // CMD-10 (0131): the promo code definers insert, move a code along by column, and the order trigger reads the code of the quote.
  "core.promo_codes": {
    t: ["INSERT", "SELECT"],
    c: { UPDATE: ["approved_at", "approved_by", "status", "stopped_at", "stopped_by"] },
  },
  "core.quotes": { c: { SELECT: ["id", "promo_code_id"] } },
  "core.zones": { c: { SELECT: ["id", "name", "name_ar", "name_en"] } }, // 0161: the names of the breakdown
  // MER1 (0068): the contract definers insert, and move a contract along by column (the guard trigger allows only the two steps).
  "core.contracts": {
    t: ["INSERT", "SELECT"],
    c: { UPDATE: ["approved_at", "approved_by", "credit_limit_millimes", "ended_at", "status"] }, // ADM3 (0086): the ceiling
  },
  // ADM3 (0086): the changes, and the settings an approval writes (by column: the keys of gestion.setting_rule).
  "gestion.setting_changes": {
    t: ["INSERT", "SELECT"],
    c: { UPDATE: ["approved_at", "approved_by", "closed_at", "closed_by", "status"] },
  },
  "core.pricing_settings": { c: { SELECT: SETTING_COLUMNS, UPDATE: SETTING_COLUMNS } },
  "core.orders": {
    c: {
      SELECT: [
        "arrival_zone_id", // 0161 (QB1): the delivery zone of the breakdown
        "cancel_fee",
        "cancel_fee_millimes",
        "claim_flat_cap_millimes",
        "content", // PRO-09 (0178): the product of the returns analysis
        "created_at", // ADM2 (0083): with price_list_id, the grid of an order (price_grid_of_order)
        "created_by",
        "declared_value_millimes", // BOR3 (0091): the cap of R802
        "delivery_slot_end", // 0161 (QB1): the promise, through core.promised_results
        "ended_at",
        "id",
        "idempotency_scope", // CMD-10 (0131): the same call sent twice is not a second use (R202)
        "lines",
        "owner_account_id",
        "owner_company_id",
        "payment_mode",
        // MER7 (0079): the parcels to collect today, on the merchant home.
        "pickup_slot_start",
        "price_list_id",
        "promo_code_id", // CMD-10 (0131): the uses of a code
        "retry_fee_millimes", // RA3 (0107): the fee of a new delivery attempt, billed (R504)
        "service",
        "status",
        "surcharges", // FIN-02 (0200): the names on the freight line of an invoice
        "total_millimes",
        "tracking_number",
      ],
    },
  },
  // MER7 (0079): the merchant home counts the deliveries by day and the reasons of the returns. Read only.
  "core.status_events": {
    c: {
      SELECT: [
        "occurred_at",
        "order_id",
        "reason_code", // RA6 (0112): core.order_risk counts the refusals of the recipients
        "subject_id",
        "subject_type",
        "to_status",
      ],
    },
  },
  "core.mission_failures": { c: { SELECT: ["id", "occurred_at", "parcel_id", "reason_code"] } },
  // MER4 (0075): a payout takes the delivered parcels and writes their barcode on its statement.
  "core.parcels": {
    // RA3 (0107): `attempts` and `return_fault` for core.order_new_attempts (R504)
    c: { SELECT: ["attempts", "barcode", "id", "order_id", "position", "return_fault", "status"] },
  },
  "core.return_charges": {
    c: { SELECT: ["account_id", "amount_millimes", "order_id", "parcel_id", "settled_at"] }, // BOR7: the return balance
  },
  // BOR5 (0094): the invoice of an order waits for the pending travel fees, then bills the charged ones.
  "core.missions": { c: { SELECT: ["end_reason", "id", "kind", "order_id"] } },
  "core.pickup_fees": { t: ["SELECT"] },
  // BOR3 (0091): the claim a credit note compensates.
  "core.tickets": {
    c: {
      SELECT: [
        "category",
        "claim_reopen_days",
        "first_closed_at",
        "id",
        "order_id",
        "ref",
        "status",
      ],
    },
  },
  // INV2 (0065): the credit notes. The three definers insert, and move a credit note along by column (the guard trigger allows only the two steps).
  "gestion.credit_notes": {
    t: ["INSERT", "SELECT"],
    c: { UPDATE: ["approved_at", "approved_by", "issued_at", "issued_by", "number", "status"] },
  },
  "gestion.invoice_counters": { t: ["INSERT", "SELECT", "UPDATE"] },
  "gestion.invoice_reminder_messages": {
    t: ["INSERT", "SELECT"],
    c: { UPDATE: ["attempts", "last_try_at", "sent_at", "status"] },
  },
  "gestion.invoice_lines": { t: ["INSERT", "SELECT"] },
  // MER2 (0072): the monthly drafts: lines only inserted, a draft moved by column when the accountant issues it.
  "gestion.invoice_drafts": {
    t: ["INSERT", "SELECT"],
    c: { UPDATE: ["invoice_id", "issued_at", "issued_by", "status", "updated_at"] },
  },
  "gestion.invoice_draft_lines": { t: ["INSERT", "SELECT"] },
  // INV3: the settle moves the status and the amount due (the guard of 0063 lets exactly these two change)
  "gestion.invoices": { t: ["INSERT", "SELECT"], c: { UPDATE: ["due_millimes", "status"] } },
  "gestion.payments": {
    t: ["INSERT", "SELECT"],
    c: { UPDATE: ["cancel_reason", "canceled_at", "canceled_by"] },
  },
  // FIN-11 (0176): a statement moves its counts and its removal; a line its decision only (its content is guarded too).
  "gestion.bank_statements": {
    t: ["INSERT", "SELECT"],
    c: { UPDATE: ["known_count", "line_count", "look_alike_count", "removed_at", "removed_by"] },
  },
  "gestion.bank_lines": {
    t: ["DELETE", "INSERT", "SELECT"],
    c: {
      UPDATE: [
        "automatic",
        "matched_at",
        "matched_by",
        "set_aside_at",
        "set_aside_by",
        "set_aside_reason",
      ],
    },
  },
  "gestion.bank_line_payments": { t: ["DELETE", "INSERT", "SELECT"] },
  // INV4 (0069): the refunds are written by create_refund and read by the settle; never changed (append-only).
  "gestion.refunds": { t: ["INSERT", "SELECT"] },
  // R202 (0098): written by create_payment and create_refund; an expired scope is deleted before it is used again.
  "gestion.entry_keys": { t: ["DELETE", "INSERT", "SELECT"] },
  // INV5 (0071): the proofs are written by attach_payment_proof and read by payment_proof_file and payment_json; append-only.
  "gestion.payment_proofs": { t: ["INSERT", "SELECT"] },
  // MER4 (0075): the payouts and their statement, inserted; only the transfer columns of a payout ever move.
  "gestion.cod_payouts": {
    t: ["INSERT", "SELECT"],
    c: {
      UPDATE: [
        "status",
        "transfer_reference",
        "transferred_at",
        "transferred_by",
        "transferred_on",
      ],
    },
  },
  "gestion.cod_payout_lines": { t: ["INSERT", "SELECT"] },
  "gestion.cod_payout_deductions": { t: ["INSERT", "SELECT"] },
  // the freight and the COD the drivers collected and when the till counted them (read only), and the audit trail (insert only)
  "gestion.cash_entries": {
    c: {
      SELECT: [
        "accounting_on",
        "collected_at",
        "collected_millimes",
        "driver_id",
        "expected_millimes",
        "id",
        "kind",
        "order_id",
        "parcel_id",
        "session_id",
      ],
    },
  },
  // RB1 (0105, R706): the columns of a cash gap too.
  "gestion.cash_sessions": {
    c: {
      SELECT: [
        "count_reason",
        "counted_at",
        "counted_by",
        "counted_millimes",
        "driver_agreed",
        "driver_confirmed_at",
        "driver_id",
        "driver_reason",
        "escalated_at",
        "escalated_by",
        "escalation_reason",
        "expected_at_count_millimes",
        "id",
        "resolution_reason",
        "resolved_at",
        "resolved_by",
        "resolved_decision",
        "settled_without_driver", // GH-466 (0124)
        "status",
      ],
    },
  },
  // XA9 (0136): the number of the cashier's receipt names a count in the journal.
  "gestion.cash_receipts": { c: { SELECT: ["number", "party", "session_id"] } },
  // RB1 (0105): the mark of a week, inserted once by check_week.
  "gestion.weekly_checks": { t: ["INSERT", "SELECT"] },
  // XA10 (0143): a closing is inserted; only its reopening is added.
  "gestion.accounting_closings": {
    t: ["INSERT", "SELECT"],
    c: { UPDATE: ["reopen_reason", "reopened_at", "reopened_by"] },
  },
  "gestion.accounting_closing_balances": { t: ["INSERT", "SELECT"] },
  // GES-07 (0149): the closing counts the expenses with no receipt.
  "gestion.fleet_expenses": { c: { SELECT: ["id", "removed_at", "spent_on"] } },
  "core.documents": { c: { SELECT: ["expense_id", "removed_at"] } },
  "gestion.audit_events": {
    c: { INSERT: ["action", "actor_id", "actor_role", "details", "entity", "entity_id"] },
  },
  // INV8 (0066): the TTN outbox (the guard trigger allows only its moves) and the two R604 alerts for the accountant (insert only).
  "gestion.ttn_submissions": { t: ["INSERT", "SELECT", "UPDATE"] },
  "gestion.ttn_resends": { t: ["INSERT", "SELECT"] },
  "gestion.staff_alerts": {
    c: {
      // RA10 (0114), ZA5 (0187): the server closes the open TTN alerts of the document.
      SELECT: ["dedupe_key", "handled_at"],
      UPDATE: ["handled_at"],
      INSERT: [
        "created_at",
        "dedupe_key",
        "details",
        "entity",
        "entity_id",
        "kind",
        "recipient_role",
        "rule",
      ],
    },
  },
};

// GH-234 (0035): the owner of the cash definers. It locks the account, order, missions and parcels it reads with UPDATE on ONE harmless column
// whose UPDATE policy has WITH CHECK (false), so it can lock them FOR SHARE but never change them (as the claim writer does on accounts).
// The four cash tables are its own; it audits (insert only) and reads the cash settings.
const CASH_WRITER: Record<string, Rights> = {
  "core.accounts": {
    c: { SELECT: ["full_name", "id", "role", "status"], UPDATE: ["updated_at"] },
  },
  "core.orders": {
    c: {
      SELECT: [
        "delivery_attempts_max", // ZA3 (0192): the order's own values
        "ended_at", // LIV-08 (0166): the live rule of a recipient link
        "id",
        "owner_account_id", // LIV-08 (0166): the owner of the order reads its receipts
        "owner_company_id",
        "payment_mode",
        "total_millimes",
        "tracking_number",
      ],
      UPDATE: ["updated_at"],
    },
  },
  // LIV-08 (0166): the receipts of a live link, by its hash
  "core.recipient_links": { c: { SELECT: ["expires_at", "order_id", "token_hash"] } },
  "core.missions": {
    c: {
      // RA14 (0118): `expires_at`, an offer past its end no longer counts in the committed cash (R304)
      SELECT: ["driver_id", "end_reason", "expires_at", "id", "kind", "order_id", "status"],
      UPDATE: ["expires_at"],
    },
  },
  "core.parcels": {
    // #437 (0097): `attempts`, a parcel with no try left does not leave (R304, R501)
    // WA5 (0202): `recover_from`, nothing is collected for a parcel nobody has
    c: {
      SELECT: ["attempts", "cod_millimes", "id", "order_id", "recover_from", "status"],
      UPDATE: ["updated_at"],
    },
  },
  "core.pricing_settings": {
    c: {
      SELECT: [
        "cash_answer_hours", // GH-466 (0124)
        "cash_ceiling_b2b_millimes",
        "cash_ceiling_b2c_millimes",
        "cash_handover_cutoff_hour",
        "cash_warn_percent",
      ],
    },
  },
  "gestion.audit_events": {
    c: { INSERT: ["action", "actor_id", "actor_role", "details", "entity", "entity_id"] },
  },
  "gestion.cash_sessions": {
    t: ["SELECT"],
    c: {
      INSERT: ["driver_id", "opened_at", "status"],
      UPDATE: [
        "closed_at",
        "count_reason",
        "counted_at",
        "counted_by",
        "counted_millimes",
        "declared_at",
        "declared_by", // WA5 (0202)
        "declared_millimes",
        "driver_agreed",
        "driver_confirmed_at",
        "driver_reason",
        "escalated_at",
        "escalated_by",
        "escalation_reason",
        "expected_at_count_millimes",
        "resolution_reason",
        "resolved_at",
        "resolved_by",
        "resolved_decision",
        "settled_without_driver", // GH-466 (0124)
        "status",
      ],
    },
  },
  "gestion.cash_entries": {
    t: ["SELECT"],
    c: {
      INSERT: [
        "collected_at",
        "collected_millimes",
        "driver_id",
        "expected_millimes",
        "kind",
        "mission_id",
        "order_id",
        "parcel_id",
        "reason",
        "segment",
        "session_id",
      ],
      // 0054: the driver's entry changes the collected amount and its reason, nothing else (a trigger refuses any other writer)
      UPDATE: ["collected_millimes", "reason"],
    },
  },
  "gestion.mission_cash_entries": { t: ["INSERT", "SELECT"] },
  "gestion.cash_receipts": {
    t: ["SELECT"],
    c: { INSERT: ["issued_at", "party", "session_id"] },
  },
  // Insert, and RA7 (0113): gestion.close_cash_alerts marks those of a settled cash session handled.
  "gestion.staff_alerts": {
    c: {
      // GH-466 (0124): `dedupe_key`, a late disagreement is not closed with its settled session
      // LIV-11 (0154): `driver_id` and `details`, the open alerts of a driver's unavailable days
      SELECT: [
        "dedupe_key",
        "details",
        "driver_id",
        "entity",
        "entity_id",
        "handled_at",
        "id",
        "kind",
      ],
      UPDATE: ["handled_at"],
      INSERT: [
        "created_at",
        "dedupe_key",
        "details",
        "driver_id",
        "entity",
        "entity_id",
        "kind",
        "recipient_role",
        "rule",
      ],
    },
  },
};

const TABLE_PRIVS = ["DELETE", "INSERT", "REFERENCES", "SELECT", "TRIGGER", "TRUNCATE", "UPDATE"];

/** The rights of one login on every table, as the database computes them (table level, then column level). */
async function rightsOf(role: string): Promise<Record<string, Required<Rights>>> {
  const tables = (
    await db.superClient.query<{ name: string; oid: number }>(
      `select n.nspname || '.' || c.relname as name, c.oid from pg_class c
         join pg_namespace n on n.oid = c.relnamespace
        where n.nspname in ('core', 'gestion') and c.relkind in ('r', 'p') order by 1`,
    )
  ).rows;
  const out: Record<string, Required<Rights>> = {};
  for (const t of tables) {
    const tableLevel = (
      await db.superClient.query<{ p: string }>(
        `select p from unnest($2::text[]) p where has_table_privilege($1, $3::oid, p) order by p`,
        [role, TABLE_PRIVS, t.oid],
      )
    ).rows.map((r) => r.p);
    const c: Cols = {};
    for (const priv of ["SELECT", "INSERT", "UPDATE"] as const) {
      if (tableLevel.includes(priv)) continue;
      const cols = (
        await db.superClient.query<{ attname: string }>(
          `select attname from pg_attribute where attrelid = $1::oid and attnum > 0 and not attisdropped
              and has_column_privilege($2, $1::oid, attname, $3) order by attname`,
          [t.oid, role, priv],
        )
      ).rows.map((r) => r.attname);
      if (cols.length > 0) c[priv] = cols;
    }
    out[t.name] = { t: tableLevel, c };
  }
  return out;
}

const roleList = async (names: string[]) =>
  (
    await db.superClient.query<{ rolname: string; members_of: string[] }>(
      `select r.rolname, coalesce(array(select g.rolname from pg_auth_members m join pg_roles g on g.oid = m.roleid
                                         where m.member = r.oid order by 1), '{}')::text[] as members_of
         from pg_roles r where r.rolname = any($1) order by 1`,
      [names],
    )
  ).rows;

describe("grant test: every table, as it is in the database", () => {
  it("has RLS on and forced, no right for PUBLIC, and exactly the expected rights for the app", async () => {
    const tables = (
      await db.superClient.query<{ name: string; oid: number; rls: boolean; force: boolean }>(
        `select n.nspname || '.' || c.relname as name, c.oid, c.relrowsecurity as rls, c.relforcerowsecurity as force
           from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where n.nspname in ('core', 'gestion') and c.relkind in ('r', 'p') order by 1`,
      )
    ).rows;
    expect(tables.map((t) => t.name).sort()).toEqual(Object.keys(EXPECTED).sort());

    const app = await rightsOf("fastgo_app");
    for (const t of tables) {
      const want = EXPECTED[t.name]!;
      if (want.rls)
        expect([t.rls, t.force], `${t.name}: RLS enabled and forced`).toEqual([true, true]);
      const grants = (
        await db.superClient.query<{ grantee: string }>(
          `select grantee from information_schema.role_table_grants where table_schema || '.' || table_name = $1`,
          [t.name],
        )
      ).rows;
      expect(
        grants.filter((g) => g.grantee === "PUBLIC"),
        `${t.name}: nothing for PUBLIC`,
      ).toEqual([]);
      expect(app[t.name]!.t, `${t.name}: table rights of fastgo_app`).toEqual(want.app);
      // Column rights: the writes are compared in full; SELECT by column only has to hide the hashes.
      const { SELECT: selectCols = [], ...writes } = app[t.name]!.c;
      expect(writes, `${t.name}: column rights of fastgo_app`).toEqual(
        Object.fromEntries(Object.entries(want.appCols ?? {}).filter(([k]) => k !== "SELECT")),
      );
      expect(
        selectCols.filter((c) => c.endsWith("_hash")),
        `${t.name}: fastgo_app cannot read a hash`,
      ).toEqual([]);

      const cols = (
        await db.superClient.query<{ attname: string; ro: boolean }>(
          `select attname, has_column_privilege('fastgo_readonly', $1::oid, attname, 'select') as ro
             from pg_attribute where attrelid = $1::oid and attnum > 0 and not attisdropped`,
          [t.oid],
        )
      ).rows;
      for (const c of cols) {
        const allowed =
          want.ro === "all" || (want.ro === "no-hash" && !c.attname.endsWith("_hash"));
        expect(c.ro, `${t.name}.${c.attname} for fastgo_readonly`).toBe(allowed);
      }
    }
  });

  it("fastgo_readonly has no write right of any kind, by table or by column", async () => {
    for (const [table, r] of Object.entries(await rightsOf("fastgo_readonly"))) {
      expect(
        r.t.filter((p) => p !== "SELECT"),
        `${table}: table rights of fastgo_readonly`,
      ).toEqual([]);
      expect(
        Object.keys(r.c).filter((p) => p !== "SELECT"),
        `${table}: column rights of fastgo_readonly`,
      ).toEqual([]);
    }
  });

  it("fastgo_worker has exactly the rights of the map, and nothing on any other table", async () => {
    const got = await rightsOf("fastgo_worker");
    for (const [table, r] of Object.entries(got)) {
      const want = WORKER[table] ?? {};
      expect({ t: r.t, c: r.c }, `${table} for fastgo_worker`).toEqual({
        t: want.t ?? [],
        c: want.c ?? {},
      });
    }
    expect(Object.keys(WORKER).filter((t) => !(t in got))).toEqual([]);
  });

  it("fastgo_public_reader (owner of the definer functions) has exactly the rights of the map", async () => {
    const got = await rightsOf("fastgo_public_reader");
    for (const [table, r] of Object.entries(got)) {
      const want = PUBLIC_READER[table] ?? {};
      expect({ t: r.t, c: r.c }, `${table} for fastgo_public_reader`).toEqual({
        t: want.t ?? [],
        c: want.c ?? {},
      });
    }
    expect(Object.keys(PUBLIC_READER).filter((t) => !(t in got))).toEqual([]);
  });

  it("GH-25: fastgo_staff_auth (owner of the second-factor definers) has exactly the rights of the map", async () => {
    const got = await rightsOf("fastgo_staff_auth");
    for (const [table, r] of Object.entries(got)) {
      const want = STAFF_AUTH[table] ?? {};
      expect({ t: r.t, c: r.c }, `${table} for fastgo_staff_auth`).toEqual({
        t: want.t ?? [],
        c: want.c ?? {},
      });
    }
    expect(Object.keys(STAFF_AUTH).filter((t) => !(t in got))).toEqual([]);
  });

  it("GH-23: fastgo_account_eraser (owner of close_account) has exactly the rights of the map", async () => {
    const got = await rightsOf("fastgo_account_eraser");
    for (const [table, r] of Object.entries(got)) {
      const want = ERASER[table] ?? {};
      expect({ t: r.t, c: r.c }, `${table} for fastgo_account_eraser`).toEqual({
        t: want.t ?? [],
        c: want.c ?? {},
      });
    }
    expect(Object.keys(ERASER).filter((t) => !(t in got))).toEqual([]);
  });

  it("GH-22: fastgo_order_writer (owner of the history and SMS definers) has exactly the rights of the map", async () => {
    const got = await rightsOf("fastgo_order_writer");
    for (const [table, r] of Object.entries(got)) {
      const want = ORDER_WRITER[table] ?? {};
      expect({ t: r.t, c: r.c }, `${table} for fastgo_order_writer`).toEqual({
        t: want.t ?? [],
        c: want.c ?? {},
      });
    }
    expect(Object.keys(ORDER_WRITER).filter((t) => !(t in got))).toEqual([]);
  });

  it("GH-24: fastgo_claim_writer (owner of the claim definers) has exactly the rights of the map", async () => {
    const got = await rightsOf("fastgo_claim_writer");
    for (const [table, r] of Object.entries(got)) {
      const want = CLAIM_WRITER[table] ?? {};
      expect({ t: r.t, c: r.c }, `${table} for fastgo_claim_writer`).toEqual({
        t: want.t ?? [],
        c: want.c ?? {},
      });
    }
    expect(Object.keys(CLAIM_WRITER).filter((t) => !(t in got))).toEqual([]);
  });

  it("GH-234: fastgo_cash_writer (owner of the cash definers) has exactly the rights of the map", async () => {
    const got = await rightsOf("fastgo_cash_writer");
    for (const [table, r] of Object.entries(got)) {
      const want = CASH_WRITER[table] ?? {};
      expect({ t: r.t, c: r.c }, `${table} for fastgo_cash_writer`).toEqual({
        t: want.t ?? [],
        c: want.c ?? {},
      });
    }
    expect(Object.keys(CASH_WRITER).filter((t) => !(t in got))).toEqual([]);
  });

  it("INV1: fastgo_invoice_writer (owner of the invoice issuer) has exactly the rights of the map", async () => {
    const got = await rightsOf("fastgo_invoice_writer");
    for (const [table, r] of Object.entries(got)) {
      const want = INVOICE_WRITER[table] ?? {};
      expect({ t: r.t, c: r.c }, `${table} for fastgo_invoice_writer`).toEqual({
        t: want.t ?? [],
        c: want.c ?? {},
      });
    }
    expect(Object.keys(INVOICE_WRITER).filter((t) => !(t in got))).toEqual([]);
  });

  it("GH-234: the migrator may SET ROLE to the cash writer but does not inherit its rights", async () => {
    const r = await db.superClient.query(
      `select pg_has_role('fastgo_migrator', 'fastgo_cash_writer', 'SET') as can_set,
              pg_has_role('fastgo_migrator', 'fastgo_cash_writer', 'USAGE') as inherits`,
    );
    expect(r.rows[0]).toEqual({ can_set: true, inherits: false });
  });

  it("GH-205: fastgo_driver_writer (owner of the driver writes) has exactly the rights of the map", async () => {
    const got = await rightsOf("fastgo_driver_writer");
    for (const [table, r] of Object.entries(got)) {
      const want = DRIVER_WRITER[table] ?? {};
      expect({ t: r.t, c: r.c }, `${table} for fastgo_driver_writer`).toEqual({
        t: want.t ?? [],
        c: want.c ?? {},
      });
    }
    expect(Object.keys(DRIVER_WRITER).filter((t) => !(t in got))).toEqual([]);
  });

  it("GH-181: fastgo_account_writer (owner of the light-account definers) has exactly the rights of the map", async () => {
    const got = await rightsOf("fastgo_account_writer");
    for (const [table, r] of Object.entries(got)) {
      const want = ACCOUNT_WRITER[table] ?? {};
      expect({ t: r.t, c: r.c }, `${table} for fastgo_account_writer`).toEqual({
        t: want.t ?? [],
        c: want.c ?? {},
      });
    }
    expect(Object.keys(ACCOUNT_WRITER).filter((t) => !(t in got))).toEqual([]);
  });

  // Review S2 of #181. Mutation: grant the update back to fastgo_public_reader and this test is red.
  it("GH-181 RV-21: fastgo_public_reader (owner of the public definers) cannot rewrite a name or an e-mail, nor read a guest scope", async () => {
    const r = await db.superClient.query(
      `select has_column_privilege('fastgo_public_reader', 'core.accounts', 'full_name', 'UPDATE') as name_,
              has_column_privilege('fastgo_public_reader', 'core.accounts', 'email', 'UPDATE') as email_,
              has_column_privilege('fastgo_public_reader', 'core.accounts', 'locale', 'UPDATE') as locale_,
              has_column_privilege('fastgo_public_reader', 'core.orders', 'idempotency_scope', 'SELECT') as scope_,
              has_column_privilege('fastgo_public_reader', 'core.orders', 'owner_account_id', 'SELECT') as owner_`,
    );
    expect(r.rows[0]).toEqual({
      name_: false,
      email_: false,
      locale_: false,
      scope_: false,
      owner_: false,
    });
  });

  it("GH-181: the migrator may SET ROLE to the account writer but does not inherit its rights", async () => {
    const r = await db.superClient.query(
      `select pg_has_role('fastgo_migrator', 'fastgo_account_writer', 'SET') as can_set,
              pg_has_role('fastgo_migrator', 'fastgo_account_writer', 'USAGE') as inherits`,
    );
    expect(r.rows[0]).toEqual({ can_set: true, inherits: false });
  });

  it("GH-205: the migrator may SET ROLE to the driver writer but does not inherit its rights", async () => {
    const r = await db.superClient.query(
      `select pg_has_role('fastgo_migrator', 'fastgo_driver_writer', 'SET') as can_set,
              pg_has_role('fastgo_migrator', 'fastgo_driver_writer', 'USAGE') as inherits`,
    );
    expect(r.rows[0]).toEqual({ can_set: true, inherits: false });
  });

  it("app, worker and readonly belong to no role; no login has a dangerous attribute", async () => {
    const members = await roleList(["fastgo_app", "fastgo_worker", "fastgo_readonly"]);
    expect(members).toEqual([
      { rolname: "fastgo_app", members_of: [] },
      { rolname: "fastgo_readonly", members_of: [] },
      { rolname: "fastgo_worker", members_of: [] },
    ]);
    const attrs = (
      await db.superClient.query(
        `select rolname, rolsuper, rolcreaterole, rolcreatedb, rolbypassrls, rolreplication, rolcanlogin
           from pg_roles where rolname like 'fastgo\\_%' order by 1`,
      )
    ).rows;
    const safe = {
      rolsuper: false,
      rolcreaterole: false,
      rolcreatedb: false,
      rolbypassrls: false,
      rolreplication: false,
    };
    expect(attrs).toEqual([
      { rolname: "fastgo_account_eraser", rolcanlogin: false, ...safe },
      { rolname: "fastgo_account_writer", rolcanlogin: false, ...safe },
      { rolname: "fastgo_app", rolcanlogin: true, ...safe },
      { rolname: "fastgo_cash_writer", rolcanlogin: false, ...safe },
      { rolname: "fastgo_claim_writer", rolcanlogin: false, ...safe },
      { rolname: "fastgo_driver_writer", rolcanlogin: false, ...safe },
      { rolname: "fastgo_invoice_writer", rolcanlogin: false, ...safe },
      { rolname: "fastgo_migrator", rolcanlogin: true, ...safe },
      { rolname: "fastgo_order_writer", rolcanlogin: false, ...safe },
      { rolname: "fastgo_public_reader", rolcanlogin: false, ...safe },
      { rolname: "fastgo_readonly", rolcanlogin: true, ...safe },
      { rolname: "fastgo_staff_auth", rolcanlogin: false, ...safe },
      { rolname: "fastgo_worker", rolcanlogin: true, ...safe },
    ]);
  });

  it("the migrator may SET ROLE to the public reader but does not inherit its rights", async () => {
    const r = await db.superClient.query(
      `select pg_has_role('fastgo_migrator', 'fastgo_public_reader', 'SET') as can_set,
              pg_has_role('fastgo_migrator', 'fastgo_public_reader', 'USAGE') as inherits`,
    );
    expect(r.rows[0]).toEqual({ can_set: true, inherits: false });
  });

  it("GH-23: the migrator may SET ROLE to the eraser but does not inherit its rights", async () => {
    const r = await db.superClient.query(
      `select pg_has_role('fastgo_migrator', 'fastgo_account_eraser', 'SET') as can_set,
              pg_has_role('fastgo_migrator', 'fastgo_account_eraser', 'USAGE') as inherits`,
    );
    expect(r.rows[0]).toEqual({ can_set: true, inherits: false });
  });

  it("GH-25: the migrator may SET ROLE to the second-factor owner but does not inherit its rights", async () => {
    const r = await db.superClient.query(
      `select pg_has_role('fastgo_migrator', 'fastgo_staff_auth', 'SET') as can_set,
              pg_has_role('fastgo_migrator', 'fastgo_staff_auth', 'USAGE') as inherits`,
    );
    expect(r.rows[0]).toEqual({ can_set: true, inherits: false });
  });

  it("GH-24: the migrator may SET ROLE to the claim writer but does not inherit its rights", async () => {
    const r = await db.superClient.query(
      `select pg_has_role('fastgo_migrator', 'fastgo_claim_writer', 'SET') as can_set,
              pg_has_role('fastgo_migrator', 'fastgo_claim_writer', 'USAGE') as inherits`,
    );
    expect(r.rows[0]).toEqual({ can_set: true, inherits: false });
  });

  it("GH-22: the migrator may SET ROLE to the order writer but does not inherit its rights", async () => {
    const r = await db.superClient.query(
      `select pg_has_role('fastgo_migrator', 'fastgo_order_writer', 'SET') as can_set,
              pg_has_role('fastgo_migrator', 'fastgo_order_writer', 'USAGE') as inherits`,
    );
    expect(r.rows[0]).toEqual({ can_set: true, inherits: false });
  });

  it("only the migrator owns tables", async () => {
    const owners = (
      await db.superClient.query<{ owner: string }>(
        `select distinct pg_get_userbyid(c.relowner) as owner from pg_class c
           join pg_namespace n on n.oid = c.relnamespace where n.nspname in ('core', 'gestion') and c.relkind = 'r'`,
      )
    ).rows;
    expect(owners).toEqual([{ owner: "fastgo_migrator" }]);
  });

  it("the migration helpers (protect, reference, hide_hashes_from_app) are not executable by the app", async () => {
    const r = await db.superClient.query(
      `select p.proname, has_function_privilege('fastgo_app', p.oid, 'execute') as app,
              has_function_privilege('fastgo_worker', p.oid, 'execute') as worker
         from pg_proc p where p.pronamespace = 'core'::regnamespace
          and p.proname in ('protect', 'reference', 'hide_hashes_from_app') order by 1`,
    );
    expect(r.rows).toEqual([
      { proname: "hide_hashes_from_app", app: false, worker: false },
      { proname: "protect", app: false, worker: false },
      { proname: "reference", app: false, worker: false },
    ]);
  });
});

describe("core.zone_at (R201): only the app calls it", () => {
  it("fastgo_app may execute it; fastgo_readonly, fastgo_worker and PUBLIC may not", async () => {
    const r = await db.superClient.query(
      `select has_function_privilege('fastgo_app', p.oid, 'execute') as app,
              has_function_privilege('fastgo_readonly', p.oid, 'execute') as ro,
              has_function_privilege('fastgo_worker', p.oid, 'execute') as worker,
              has_function_privilege('fastgo_public_reader', p.oid, 'execute') as public_reader,
              coalesce((select bool_or(a.grantee = 0) from aclexplode(p.proacl) a), false) as public_grant
         from pg_proc p where p.oid = 'core.zone_at(double precision, double precision)'::regprocedure`,
    );
    expect(r.rows).toEqual([
      { app: true, ro: false, worker: false, public_reader: false, public_grant: false },
    ]);
  });
});

describe("accounts: column rights of fastgo_app", () => {
  it("cannot read a *_hash column, and can change only name, language and e-mail", async () => {
    const app = open(db.url("fastgo_app"));
    await db.superClient.query(
      "insert into core.accounts (id, kind, role, full_name) values ($1, 'customer', 'individual', 'Test') on conflict do nothing",
      [USER],
    );
    const me: Actor = { userId: USER, accountId: USER, role: "individual" };
    await expectDbError(
      app.withActor(me, (tx) => tx.execute(sql`select password_hash from core.accounts`)),
      /permission denied/,
    );
    await expectDbError(
      app.withActor(me, (tx) =>
        tx.execute(sql`update core.accounts set role = 'admin' where id = ${USER}`),
      ),
      /permission denied/,
    );
    await app.withActor(me, (tx) =>
      tx.execute(sql`update core.accounts set full_name = 'Nouveau' where id = ${USER}`),
    );
    const rows = await db.superClient.query("select full_name from core.accounts where id = $1", [
      USER,
    ]);
    expect(rows.rows[0].full_name).toBe("Nouveau");
  });
});

describe("audit_events is append-only", () => {
  const event = (actor: Actor) => (tx: Tx) =>
    tx.execute(
      sql`insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id)
          values (${actor.userId}, ${actor.role}, 'order.cancel', 'order', 'x')`,
    );
  const all = (tx: Tx) => tx.execute(sql`select * from gestion.audit_events`);

  it("anyone may add an event as themselves; only management and admin read them", async () => {
    const app = open(db.url("fastgo_app"));
    await app.withActor(staff("agent"), event(staff("agent")));
    await app.withActor(staff("admin"), event(staff("admin")));
    expect((await app.withActor(staff("agent"), all)).rows).toHaveLength(0);
    expect((await app.withActor(staff("management"), all)).rows).toHaveLength(2);
  });

  it("refuses an event written in the name of someone else", async () => {
    const app = open(db.url("fastgo_app"));
    await expectDbError(
      app.withActor(staff("agent"), (tx) =>
        tx.execute(sql`insert into gestion.audit_events (actor_id, action, entity)
                       values ('00000000-0000-4000-8000-0000000000bb', 'a', 'b')`),
      ),
      /row-level security/,
    );
  });

  it("refuses an event that claims another role than the actor's", async () => {
    const app = open(db.url("fastgo_app"));
    await expectDbError(
      app.withActor(staff("agent"), (tx) =>
        tx.execute(sql`insert into gestion.audit_events (actor_id, actor_role, action, entity)
                       values (${USER}, 'admin', 'a', 'b')`),
      ),
      /row-level security/,
    );
  });

  it("refuses UPDATE, DELETE and TRUNCATE for the app, and even for a superuser (trigger)", async () => {
    const app = open(db.url("fastgo_app"));
    await expectDbError(
      app.withActor(staff("admin"), (tx) =>
        tx.execute(sql`update gestion.audit_events set action = 'x'`),
      ),
      /permission denied/,
    );
    await expectDbError(
      app.withActor(staff("admin"), (tx) => tx.execute(sql`delete from gestion.audit_events`)),
      /permission denied/,
    );
    const su = db.superClient;
    await expect(su.query("update gestion.audit_events set action = 'x'")).rejects.toThrow(
      /append-only/,
    );
    await expect(su.query("delete from gestion.audit_events")).rejects.toThrow(/append-only/);
    // ADM1 (0080): the chain references the log, so PostgreSQL refuses a plain TRUNCATE before any trigger; CASCADE gets to the triggers,
    // and the log's own still refuses with that of the chain off.
    await expect(su.query("truncate gestion.audit_events")).rejects.toThrow(/foreign key/);
    await su.query("begin");
    try {
      await su.query("alter table gestion.audit_seals disable trigger audit_seals_no_truncate");
      await expect(su.query("truncate gestion.audit_events cascade")).rejects.toThrow(
        /audit_events is append-only/,
      );
    } finally {
      await su.query("rollback");
    }
  });

  it("the worker may add an event for the system, not for a person", async () => {
    const w = new pg.Client({ connectionString: db.url("fastgo_worker") });
    await w.connect();
    try {
      await w.query(
        "insert into gestion.audit_events (action, entity) values ('purge', 'idempotency_keys')",
      );
      await expect(
        w.query(
          "insert into gestion.audit_events (actor_id, action, entity) values (gen_random_uuid(), 'a', 'b')",
        ),
      ).rejects.toThrow(/row-level security/);
    } finally {
      await w.end();
    }
  });
});
