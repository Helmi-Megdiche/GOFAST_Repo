import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { Db, tables } from "../db/index.ts";
import type { Actor } from "../http/session.ts";
import { expectDbError, seedMerchants, startTestDb, type TestDb } from "./harness.ts";

let db: TestDb;
let ids: Awaited<ReturnType<typeof seedMerchants>>;
const opened: Db[] = [];
const open = (url: string) => {
  const d = new Db(url, 2);
  opened.push(d);
  return d;
};
const merchant = (user: string, company: string): Actor => ({
  userId: user,
  accountId: company,
  role: "merchant",
});

const staffId = randomUUID();
const staff = (role: Actor["role"]): Actor => ({ userId: staffId, accountId: staffId, role });
const recipientA = randomUUID();
const recipientB = randomUUID();
const orderA = randomUUID();
const orderB = randomUUID();
const parcelA = randomUUID();

const q = (text: string, values: unknown[] = []) => db.superClient.query(text, values);

beforeAll(async () => {
  db = await startTestDb();
  ids = await seedMerchants(db);
  await q(
    "insert into core.accounts (id, kind, role, full_name) values ($1, 'staff', 'agent', 'Agent Test')",
    [staffId],
  );
  await q(
    `insert into core.recipients (id, owner_company_id, name, phone_e164, address_id) values
       ($1, $2, 'Destinataire Test A', '+21620000011', null), ($3, $4, 'Destinataire Test B', '+21620000012', null)`,
    [recipientA, ids.companyA, recipientB, ids.companyB],
  );
  const order = (
    id: string,
    company: string,
    address: string,
    recipient: string,
    tracking: string,
  ) =>
    q(
      `insert into core.orders (id, tracking_number, owner_company_id, service, payment_mode, freight_payer,
                                total_millimes, pickup_address_id, recipient_id)
       values ($1, $5, $2, 'standard', 'cashPickup', 'sender', 48500, $3, $4)`,
      [id, company, address, recipient, tracking],
    );
  await order(orderA, ids.companyA, ids.addressA, recipientA, "FG-AAAA-0001");
  await order(orderB, ids.companyB, ids.addressB, recipientB, "FG-BBBB-0002");
  await q(
    `insert into core.parcels (id, order_id, size, weight_declared_g, proof_level)
     values ($1, $2, 'small', 800, 'codeOrPhotoWithPosition')`,
    [parcelA, orderA],
  );
});

afterAll(async () => {
  await Promise.all(opened.map((d) => d.close()));
  await db?.stop();
});

describe("CHECK enums match packages/contract/schemas/common.yaml", () => {
  const common = parse(
    readFileSync(
      new URL("../../../../packages/contract/schemas/common.yaml", import.meta.url),
      "utf8",
    ),
  ) as Record<string, { enum: string[] }>;
  const cases: Array<[string, string, string]> = [
    ["core.orders", "status", "OrderStatus"],
    ["core.orders", "service", "ServiceCode"],
    ["core.orders", "payment_mode", "PaymentMode"],
    ["core.orders", "freight_payer", "FreightPayer"],
    ["core.parcels", "status", "ParcelStatus"],
    ["core.parcels", "size", "ParcelTypeCode"],
  ];
  it.each(cases)("%s.%s = %s", async (table, column, schema) => {
    const r = await db.superClient.query<{ def: string }>(
      `select pg_get_constraintdef(oid) as def from pg_constraint
        where contype = 'c' and conrelid = $1::regclass`,
      [table],
    );
    const def = r.rows.map((x) => x.def).find((d) => d.includes(`${column} = ANY`));
    expect(def, `a CHECK on ${table}.${column}`).toBeDefined();
    const values = [...def!.matchAll(/'([^']+)'::text/g)].map((m) => m[1]!);
    expect(values.sort()).toEqual([...common[schema]!.enum].sort());
  });
});

describe("orders: a merchant sees their own and cannot point at another tenant's rows", () => {
  it("reads only their own order, parcel and history", async () => {
    const app = open(db.url("fastgo_app"));
    const seen = await app.withActor(merchant(ids.userA, ids.companyA), (tx) =>
      tx.execute(
        sql`select tracking_number, (select count(*) from core.parcels) as parcels from core.orders`,
      ),
    );
    expect(seen.rows).toEqual([{ tracking_number: "FG-AAAA-0001", parcels: "1" }]);
  });

  it("refuses an order whose pickup address belongs to another company", async () => {
    const app = open(db.url("fastgo_app"));
    await expectDbError(
      app.withActor(merchant(ids.userA, ids.companyA), (tx) =>
        tx.execute(sql`insert into core.orders (tracking_number, owner_company_id, created_by, service, payment_mode,
                         freight_payer, total_millimes, pickup_address_id, recipient_id)
                       values ('FG-AAAA-0003', ${ids.companyA}, ${ids.userA}, 'standard', 'cashPickup', 'sender', 0,
                               ${ids.addressB}, ${recipientA})`),
      ),
      /foreign key/,
    );
  });

  it("refuses a negative amount and a malformed tracking number", async () => {
    await expect(
      q(
        `insert into core.orders (tracking_number, owner_company_id, service, payment_mode, freight_payer,
                total_millimes, pickup_address_id, recipient_id)
         values ('FG-AAAA-0004', $1, 'standard', 'cashPickup', 'sender', -1, $2, $3)`,
        [ids.companyA, ids.addressA, recipientA],
      ),
    ).rejects.toThrow(/total_millimes/);
    await expect(
      q(
        `insert into core.orders (tracking_number, owner_company_id, service, payment_mode, freight_payer,
                total_millimes, pickup_address_id, recipient_id)
         values ('fg-1', $1, 'standard', 'cashPickup', 'sender', 0, $2, $3)`,
        [ids.companyA, ids.addressA, recipientA],
      ),
    ).rejects.toThrow(/tracking_number/);
  });
});

describe("T30: an internal ticket note is never visible to the customer", () => {
  it("the customer reads the public message only; the agent reads both", async () => {
    const app = open(db.url("fastgo_app"));
    const me = merchant(ids.userA, ids.companyA);
    // GH-24 B1 (0031): the app login writes neither table any more (the client goes through core.create_claim, the staff side through
    // its own definers with #44), so the superuser writes the two rows here; this test is about who READS them.
    const ticket = (
      await db.superClient.query(
        `insert into core.tickets (order_id, opened_by, category) values ($1, $2, 'delay') returning id`,
        [orderA, ids.userA],
      )
    ).rows[0].id as string;
    await db.superClient.query(
      `insert into core.ticket_messages (ticket_id, author_id, body, author_kind) values ($1, $2, 'Mon colis est en retard', 'client')`,
      [ticket, ids.userA],
    );
    await db.superClient.query(
      `insert into core.ticket_messages (ticket_id, author_id, body, is_internal, author_kind) values ($1, $2, 'Chauffeur contacté', true, 'staff')`,
      [ticket, staffId],
    );
    const mine = await app.withActor(me, (tx) =>
      tx.execute(sql`select body from core.ticket_messages`),
    );
    expect(mine.rows).toEqual([{ body: "Mon colis est en retard" }]);
    const theirs = await app.withActor(staff("agent"), (tx) =>
      tx.execute(sql`select body from core.ticket_messages`),
    );
    expect(theirs.rows).toHaveLength(2);
    // The other merchant sees neither the ticket nor its messages.
    const other = await app.withActor(merchant(ids.userB, ids.companyB), (tx) =>
      tx.execute(
        sql`select (select count(*) from core.tickets) as t, (select count(*) from core.ticket_messages) as m`,
      ),
    );
    expect(other.rows).toEqual([{ t: "0", m: "0" }]);
    // The customer cannot write an internal note either: since GH-24 the app has no INSERT on the table at all (42501).
    await expectDbError(
      app.withActor(me, (tx) =>
        tx.execute(sql`insert into core.ticket_messages (ticket_id, author_id, body, is_internal)
                       values (${ticket}, ${ids.userA}, 'note', true)`),
      ),
      /permission denied/,
    );
  });
});

describe("status_events: append-only, the worker may only empty the position (D9)", () => {
  const eventId = randomUUID();
  it("the app can no longer add an event (GH-26 S4: only the definers write the history), and cannot change or delete one", async () => {
    // the row is written by the owner, as a definer would; the later tests read it
    await q(
      `insert into core.status_events (event_id, order_id, subject_type, subject_id, from_status, to_status, actor_id, location)
       values ($1, $2, 'order', $2, 'received', 'confirmed', $3, 'SRID=4326;POINT(10.18 36.8)')`,
      [eventId, orderA, staffId],
    );
    const app = open(db.url("fastgo_app"));
    await expectDbError(
      app.withActor(staff("agent"), (tx) =>
        tx.execute(sql`insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id)
                       values (${orderA}, 'order', ${orderA}, 'received', 'confirmed', ${staffId})`),
      ),
      /permission denied/,
    );
    await expectDbError(
      app.withActor(staff("admin"), (tx) =>
        tx.execute(sql`update core.status_events set to_status = 'x'`),
      ),
      /permission denied/,
    );
    await expectDbError(
      app.withActor(staff("admin"), (tx) => tx.execute(sql`delete from core.status_events`)),
      /permission denied/,
    );
  });
  it("the same event_id is stored once", async () => {
    await expect(
      q(
        `insert into core.status_events (event_id, order_id, subject_type, subject_id, to_status)
         values ($1, $2, 'order', $2, 'confirmed')`,
        [eventId, orderA],
      ),
    ).rejects.toThrow(/event_id/);
  });
  it("the worker empties the location and nothing else; a superuser cannot change a row", async () => {
    const w = new pg.Client({ connectionString: db.url("fastgo_worker") });
    await w.connect();
    try {
      await expect(w.query("update core.status_events set to_status = 'x'")).rejects.toThrow(
        /permission denied/,
      );
      await w.query("update core.status_events set location = null");
      const row = (
        await q("select to_status, location from core.status_events where event_id = $1", [eventId])
      ).rows[0];
      expect(row).toEqual({ to_status: "confirmed", location: null });
    } finally {
      await w.end();
    }
    await expect(q("update core.status_events set to_status = 'x'")).rejects.toThrow(/append-only/);
    await expect(q("delete from core.status_events")).rejects.toThrow(/append-only/);
    await expect(q("truncate core.status_events")).rejects.toThrow(/append-only/);
  });
});

describe("hashes of codes and links are not readable by the app", () => {
  it("refuses SELECT of code_hash and token_hash, allows the other columns", async () => {
    await q(
      `insert into core.delivery_codes (parcel_id, code_hash, expires_at) values ($1, 'hmac-test', now() + interval '1 day')`,
      [parcelA],
    );
    await q(
      `insert into core.recipient_links (order_id, token_hash, expires_at) values ($1, 'token-test', now() + interval '1 day')`,
      [orderA],
    );
    const app = open(db.url("fastgo_app"));
    const me = staff("agent");
    await expectDbError(
      app.withActor(me, (tx) => tx.execute(sql`select code_hash from core.delivery_codes`)),
      /permission denied/,
    );
    await expectDbError(
      app.withActor(me, (tx) => tx.execute(sql`select token_hash from core.recipient_links`)),
      /permission denied/,
    );
    const ok = await app.withActor(me, (tx) =>
      tx.execute(sql`select failed_attempts from core.delivery_codes`),
    );
    expect(ok.rows).toEqual([{ failed_attempts: 0 }]);
  });
});

describe("definer functions", () => {
  const app = () => open(db.url("fastgo_app"));
  const nobody: Actor = { userId: "", accountId: "", role: "individual" };

  it("are owned by fastgo_public_reader, with a fixed search_path, and only fastgo_app may call them", async () => {
    const r = await q(
      `select p.proname, pg_get_userbyid(p.proowner) as owner, p.prosecdef, p.proconfig::text as cfg,
              has_function_privilege('fastgo_app', p.oid, 'execute') as app,
              has_function_privilege('fastgo_readonly', p.oid, 'execute') as ro,
              has_function_privilege('fastgo_worker', p.oid, 'execute') as worker
         from pg_proc p where p.pronamespace = 'core'::regnamespace and p.prosecdef order by 1`,
    );
    expect(r.rows.map((x) => x.proname)).toEqual([
      "accept_driver_application", // GH-62 (0121)
      "accept_mission",
      "accept_staff_invitation", // ADM5 (0089): owned by fastgo_staff_auth, called by the app
      "accept_team_invitation", // SEC2 (0214): the team invitations, owned by fastgo_account_writer
      "account_credit_check", // MER3 (0074): R211, the credit stop of the order path, owned by fastgo_invoice_writer
      "account_for_login",
      "account_is_active", // 0103 (#213): the worker asks before it sends an e-mail code, owned by fastgo_account_writer
      "accounts_release_claims", // BOR3 (0091), #420: a trigger
      "add_driver_application_file", // GH-62 (0121)
      "add_mileage", // GES-07 (0149)
      "add_order_note", // ZB7 (0186)
      "address_book_backfill",
      "agent_validation_json", // RA2 (0111): internal
      "answer_weight_price", // RA9 (0126): the merchant's answer
      "api_keys_of", // XA3 (0152)
      "app_customer_account", // APP-01 (0158): the app sign-in's one write, owned by fastgo_account_writer, called by the app
      "app_money_company_id", // GH-600 (0173): the company whose money the caller reads, owned by fastgo_account_writer
      "approve_campaign", // BO-18 (0172)
      "approve_contract", // MER1 (0068): R104, the contract definers, owned by fastgo_invoice_writer, called by the app
      "approve_merchant_quote", // GES-10 (0179)
      "approve_price_list", // ADM2 (0083): the price grid definers, the same owner
      "approve_promo_code", // CMD-10 (0131)
      "approve_role_change", // ADM5 (0089): owned by fastgo_staff_auth, called by the app
      "assert_order_actor",
      "assign_mission", // GH-26 (0028): the staff definers of dispatch and incidents, owned by fastgo_order_writer
      "attach_claim_files", // GH-413 (0110): internal, the writers of a message call it
      "auto_confirm_order",
      "auto_dispatch_pause", // ZA6 (0189): the pause, called by the app
      "auto_dispatch_pause_audit", // ZA6 (0189): internal
      "auto_dispatch_plan", // ZA6 (0189): internal
      "auto_dispatch_state", // BO-15 (0132): internal, the one rule of automatic dispatch
      "callable_missions", // SUI-08 (0206)
      "campaign_claim", // BO-18 (0172)
      "campaign_counts", // BO-18 (0172)
      "campaign_done", // BO-18 (0172)
      "campaign_opt_out", // BO-18 (0172)
      "campaign_reach", // BO-18 (0172)
      "campaigns_prepare", // BO-18 (0172)
      "can_reset_password",
      "cancel_driver_registration", // ZB3 (0185), as the six others of the end of a driver
      "cancel_order",
      "cancel_team_invitation", // SEC2 (0214)
      "cash_weight_price_moved", // R208 (0129): a trigger function
      "change_driver_pin", // LIV-01 (0197): the driver's own, owned by fastgo_driver_writer
      "claim_actor",
      "claim_assignees", // BO-12 (0088)
      "claim_attachment_file", // GH-413 (0110), as claim_attachments and the two helpers
      "claim_attachments",
      "claim_customer", // BO-12 (0088)
      "claim_customer_name", // BO-12 (0088)
      "claim_for_update",
      "claim_light_account",
      "claim_light_account_google", // GH-212 (0042): the Google claim of a light account, owned by fastgo_account_writer
      "claim_order", // BOR3 (0091)
      "claim_proof_file", // BOR3 (0091)
      "claim_proofs", // BOR3 (0091)
      "claim_queue", // BO-12 (0088)
      "claim_reader", // BO-12 (0088)
      "claim_report_facts", // R801 (0128): the dates a damage or a loss is reported against, owned by fastgo_order_writer
      "claim_staff_lock", // BO-12 (0088)
      "claim_staff_view", // BO-12 (0088)
      "close_account",
      "close_driver", // ZB3 (0185)
      "close_empty_delivery", // #436 (0097): internal, ends a delivery mission with nothing left
      "close_former_member", // QH2 (0174): owned by fastgo_account_writer, called by the app
      "close_merchant_quote", // GES-10 (0179)
      "close_unreachable_driver", // WA5 (0202)
      "company_has_approved_contract", // MER1 (0068): the R104 question of the order path
      "company_team_invitations", // SEC2 (0214)
      "confirm_order",
      "contact_file_verdict", // GH-413 (0110)
      "contact_order_id",
      "contract_actor", // MER1 (0068): internal, the stored role of the caller
      "contract_merchant_quote", // GES-10 (0179)
      "create_account",
      "create_api_key", // XA3 (0152)
      "create_campaign", // BO-18 (0172)
      "create_claim",
      "create_claim_staff", // BO-12 (0088)
      "create_claim_upload", // GH-413 (0110)
      "create_contact_request",
      "create_contract", // MER1 (0068)
      "create_customer", // BOR7 (0095): owned by fastgo_account_writer, called by the app
      "create_document", // GES-02 (0133)
      "create_driver", // RA1 (0106): the driver definers below are owned by fastgo_driver_writer
      "create_google_account",
      "create_merchant_quote", // GES-10 (0179)
      "create_mission_photo", // GH-230 (0036): the failure photo definers, owned by fastgo_driver_writer
      "create_price_list", // ADM2 (0083)
      "create_promo_code", // CMD-10 (0131)
      "create_staff_user", // ADM5 (0089): owned by fastgo_staff_auth, called by the app
      "create_ticket_template", // BO-12 (0088)
      "create_webhook", // XA4 (0156)
      "create_zone", // ADM6 (0084): the zones admin, owned by fastgo_order_writer
      "credit_balance", // MER3 (0074): the outstanding balance of a company
      "customer_person", // BOR7 (0095): owned by fastgo_account_writer
      "customer_record_counts", // BOR7 (0095): the customer records, owned by fastgo_invoice_writer
      "customer_records",
      "customer_suspension", // BOR8 (0101): owned by fastgo_account_writer
      "customers_report", // XB4 (0150): as delays_report
      "dashboard", // GH-26 (0038): the staff dashboard, owned by fastgo_order_writer
      "decide_pickup_fee", // BOR5 (0094)
      "declare_loss",
      "delays_report", // XB3 (0139): BO-17, owned by fastgo_order_writer, called by the app; it checks the role
      "delete_push_subscription", // CLX6 (0135): the browsers of a private customer, owned by fastgo_order_writer
      "delete_webhook", // XA4 (0156)
      "delivery_code_targets",
      "delivery_message_live", // ESP-07 (0157): the trigger of core.delivery_messages
      "delivery_ready_parcels", // R501 R503 (0097)
      "delivery_validatable", // RA2 (0111): internal
      "dispatch_actor", // GH-293 (0046): the dispatch reads, owned by fastgo_order_writer; the actor check and the waiting set are internal
      "dispatch_choices", // BO-15 (0132): the app's read of the choices
      "dispatch_counts",
      "dispatch_drivers",
      "dispatch_map", // BOR1 (0081): the live map, owned by fastgo_order_writer
      "dispatch_offer_order", // BO-15 (0132): the worker only
      "dispatch_offers", // BOR6 (0099)
      "dispatch_offers_due", // BO-15 (0132): the worker only
      "dispatch_queue",
      "dispatch_ranked", // GH-296 (0048): internal, the ranking of the drivers, owned by fastgo_order_writer
      "dispatch_waiting",
      "dispatch_zones", // BOR1 (0081): the outlines behind the map
      "document_claim_files", // GES-02 (0191)
      "document_links", // GES-02 (0133)
      "document_opened", // GES-02 (0133)
      "document_paper_of", // GES-02 (0133)
      "document_papers", // GES-02 (0133)
      "document_proofs", // GES-02 (0133)
      "document_upload_key", // GES-02 (0133)
      "document_uploads", // GES-02 (0133)
      "driver_access_check", // ZB3 (0185)
      "driver_account_exists", // GH-290 (0044): staff read, owned by fastgo_order_writer
      "driver_application_documents", // GH-62 (0121)
      "driver_application_file", // GH-62 (0121)
      "driver_application_rows", // GH-62 (0121)
      "driver_block_reasons", // GH-290 (0044): internal, owned by fastgo_order_writer
      "driver_create_account",
      "driver_device_active",
      "driver_device_hint",
      "driver_devices_driver_check",
      "driver_duty_track", // GH-293 (0046): the trigger that keeps the duty periods, owned by fastgo_driver_writer, called by nobody
      "driver_enrol",
      "driver_enrol", // the form with a platform
      "driver_history", // LIV-11 (0154)
      "driver_history_day", // LIV-11 (0154)
      "driver_last_position", // BOR1 (0081): internal, the one place that says where a position comes from
      "driver_list_rows",
      "driver_listed", // RB4 (0119): internal, owned by fastgo_driver_writer, called by the two driver-page reads
      "driver_me",
      "driver_mission_items",
      "driver_missions",
      "driver_on_the_way", // SUI-06 (0151): internal, owned by fastgo_order_writer, as the two that call it
      "driver_performance", // RB4 (0119): DR19, owned by fastgo_order_writer, called by the app; it checks the role
      "driver_pin_hash", // LIV-01 (0197): the hash the API verifies, the caller's own
      "driver_planning", // LIV-11 (0154)
      "driver_planning_days", // LIV-11 (0154): internal
      "driver_position_live", // BOR1 (0081): the trigger of core.driver_duty, writes driver.position
      "driver_proof_alert", // GH-230 (0050): R404, internal, owned by fastgo_driver_writer
      "driver_ratings", // ESP-07 (0145): DR19, owned by fastgo_order_writer, called by the app; it checks the role
      "driver_register_device",
      "driver_registration_open",
      "driver_registration_wrong_code",
      "driver_renewals_total", // RB4 (0119): owned by fastgo_driver_writer, called by the app
      "driver_sign_in_row",
      "driver_work_open", // ZB3 (0185): internal, owned by fastgo_order_writer
      "drivers_report", // XB3 (0139): as delays_report
      "drop_push_subscription", // CLX6 (0135): the worker only
      "edit_order", // BO-04 DR06 (0059): the whole write of an edit, owned by fastgo_order_writer, called by the app; it re-checks role, state and missions
      "email_contact_receipt_payload", // FE-06 (0164): the receipt of a contact request, read by the worker
      "email_held_alert", // CLX4 (0159): the worker only
      "email_order_payload", // CLX1 (0082): the confirmation e-mail, read by the worker
      "end_company_invitations", // SEC2 (0214), R105: a trigger of the account's close
      "end_driver_access", // WA5 (0202)
      "equipment_rows", // GES-07 (0149)
      "erase_chat_messages", // ESP-07 (0157, R105): a trigger of the account's close
      "erase_customer_documents", // GES-02 (0133)
      "erase_masked_calls", // SUI-08 (0206, R105): a trigger of the account's close
      "erase_order_notes", // ZB7 (0186, R105): a trigger of the account's close
      "erase_rating_comments", // ESP-07 (0145, R105): a trigger of the account's close
      "expected_at", // SUI-01 (0210): the time after a failed delivery, read with promised_at
      "expected_from", // SUI-01 (0211): the start of its window
      "expire_claim_uploads", // GH-413 (0110): the unsent uploads, as expire_proof_files
      "expire_documents", // GES-02 (0133)
      "expire_driver_applications", // GH-62 (0121)
      "expire_proof_files", // CLX8 (0104): the erasure of old proof images, owned by fastgo_account_eraser, called by the worker
      "failed_pickups", // BOR5 (0094)
      "find_customer",
      "finish_file_erasure", // CLX8 (0104): the same
      "fleet_expense", // GES-07 (0149)
      "fleet_expense_list", // GES-07 (0149)
      "google_account",
      "guest_order_owner",
      "hand_back_parcel", // INV4 (0069): the hand-back of a returning parcel, owned by fastgo_order_writer
      "has_password", // SEC4 (0218): yes or no, the caller's own
      "history_months", // LIV-11 (0154): internal
      "hold_order", // RA6 (0112): R209, owned by fastgo_order_writer
      "invite_member", // MER6 (0076): the team definers, owned by fastgo_account_writer
      "journal_phone_order",
      "judge_drivers", // BO-15 (0132): internal
      "keep_landmark_mark", // SUI-03 (0175): the trigger function
      "keep_nobody", // BO-15 (0132): internal
      "light_account_for_order",
      "link_google",
      "live_alert_enqueue", // LIVE2 (0064): the trigger of gestion.staff_alerts, writes alert.created
      "live_alert_update_enqueue", // RA7 (0113): the same table, writes alert.updated
      "live_claim_enqueue", // BO-12 (0188): the trigger of the claims, writes claim.changed
      "live_dispatch_pause_enqueue", // ZA6 (0189): the trigger of the pauses, writes dispatch.pause
      "live_parcel_unchanged", // RA2 (0111): internal, called by the two definers of RA2
      "live_status_enqueue", // LIVE2 (0064): the trigger of core.status_events, writes the live state events
      "lock_assign",
      "lock_driver", // ZB3 (0185): internal
      "lock_loss",
      "lock_mission",
      "lock_order",
      "lock_parcel",
      "lock_reschedule",
      "login_account",
      "loss_json",
      "maintenance_due_total", // GES-07 (0149)
      "maintenance_rows", // GES-07 (0149)
      "make_delivery_codes",
      "map_stop", // BOR1 (0081): internal, one end of a ride
      "mark_phone_verified",
      "mark_signed_up", // R105 GH-214 (0123)
      "merchant_quote_audit", // GES-10 (0179)
      "mileage_list", // GES-07 (0149)
      "mint_recipient_link", // GH-38 (0053): the tracking SMS worker writes the link, owned by fastgo_order_writer
      "mission_arrived",
      "mission_cash_recorded_elsewhere", // R607 (0097): owned by fastgo_cash_writer, for the driver reads
      "mission_chat", // ESP-07 (0157): the driver's side of the chat, fastgo_order_writer
      "mission_delivery_failed", // GH-230 (0049)
      "mission_live_driver", // LIVE3 (0061): the trigger of core.missions, writes the driver's live event
      "mission_picked_up",
      "mission_pickup_failed",
      "mission_rounds", // BO-15 A07 (0138): the ordered rounds
      "move_parcel",
      "move_parcel_apply", // GH-38 SUI-04 (0058): the shared SQL of the staff return and the R503 return, internal
      "name_customer_from_order", // APP-01 (0158): the first order names a nameless private account, fastgo_account_writer
      "new_account_facts", // SEC3 (0215): R104, what the order path knows of an account that is not known yet, owned by fastgo_order_writer
      "offer_consents_record", // BO-18 (0195): the trigger of core.accounts, owned by fastgo_account_writer
      "offer_due", // BO-15 (0132): internal
      "offer_next_driver", // BO-15 (0132): internal, the offer the server makes
      "open_driver_registration",
      "order_chat", // ESP-07 (0157): the customer's side
      "order_driver", // SUI-06 (0151)
      "order_event_actors",
      "order_freight_recorded", // LIV-08 (0166): owned by fastgo_cash_writer, for core.recipient_link_view
      "order_note_list", // ZB7 (0186)
      "order_phone_account",
      "order_proof_file", // BOR3 (0091)
      "order_proof_rows", // BOR3 (0091)
      "order_proofs", // SUI-05 (0085): the sender reads the accepted proofs, owned by fastgo_order_writer
      "order_rating", // ESP-07 (0145): the sender's read and write of the rating, owned by fastgo_order_writer
      "order_risk", // RA6 (0112): R209, owned by fastgo_invoice_writer
      "order_travel_fees", // BOR5 (0094)
      "orders_promo", // CMD-10 (0131)
      "orders_report", // BOR9 (0096): the orders report, owned by fastgo_order_writer, called by the app; it checks the role
      "orders_to_simulate", // XB5 (0140): the past orders of a price simulation, owned by fastgo_order_writer; it checks the role, read only
      "own_driver", // LIV-11 (0154): internal
      "own_planning", // LIV-11 (0154)
      "own_vehicle_papers", // ZC8 (0190): the caller's own, owned by fastgo_order_writer
      "parcel_attempts_alert", // R501 (0097): the trigger function
      // BOR6 (0099): the parcels screen, owned by fastgo_order_writer
      "parcel_detail",
      "parcel_facts",
      "parcel_proof",
      "parcel_proof_images", // GH-230 (0050): the proof without a code
      "parcel_queue", // GH-230 (0049): the staff read of GET /v1/parcels, owned by fastgo_order_writer
      "parcel_search",
      "parcel_tab",
      "parcel_tab_counts",
      "parcel_tab_members",
      "parcel_weight_price_moved", // RA9 (0126): a trigger
      "parcels_held_by", // WA5 (0202)
      "partner_key_actor", // XA3 (0152)
      "pause_auto_dispatch", // ZA6 (0189)
      "phone_has_account", // SEC1 (0212): the worker asks before it sends a code, owned by fastgo_account_writer
      "phone_order_caller", // BO-04 (0171): owned by fastgo_account_writer
      "phone_order_customer",
      "phone_order_phone_state", // BO-04 (0171): the same
      "phone_team_invitations", // SEC2 (0214)
      "photo_file",
      "pickup_arrivals",
      "price_grid_at", // ADM2 (0083): the one place that picks the price grid
      "price_grid_of_order",
      "price_parcel_weight", // RA9 (0126): the price of a reweigh, staff only
      "promised_at", // ADM3 (0086): reads the promise settings in force at the pickup
      "promo_code_for", // CMD-10 (0131)
      "promo_code_still_open", // CMD-10 (0131)
      "promo_code_usage", // CMD-10 (0131)
      "promo_terms", // CMD-10 (0131)
      "proof_far_alert", // GH-230 (0050): R403, internal, owned by fastgo_driver_writer
      "proof_file", // SUI-05 (0085)
      "proof_gate_closed", // RA2 (0111): internal, the gate of R401
      "public_upload_usage", // #497 (0125): counts and sizes only, called by the app and the worker
      "purge_delivery_messages", // ESP-07 (0157): the worker only
      "purge_masked_calls", // SUI-08 (0206): the worker only
      "purge_recipient_positions", // GH-38 SUI-03 (0057): the worker erases the shared positions (R406), owned by fastgo_order_writer
      "push_enqueue", // CLX6 (0135): the trigger of core.status_events, writes the notification rows
      "push_forget_closed", // CLX6 (0135), R105: the trigger of core.accounts
      "push_payload", // CLX6 (0135): the worker only
      "rate_order", // ESP-07 (0145)
      "read_mission_chat", // ESP-07 (0157)
      "read_order_chat", // ESP-07 (0157)
      "recipient_driver", // SUI-06 (0151)
      "recipient_link",
      "recipient_link_apply", // GH-38 SUI-03 (0057): the writes of the PATCH, owned by fastgo_order_writer, called by the app
      "recipient_link_extra", // GH-38 SUI-03 (0057): what the page adds (failures, choices), owned by fastgo_public_reader
      "recipient_link_lock", // GH-38 SUI-03 (0057): the order lock of the PATCH, owned by fastgo_order_writer
      "recipient_link_view", // GH-38 (0053): the page of the recipient's link, owned by fastgo_public_reader, called by the app
      "recipient_rate", // ESP-07 (0145)
      "recipient_rating", // ESP-07 (0145)
      "recipient_retry_left", // GH-38 SUI-04 (0058): the worker's R501 SMS text test
      "recipient_return_candidates", // GH-38 SUI-04 (0058): the worker's R503 list
      "recipient_return_due", // GH-38 SUI-04 (0058): the R503 test, internal
      "recipient_return_parcel", // GH-38 SUI-04 (0058): the worker's R503 move
      "recipient_return_snapshot", // GH-38 SUI-04 (0058): the worker's R503 locked read
      "recipient_sms_enqueue", // GH-38 SUI-04 (0058): the trigger of core.status_events, writes the recipient's SMS rows
      "recipient_window", // R503 (0097): owned by fastgo_order_writer, for the driver reads
      "record_order_created",
      "record_order_import", // MER5 (0073): the write of an import report, owned by fastgo_order_writer, called by the app
      "record_positions", // GH-293 (0046): owned by fastgo_driver_writer, called by the app
      "record_test_order", // XA3 (0152)
      "recover_returning_parcel", // WA5 (0202)
      "recurring_audit", // GES-09 (0146)
      "recurring_average", // GES-09 (0146)
      "recurring_check_companies", // GES-09 (0146)
      "recurring_create", // GES-09 (0146)
      "recurring_due", // GES-09 (0146)
      "recurring_due_read", // GES-09 (0146)
      "recurring_holds", // GES-09 (0146)
      "recurring_merchants", // GES-09 (0146)
      "recurring_orders_due", // CMD-11 (0181): the worker's
      "recurring_read", // GES-09 (0146)
      "recurring_stop", // GES-09 (0146)
      "recurring_update", // GES-09 (0146)
      "refresh_weight_price", // RA9 (0126): internal
      "refuse_driver_application", // GH-62 (0121)
      "refuse_mission",
      "refuse_role_change",
      "rehash_password",
      "release_driver_work", // WA5 (0202)
      "release_unproved_email", // 0103 (#213): internal, owned by fastgo_account_writer, called by definers only
      "remove_document", // GES-02 (0133)
      "remove_driver_device",
      "remove_fleet_expense", // GES-07 (0149)
      "remove_maintenance", // GES-07 (0149)
      "remove_member",
      "remove_mileage", // GES-07 (0149)
      "remove_supplier_purchase", // GES-10 (0180)
      "rename_driver", // ZB3 (0185)
      "reopen_claim",
      "reopen_driver", // ZB3 (0185)
      "reply_claim",
      "reply_claim_staff", // BO-12 (0088)
      "request_agent_validation", // RA2 (0111): the driver asks
      "reschedule_order",
      "resend_staff_invitation", // ADM5 (0089): owned by fastgo_staff_auth, called by the app
      "results_report_missions", // XB12 (0144): as delays_report
      "results_report_orders",
      "resume_auto_dispatch", // ZA6 (0189)
      "revoke_api_key", // XA3 (0152)
      "revoke_member_api_keys", // XA3 (0152)
      "round_assign_lock", // BO-15 A07 (0138): the ordered rounds
      "round_audit", // BO-15 A07 (0138): the ordered rounds
      "round_busy", // BO-15 A07 (0138): the ordered rounds
      "round_cancel", // BO-15 A07 (0138): the ordered rounds
      "round_create", // BO-15 A07 (0138): the ordered rounds
      "round_drivers", // BO-15 A07 (0138): the ordered rounds
      "round_given", // BO-15 A07 (0138): the ordered rounds
      "round_holds", // BO-15 A07 (0138): the ordered rounds
      "round_labels", // BO-15 A07 (0138): the ordered rounds
      "round_leg_mission", // BO-15 A07 (0138): the ordered rounds
      "round_lock_orders", // BO-15 A07 (0138): the ordered rounds
      "round_read", // BO-15 A07 (0138): the ordered rounds
      "round_stop_joined", // ZA6 (0189): the trigger of core.round_stops
      "round_stop_json", // GES-09 (0146)
      "round_stop_state", // BO-15 A07 (0138): the ordered rounds
      "round_take_over", // BO-15 A07 (0138): the ordered rounds
      "round_update", // BO-15 A07 (0138): the ordered rounds
      "run_claim_answer_alerts", // BO-16 R804 (0137): the worker only
      "run_confirmation_alerts", // BOR4 (0093): the worker's R210 alerts
      "run_no_driver_alerts", // BO-15 (0132): the worker only
      "run_offer_timeouts", // GH-296 (0048): the worker's offer timeouts
      "run_staff_alerts", // RA7 (0113): the worker's raise and close of the alerts of staff
      "run_vehicle_paper_alerts", // GES-03 (0142): the worker only
      "run_weight_price_alerts", // BO-01 R208 (0129): the worker only
      "satisfaction_report", // XB4 (0150): as delays_report
      "save_equipment", // GES-07 (0149)
      "save_fleet_expense", // GES-07 (0149)
      "save_maintenance", // GES-07 (0149)
      "save_push_device", // APP-04 (0160)
      "save_push_subscription", // CLX6 (0135)
      "save_supplier_purchase", // GES-10 (0180)
      "save_vehicle", // GES-03 (0142): owned by fastgo_driver_writer, called by the app
      "send_mission_message", // ESP-07 (0157)
      "send_order_message", // ESP-07 (0157)
      "session_account",
      "set_company_identity", // WA2 (0198): owned by fastgo_account_writer, called by the app
      "set_customer_suspension", // BOR8 (0101): owned by fastgo_account_writer, called by the app
      "set_driver_duty",
      "set_driver_shifts", // LIV-11 (0154)
      "set_masked_call_state", // SUI-08 (0206)
      "set_member_role",
      "set_password",
      "set_staff_alert_handled", // RA7 (0113): PATCH /v1/alerts/{id}, owned by fastgo_order_writer
      "set_team_invitation_role", // SEC2 (0214)
      "set_unavailable_days", // LIV-11 (0154)
      "set_verified_email", // 0103 (#213): owned by fastgo_account_writer, called by the app
      "shopify_actor", // XC8 (0208): owned by fastgo_account_writer
      "sms_held_alert", // ZA8 (0195): the worker only
      "sms_order_payload", // CMD-06 (0209): the confirmation SMS, read by the worker
      "sms_recurring_payload", // CMD-11 (0181): read by the worker
      "sms_slot_payload", // GH-38 SUI-03 (0057): the sender's SMS, read by the worker
      "sms_team_invitation_payload", // SEC2 (0214): read by the worker
      "sms_tracking_payload",
      "sms_weight_payload",
      "sole_member_companies", // #416 (0169): owned by fastgo_account_writer, called by close_account's owner only
      "staff_alert_items", // RA7 (0113): internal, the contract's StaffAlert
      "staff_alert_page", // RA7 (0113): GET /v1/alerts
      "staff_delivery_code_targets", // #437 (0097): the codes of a delivery assigned by phone
      "staff_invitation_open", // ADM5 (0089): owned by fastgo_staff_auth, called by the app
      "staff_invitation_secret", // ADM5 (0089): owned by fastgo_staff_auth, called by the app
      "staff_invitation_sendable", // #438 (0100): the worker asks before it sends a link, owned by fastgo_staff_auth
      "staff_make_delivery_codes", // #437 (0097)
      "staff_signed_in", // ADM5 (0089): owned by fastgo_staff_auth, called by the app
      "staff_totp_enrol",
      "staff_totp_failed",
      "staff_totp_reset",
      "staff_totp_secret",
      "staff_totp_use",
      "staff_user_rows", // ADM5 (0089): owned by fastgo_staff_auth, called by the app
      "start_driver_application", // GH-62 (0121)
      "start_mission_call", // SUI-08 (0206)
      "start_order_call", // SUI-08 (0206)
      "stop_campaign", // BO-18 (0172)
      "stop_promo_code", // CMD-10 (0131)
      "store_image_proofs", // GH-230 (0050): internal, owned by fastgo_driver_writer
      "submit_driver_application", // GH-62 (0121)
      "supplier_purchase", // GES-10 (0180)
      "supplier_purchase_list", // GES-10 (0180)
      "switch_surcharge", // ADM4 (0092): the switch of a surcharge, owned by fastgo_invoice_writer
      "team_actor",
      "team_close_lock",
      "team_members",
      "ticket_template_json", // BO-12 (0088)
      "ticket_templates", // BO-12 (0088)
      "tickets_assignee_check", // BOR3 (0091), #420: a trigger
      "touch_driver_device",
      "touch_driver_live", // LIVE3 (0061): the ws process stamps the phone's live channel, owned by fastgo_driver_writer
      "tracking",
      "unassign_mission",
      "unbilled_travel_fees", // BOR5 (0094): R105, what amount_due adds, owned by fastgo_order_writer
      "update_claim_staff", // BO-12 (0088)
      "update_customer", // BOR7 (0095)
      "update_staff_user", // ADM5 (0089): owned by fastgo_staff_auth, called by the app
      "update_ticket_template", // BO-12 (0088)
      "update_zone", // ADM6 (0084)
      "validate_delivery", // RA2 (0111): an agent validates by phone
      "validate_loss",
      "vehicle_fleet_facts", // GES-07 (0149)
      "vehicle_renewals_total", // GES-03 (0142): the two reads of the fleet, fastgo_driver_writer
      "vehicle_rows",
      "webhook_enqueue_status", // XA4 (0156)
      "webhook_enqueue_test", // XA4 (0156)
      "webhook_enqueue_weight_price", // QA5 (0167)
      "webhook_forget_deliveries", // XA4 (0156)
      "webhooks_forget_company", // XA4 (0156)
      "webhooks_of", // XA4 (0156)
      "weigh_parcel",
      "zone_label", // LIV-11 (0154): internal
      "zone_load_read", // GES-09 (0146)
      "zone_outline", // ADM6 (0084)
      "zone_points", // ADM6 (0084)
      "zone_saved", // ADM6 (0084)
      "zone_stops", // GES-09 (0146)
      "zones_map", // ADM6 (0084)
    ]);
    for (const f of r.rows) {
      // GH-10 round 2: account_for_login was replaced by login_account (0006); the app may no longer call it.
      // GH-22: the order definers belong to fastgo_order_writer; the worker (not the app) reads the SMS payload.
      // GH-25: the second-factor definers belong to fastgo_staff_auth; the app calls two of them, the operator (migrator) the other two.
      // GH-122: address_book_backfill belongs to the migrator (it lifts FORCE RLS on tables it owns) and NOBODY else may call it: not the app,
      // not the worker, not the readonly login.
      if (f.proname === "address_book_backfill") {
        expect(f, f.proname).toMatchObject({
          owner: "fastgo_migrator",
          app: false,
          ro: false,
          worker: false,
        });
        expect(f.cfg, f.proname).toContain("search_path=pg_catalog, core");
        continue;
      }
      // GES-02 (0133, R105): a trigger of the account's close; nobody calls it.
      if (f.proname === "erase_customer_documents") {
        expect(f, f.proname).toMatchObject({
          owner: "fastgo_account_eraser",
          app: false,
          ro: false,
          worker: false,
        });
        expect(f.cfg, f.proname).toMatch(/search_path=pg_catalog, core/);
        continue;
      }
      // ESP-07 (0145, R105): a trigger of the account's close; nobody calls it.
      if (f.proname === "erase_rating_comments") {
        expect(f, f.proname).toMatchObject({
          owner: "fastgo_order_writer",
          app: false,
          ro: false,
          worker: false,
        });
        expect(f.cfg, f.proname).toContain("search_path=pg_catalog, core");
        continue;
      }
      // SUI-01 (0210): the time after a failed delivery, for the order reads, tracking, the recipient link and the dashboard.
      if (f.proname === "expected_at" || f.proname === "expected_from") {
        expect(f, f.proname).toMatchObject({
          owner: "fastgo_order_writer",
          app: true,
          ro: false,
          worker: false,
        });
        expect(f.cfg, f.proname).toContain("search_path=pg_catalog, core");
        continue;
      }
      // ZB7 (0186, R105): a trigger of the account's close; nobody calls it.
      if (f.proname === "erase_order_notes") {
        expect(f, f.proname).toMatchObject({
          owner: "fastgo_order_writer",
          app: false,
          ro: false,
          worker: false,
        });
        expect(f.cfg, f.proname).toContain("search_path=pg_catalog, core");
        continue;
      }
      // ESP-07 (0157): the two triggers of the chat (nobody calls them) and the purge (the worker only).
      if (
        ["delivery_message_live", "erase_chat_messages", "purge_delivery_messages"].includes(
          f.proname,
        )
      ) {
        expect(f, f.proname).toMatchObject({
          owner: "fastgo_order_writer",
          app: false,
          ro: false,
          worker: f.proname === "purge_delivery_messages",
        });
        expect(f.cfg, f.proname).toContain("search_path=pg_catalog, core");
        continue;
      }
      // SEC2 (0214): the invitation SMS, read by the worker only.
      if (f.proname === "sms_team_invitation_payload") {
        expect(f, f.proname).toMatchObject({
          owner: "fastgo_account_writer",
          app: false,
          ro: false,
          worker: true,
        });
        expect(f.cfg, f.proname).toContain("search_path=pg_catalog, core");
        continue;
      }
      // SUI-08 (0206): the trigger of the account's close (nobody calls it) and the purge (the worker only).
      if (["erase_masked_calls", "purge_masked_calls"].includes(f.proname)) {
        expect(f, f.proname).toMatchObject({
          owner: "fastgo_order_writer",
          app: false,
          ro: false,
          worker: f.proname === "purge_masked_calls",
        });
        expect(f.cfg, f.proname).toContain("search_path=pg_catalog, core");
        continue;
      }
      // CLX8 (0104): the erasure of old proof images belongs to the same role; only the worker calls it, never the app.
      if (
        [
          "expire_claim_uploads",
          "expire_documents", // GES-02 (0133)
          "expire_driver_applications", // GH-62 (0121)
          "expire_proof_files",
          "finish_file_erasure",
        ].includes(f.proname)
      ) {
        expect(f, f.proname).toMatchObject({
          owner: "fastgo_account_eraser",
          app: false,
          ro: false,
          worker: true,
        });
        expect(f.cfg, f.proname).toMatch(/search_path=pg_catalog, core/);
        continue;
      }
      // #497 (0125): the figure of the public uploads, read by the app (the ceiling) and the worker.
      if (f.proname === "public_upload_usage") {
        expect(f, f.proname).toMatchObject({
          owner: "fastgo_account_eraser",
          app: true,
          ro: false,
          worker: true,
        });
        expect(f.cfg, f.proname).toContain("search_path=pg_catalog, core");
        continue;
      }
      // GH-23: close_account belongs to fastgo_account_eraser; the app calls it, nobody else.
      if (f.proname === "close_account") {
        expect(f, f.proname).toMatchObject({
          owner: "fastgo_account_eraser",
          app: true,
          ro: false,
          worker: false,
        });
        expect(f.cfg, f.proname).toContain("search_path=pg_catalog, core");
        continue;
      }
      // GH-27: the order lookup of the contact form belongs to fastgo_public_reader and only fastgo_claim_writer may call it (not the app).
      if (f.proname === "contact_order_id") {
        expect(f, f.proname).toMatchObject({
          owner: "fastgo_public_reader",
          app: false,
          ro: false,
          worker: false,
        });
        expect(f.cfg, f.proname).toContain("search_path=pg_catalog, core");
        continue;
      }
      // GH-24: the claim definers belong to fastgo_claim_writer; the app calls the three writers, nobody calls the two helpers directly.
      // GH-27: create_contact_request too, called by the app.
      if (
        [
          "claim_actor",
          "claim_for_update",
          "create_claim",
          "reply_claim",
          "reopen_claim",
          "create_contact_request",
        ].includes(f.proname)
      ) {
        expect(f, f.proname).toMatchObject({
          owner: "fastgo_claim_writer",
          app: !f.proname.startsWith("claim_"),
          ro: false,
          worker: false,
        });
        expect(f.cfg, f.proname).toContain("search_path=pg_catalog, core");
        continue;
      }
      // BO-12 (0088): the staff claim definers belong to fastgo_order_writer; the app calls the entry points, nobody calls the helpers directly.
      const CLAIM_STAFF_HELPERS = [
        "claim_customer",
        "claim_customer_name",
        "claim_order", // BOR3 (0091), as the four below
        "accounts_release_claims",
        "tickets_assignee_check",
        "order_proof_file",
        "order_proof_rows",
        "claim_reader",
        "claim_staff_lock",
        "attach_claim_files", // GH-413 (0110), as the two below
        "ticket_template_json",
      ];
      if (
        [
          ...CLAIM_STAFF_HELPERS,
          "claim_assignees",
          "claim_attachment_file",
          "claim_attachments",
          "contact_file_verdict",
          "create_claim_upload",
          "claim_proof_file",
          "claim_proofs",
          "claim_queue",
          "claim_report_facts", // 0128
          "claim_staff_view",
          "create_claim_staff",
          "create_ticket_template",
          "reply_claim_staff",
          "ticket_templates",
          "update_claim_staff",
          "update_ticket_template",
        ].includes(f.proname)
      ) {
        expect(f, f.proname).toMatchObject({
          owner: "fastgo_order_writer",
          app: !CLAIM_STAFF_HELPERS.includes(f.proname),
          ro: false,
          worker: false,
        });
        expect(f.cfg, f.proname).toContain("search_path=pg_catalog, core");
        continue;
      }
      // BO-18 (0195): the trigger of core.accounts that dates an agreement: nobody calls it.
      if (f.proname === "offer_consents_record") {
        expect(f, f.proname).toMatchObject({
          owner: "fastgo_account_writer",
          app: false,
          ro: false,
          worker: false,
        });
        expect(f.cfg, f.proname).toContain("search_path=pg_catalog, core");
        continue;
      }
      // BO-18 (0172): the campaigns. The app calls the staff's, the worker its three; the way out belongs to the writer of customer accounts.
      const campaignApp = [
        "approve_campaign",
        "campaign_counts",
        "campaign_reach",
        "create_campaign",
        "stop_campaign",
      ];
      const campaignWorker = ["campaign_claim", "campaign_done", "campaigns_prepare"];
      if ([...campaignApp, ...campaignWorker, "campaign_opt_out"].includes(f.proname)) {
        expect(f, f.proname).toMatchObject({
          owner:
            f.proname === "campaign_opt_out" ? "fastgo_account_writer" : "fastgo_invoice_writer",
          app: !campaignWorker.includes(f.proname),
          ro: false,
          worker: campaignWorker.includes(f.proname),
        });
        expect(f.cfg, f.proname).toContain("search_path=pg_catalog, core");
        continue;
      }
      // MER1 (0068, R104): the contract definers belong to fastgo_invoice_writer (as the money documents of 0063 and 0065); the app calls three,
      // the actor check is internal.
      if (
        [
          "account_credit_check", // MER3 (0074): the same owner, the app calls both
          "order_risk", // RA6 (0112)
          "approve_contract",
          "approve_price_list", // ADM2 (0083): the same owner, the app calls the three
          "create_price_list",
          // GES-10 (0179): the merchant quote definers, the same owner; the audit helper is internal.
          "approve_merchant_quote",
          "close_merchant_quote",
          "contract_merchant_quote",
          "create_merchant_quote",
          "merchant_quote_audit",
          "switch_surcharge", // ADM4 (0092): the same owner, called by the app
          "price_grid_at",
          "price_grid_of_order",
          // CMD-10 (0131): the promo code definers, the same owner; the trigger function is internal.
          "approve_promo_code",
          "create_promo_code",
          "orders_promo",
          "promo_code_for",
          "promo_code_still_open",
          "promo_code_usage",
          "promo_terms",
          "stop_promo_code",
          "promised_at", // ADM3 (0086): a definer since it reads the setting changes; still no grant to readonly or worker
          "company_has_approved_contract",
          "contract_actor",
          "create_contract",
          "credit_balance",
          "customer_record_counts", // BOR7 (0095)
          "customer_records",
        ].includes(f.proname)
      ) {
        expect(f, f.proname).toMatchObject({
          owner: "fastgo_invoice_writer",
          app: !["contract_actor", "merchant_quote_audit", "orders_promo"].includes(f.proname),
          ro: false,
          worker: false,
        });
        expect(f.cfg, f.proname).toContain("search_path=pg_catalog, core");
        continue;
      }
      // XA3 (0152, PRO-07): the API keys and the test orders belong to fastgo_account_writer; the app calls all but the trigger.
      if (
        [
          "api_keys_of",
          "create_api_key",
          "create_webhook", // XA4 (0156), as the two below
          "delete_webhook",
          "webhooks_of",
          "partner_key_actor",
          "shopify_actor", // XC8 (0208)
          "record_test_order",
          "revoke_api_key",
          "revoke_member_api_keys",
          "webhook_forget_deliveries", // XA4 (0156): trigger functions too
          "webhooks_forget_company",
          "end_company_invitations", // SEC2 (0214): a trigger function
        ].includes(f.proname)
      ) {
        expect(f, f.proname).toMatchObject({
          owner: "fastgo_account_writer",
          app: ![
            "revoke_member_api_keys",
            "webhook_forget_deliveries",
            "webhooks_forget_company",
            "end_company_invitations",
          ].includes(f.proname),
          ro: false,
          worker: false,
        });
        expect(f.cfg, f.proname).toContain("search_path=pg_catalog, core");
        continue;
      }
      // 0103 (#213): the e-mail definers belong to fastgo_account_writer. The app sets a proved e-mail; only fastgo_public_reader's definers
      // release a typed one (no login may); the worker asks whether an account is still active, or (SEC1, 0212) whether a phone has one.
      if (
        [
          "account_is_active",
          "phone_has_account",
          "release_unproved_email",
          "set_verified_email",
        ].includes(f.proname)
      ) {
        expect(f, f.proname).toMatchObject({
          owner: "fastgo_account_writer",
          app: f.proname === "set_verified_email",
          ro: false,
          worker: ["account_is_active", "phone_has_account"].includes(f.proname),
        });
        expect(f.cfg, f.proname).toContain("search_path=pg_catalog, core");
        continue;
      }
      // GH-181 (review S2): the light-account definers belong to fastgo_account_writer, not to the public reader; the app calls all four.
      if (
        [
          "claim_light_account",
          "claim_light_account_google",
          "guest_order_owner",
          "light_account_for_order",
          "order_phone_account",
          "name_customer_from_order", // APP-01 (0158): the first order names a nameless private account of the sender's phone
          "app_customer_account", // APP-01 (0158): finds or makes the private account of a proved phone
          "phone_order_caller", // BO-04 (0171): the account of a phone order's new caller, after the SMS code
          "phone_order_phone_state", // BO-04 (0171): what the phone is, before the code is sent
          // MER6 (0076, PRO-01, EX12): the team definers, called by the app.
          "invite_member",
          "remove_member",
          "set_member_role",
          "team_actor",
          "team_members",
          // SEC2 (0214): the team invitations
          "accept_team_invitation",
          "cancel_team_invitation",
          "company_team_invitations",
          "phone_team_invitations",
          "set_team_invitation_role",
          "app_money_company_id", // GH-600 (0173): called by the app and by its two money policies
          "create_customer", // BOR7 (0095)
          "customer_person",
          "update_customer",
          "set_company_identity", // WA2 (0198)
          "customer_suspension", // BOR8 (0101)
          "set_customer_suspension",
          "close_former_member", // QH2 (0174)
        ].includes(f.proname)
      ) {
        expect(f, f.proname).toMatchObject({
          owner: "fastgo_account_writer",
          app: true,
          ro: false,
          worker: false,
        });
        expect(f.cfg, f.proname).toContain("search_path=pg_catalog, core");
        continue;
      }
      // MER6 (0076), #416 (0169): the team lock and the sole-member companies of close_account, owned by fastgo_account_writer; only
      // close_account's owner may call them.
      if (f.proname === "team_close_lock" || f.proname === "sole_member_companies") {
        expect(f, f.proname).toMatchObject({
          owner: "fastgo_account_writer",
          app: false,
          ro: false,
          worker: false,
        });
        expect(f.cfg, f.proname).toContain("search_path=pg_catalog, core");
        continue;
      }
      // GH-205: the driver writes belong to fastgo_driver_writer (the app calls remove and touch; the staging command, as the migrator,
      // creates and enrols; the trigger function is called by nobody); the pre-session reads to fastgo_public_reader. Checked in full
      // in driver-db.int.test.ts.
      const driverWriter = [
        "remove_driver_device",
        "touch_driver_device",
        "touch_driver_live", // LIVE3 (0061)
        "driver_enrol",
        "driver_create_account",
        "driver_devices_driver_check",
        "set_driver_duty",
        "driver_missions",
        "accept_mission",
        "refuse_mission",
        "mission_arrived",
        "mission_picked_up",
        "mission_pickup_failed",
        "mission_delivery_failed", // GH-230 (0049)
        "create_mission_photo",
        "photo_file",
        // GH-230 (0047): the delivery leg and the proof by code
        "delivery_code_targets",
        "make_delivery_codes",
        "driver_mission_items",
        "parcel_proof",
        "parcel_proof_images",
        "proof_gate_closed", // RA2 (0111)
        "request_agent_validation",
        "driver_proof_alert",
        "proof_far_alert",
        "store_image_proofs",
        "driver_duty_track",
        "record_positions",
        // RA1 (0106): the app calls the six
        "create_driver",
        "open_driver_registration",
        "driver_list_rows",
        // ZB3 (0185): the end of a driver; lock_driver is internal
        "cancel_driver_registration",
        "close_unreachable_driver", // WA5 (0202)
        "end_driver_access", // WA5 (0202)
        "close_driver",
        "driver_access_check",
        "lock_driver",
        "rename_driver",
        "reopen_driver",
        "driver_register_device",
        "driver_registration_open",
        "driver_registration_wrong_code",
        "change_driver_pin", // LIV-01 (0197)
        // GH-62 (0121): the app calls all eight
        "accept_driver_application",
        "add_driver_application_file",
        "driver_application_documents",
        "driver_application_file",
        "driver_application_rows",
        "refuse_driver_application",
        "start_driver_application",
        "submit_driver_application",
        // RB4 (0119): the app calls the total; the two driver-page definers of the other writers call driver_listed
        "driver_listed",
        "driver_renewals_total",
        // GES-03 (0142): the app calls all three
        "save_vehicle",
        "vehicle_renewals_total",
        "vehicle_rows",
        // GES-07 (0149): the app calls them all
        "mileage_list",
        "add_mileage",
        "remove_mileage",
        "maintenance_rows",
        "vehicle_fleet_facts",
        "maintenance_due_total",
        "save_maintenance",
        "remove_maintenance",
        "equipment_rows",
        "save_equipment",
        "fleet_expense",
        "fleet_expense_list",
        "save_fleet_expense",
        "remove_fleet_expense",
        // GES-10 (0180)
        "supplier_purchase",
        "supplier_purchase_list",
        "save_supplier_purchase",
        "remove_supplier_purchase",
      ];
      // The definers of the cash writer in `core`, for other definers: driver_missions (0097) and recipient_link_view (0166).
      if (["mission_cash_recorded_elsewhere", "order_freight_recorded"].includes(f.proname)) {
        expect(f, f.proname).toMatchObject({
          owner: "fastgo_cash_writer",
          app: false,
          ro: false,
          worker: false,
        });
        expect(f.cfg, f.proname).toContain("search_path=pg_catalog, core");
        continue;
      }
      if (driverWriter.includes(f.proname)) {
        expect(f, f.proname).toMatchObject({
          owner: "fastgo_driver_writer",
          app: [
            "remove_driver_device",
            "touch_driver_device",
            "touch_driver_live", // LIVE3: the ws process (app login)
            "create_driver",
            "open_driver_registration",
            "driver_list_rows",
            "cancel_driver_registration", // ZB3 (0185), as the four below
            "close_driver",
            "close_unreachable_driver", // WA5 (0202); end_driver_access is internal
            "driver_access_check",
            "rename_driver",
            "reopen_driver",
            "driver_renewals_total",
            "save_vehicle", // GES-03
            "vehicle_renewals_total",
            "vehicle_rows",
            // GES-07
            "mileage_list",
            "add_mileage",
            "remove_mileage",
            "maintenance_rows",
            "vehicle_fleet_facts",
            "maintenance_due_total",
            "save_maintenance",
            "remove_maintenance",
            "equipment_rows",
            "save_equipment",
            "fleet_expense",
            "fleet_expense_list",
            "save_fleet_expense",
            "remove_fleet_expense",
            // GES-10 (0180)
            "supplier_purchase",
            "supplier_purchase_list",
            "save_supplier_purchase",
            "remove_supplier_purchase",
            "driver_register_device",
            "driver_registration_open",
            "driver_registration_wrong_code",
            "change_driver_pin", // LIV-01 (0197)
            "accept_driver_application", // GH-62
            "add_driver_application_file", // GH-62
            "driver_application_documents", // GH-62
            "driver_application_file", // GH-62
            "driver_application_rows", // GH-62
            "refuse_driver_application", // GH-62
            "start_driver_application", // GH-62
            "submit_driver_application", // GH-62
            "set_driver_duty",
            "driver_missions",
            "request_agent_validation", // RA2
            "accept_mission",
            "refuse_mission",
            "mission_arrived",
            "mission_picked_up",
            "mission_pickup_failed",
            "mission_delivery_failed",
            "create_mission_photo",
            "photo_file",
            "delivery_code_targets",
            "make_delivery_codes",
            "driver_mission_items",
            "parcel_proof",
            "parcel_proof_images",
            "record_positions",
          ].includes(f.proname),
          ro: false,
          worker: false,
        });
        expect(f.cfg, f.proname).toContain("search_path=pg_catalog, core");
        continue;
      }
      // GH-25: staff_totp_*. ADM5 (0089): the staff accounts and the invitation, all called by the app (the helpers are not definers).
      const second =
        f.proname.startsWith("staff_totp_") ||
        [
          "accept_staff_invitation",
          "approve_role_change",
          "create_staff_user",
          "refuse_role_change",
          "resend_staff_invitation",
          "staff_invitation_open",
          "staff_invitation_sendable",
          "staff_invitation_secret",
          "staff_signed_in",
          "staff_user_rows",
          "update_staff_user",
        ].includes(f.proname);
      const orderWriter = [
        "order_proofs", // SUI-05 (0085): the sender reads the accepted proofs
        "driver_on_the_way", // SUI-06 (0151), as the two below
        "order_driver",
        "recipient_driver",
        "driver_ratings", // ESP-07 (0145), as the four below
        "order_rating",
        "rate_order",
        "add_order_note", // ZB7 (0186)
        "order_note_list",
        "auto_dispatch_pause", // ZA6 (0189)
        "pause_auto_dispatch", // ZA6 (0189)
        "resume_auto_dispatch", // ZA6 (0189)
        "order_chat", // ESP-07 (0157), as the five below
        "mission_chat",
        "start_order_call", // SUI-08 (0206), as the three below
        "start_mission_call",
        "set_masked_call_state",
        "callable_missions",
        "send_order_message",
        "send_mission_message",
        "read_order_chat",
        "read_mission_chat",
        "recipient_rate",
        "recipient_rating",
        "proof_file",
        "record_order_import", // MER5 (0073)
        "record_order_created",
        "sms_tracking_payload",
        "email_order_payload", // CLX1 (0082)
        "email_contact_receipt_payload", // FE-06 (0164)
        "email_held_alert", // CLX4 (0159)
        "sms_held_alert", // ZA8 (0195)
        "delete_push_subscription", // CLX6 (0135)
        "drop_push_subscription",
        "push_enqueue",
        "push_forget_closed",
        "push_payload",
        "new_account_facts", // SEC3 (0215)
        "webhook_enqueue_status", // XA4 (0156): the trigger functions
        "webhook_enqueue_test",
        "webhook_enqueue_weight_price",
        "save_push_device", // APP-04 (0160)
        "save_push_subscription",
        "sms_order_payload", // CMD-06 (0209)
        "sms_slot_payload", // GH-38 SUI-03 (0057)
        "sms_recurring_payload", // CMD-11 (0181)
        "recurring_orders_due", // CMD-11 (0181)
        "purge_recipient_positions", // GH-38 SUI-03 (0057)
        "recipient_link_apply", // GH-38 SUI-03 (0057)
        "recipient_link_lock", // GH-38 SUI-03 (0057)
        "mint_recipient_link", // GH-38 (0053)
        "assert_order_actor",
        "auto_confirm_order",
        "hold_order", // RA6 (0112)
        "cancel_order",
        "confirm_order",
        "lock_order",
        "pickup_arrivals",
        "assign_mission",
        "dashboard", // GH-26 (0038)
        "declare_loss",
        "driver_account_exists",
        "driver_block_reasons",
        "driver_performance", // RB4 (0119)
        "driver_work_open", // ZB3 (0185): internal, called by close_driver
        "parcels_held_by", // WA5 (0202): internal
        "release_driver_work", // WA5 (0202): internal, called by close_unreachable_driver
        "recover_returning_parcel", // WA5 (0202): called by the app
        "edit_order", // BO-04 DR06 (0059)
        "dispatch_actor",
        "dispatch_choices", // BO-15 (0132)
        "dispatch_counts",
        "dispatch_drivers",
        "dispatch_queue",
        "dispatch_ranked",
        "parcel_queue", // GH-230 (0049)
        // BOR6 (0099): the parcels screen
        "dispatch_offers",
        "parcel_detail",
        "parcel_facts",
        "parcel_search",
        "parcel_tab",
        "parcel_tab_counts",
        "parcel_tab_members",
        "sms_weight_payload",
        "weigh_parcel",
        "dispatch_waiting",
        "dispatch_map", // BOR1 (0081)
        "dispatch_zones",
        "driver_last_position",
        "driver_position_live",
        "map_stop",
        // ADM6 (0084): the zones admin; the app calls three, the rest is internal.
        "create_zone",
        "update_zone",
        "zones_map",
        "zone_outline",
        "zone_points",
        "zone_saved",
        "lock_assign",
        "lock_loss",
        "lock_mission",
        "lock_parcel",
        "lock_reschedule",
        "loss_json",
        "move_parcel",
        "move_parcel_apply", // GH-38 SUI-04 (0058)
        "hand_back_parcel", // INV4 (0069): the hand-back, owned by fastgo_order_writer, called by the app
        "orders_report", // BOR9 (0096)
        "orders_to_simulate", // XB5 (0140): the past orders of a price simulation, owned by fastgo_order_writer; it checks the role, read only
        "drivers_report", // XB3 (0139)
        "delays_report",
        "results_report_missions", // XB12 (0144)
        "results_report_orders",
        "customers_report", // XB4 (0150)
        "satisfaction_report",
        "promised_results", // XB12 (0144): internal, not a definer, as the next
        "mission_outcomes",
        // LIV-11 (0154): the driver's history and planning; the app calls six, the rest is internal.
        "own_driver",
        "history_months",
        "driver_history",
        "driver_history_day",
        "zone_label",
        "driver_planning_days",
        "own_planning",
        "driver_planning",
        "set_unavailable_days",
        "set_driver_shifts",
        "own_vehicle_papers", // ZC8 (0190)
        "mission_results", // XB3 (0139): internal, not a definer
        "decide_pickup_fee", // BOR5 (0094): the decision, the list and the fees of a cancel, owned by fastgo_order_writer, called by the app
        "failed_pickups",
        "order_travel_fees",
        "unbilled_travel_fees",
        "recipient_return_candidates", // GH-38 SUI-04 (0058): the worker's R503 list
        "recipient_return_due", // GH-38 SUI-04 (0058)
        "recipient_return_parcel", // GH-38 SUI-04 (0058): the worker's R503 move
        "recipient_retry_left", // GH-38 SUI-04: the worker's R501 SMS text test
        "recipient_return_snapshot", // GH-38 SUI-04: the worker's R503 locked read
        "recipient_sms_enqueue", // GH-38 SUI-04 (0058): the trigger function
        "live_alert_enqueue", // LIVE2 (0064): the trigger functions
        "live_dispatch_pause_enqueue", // ZA6 (0189)
        "round_stop_joined", // ZA6 (0189)
        "live_claim_enqueue", // BO-12 (0188): the trigger of the claims, writes claim.changed
        "live_status_enqueue",
        "mission_live_driver", // LIVE3 (0061): the trigger function
        "find_customer", // GH-221 (0039): staff reads, owned by fastgo_order_writer, called by the app
        "order_event_actors",
        "phone_order_customer",
        "journal_phone_order",
        "reschedule_order",
        "mission_rounds", // BO-15 A07 (0138)
        "recurring_audit", // GES-09 (0146)
        "recurring_average", // GES-09 (0146)
        "recurring_check_companies", // GES-09 (0146)
        "recurring_create", // GES-09 (0146)
        "recurring_due", // GES-09 (0146)
        "recurring_due_read", // GES-09 (0146)
        "recurring_holds", // GES-09 (0146)
        "recurring_merchants", // GES-09 (0146)
        "recurring_read", // GES-09 (0146)
        "recurring_stop", // GES-09 (0146)
        "recurring_update", // GES-09 (0146)
        "round_stop_json", // GES-09 (0146)
        "zone_load_read", // GES-09 (0146)
        "zone_stops", // GES-09 (0146)
        "round_assign_lock", // BO-15 A07 (0138)
        "round_cancel", // BO-15 A07 (0138)
        "round_create", // BO-15 A07 (0138)
        "round_drivers", // BO-15 A07 (0138)
        "round_given", // BO-15 A07 (0138)
        "round_labels", // BO-15 A07 (0138)
        "round_read", // BO-15 A07 (0138)
        "round_update", // BO-15 A07 (0138)
        "round_audit", // BO-15 A07 (0138)
        "round_busy", // BO-15 A07 (0138)
        "round_holds", // BO-15 A07 (0138)
        "round_leg_mission", // BO-15 A07 (0138)
        "round_lock_orders", // BO-15 A07 (0138)
        "round_stop_state", // BO-15 A07 (0138)
        "round_take_over", // BO-15 A07 (0138)
        "auto_dispatch_plan", // ZA6 (0189): internal
        "auto_dispatch_state", // BO-15 (0132): internal
        "auto_dispatch_pause_audit", // ZA6 (0189)
        "offer_next_driver", // BO-15: internal
        "judge_drivers", // BO-15: internal
        "keep_landmark_mark", // SUI-03 (0175): the trigger function
        "keep_nobody", // BO-15: internal
        "offer_due", // BO-15: internal
        "dispatch_offers_due", // BO-15: the worker's job, as the two below
        "dispatch_offer_order",
        "run_no_driver_alerts",
        "run_offer_timeouts", // GH-296 (0048): the worker's job, owned by fastgo_order_writer
        "run_confirmation_alerts", // BOR4 (0093): the worker's job, owned by fastgo_order_writer
        "unassign_mission",
        "validate_loss",
        "close_empty_delivery", // 0097
        "delivery_ready_parcels",
        "recipient_window",
        "answer_weight_price", // RA9 (0126)
        "price_parcel_weight",
        "refresh_weight_price",
        "parcel_weight_price_moved",
        "cash_weight_price_moved", // R208 (0129): a trigger
        "parcel_attempts_alert",
        "staff_delivery_code_targets",
        "staff_make_delivery_codes",
        "delivery_validatable", // RA2 (0111)
        "live_parcel_unchanged",
        "agent_validation_json",
        "validate_delivery",
        // RA7 (0113): the alerts of staff; the app calls the page and the PATCH, the worker the pass
        "staff_alert_items",
        "staff_alert_page",
        "set_staff_alert_handled",
        "live_alert_update_enqueue",
        "live_claim_enqueue", // BO-12 (0188): the trigger of the claims, writes claim.changed
        "run_staff_alerts",
        "run_weight_price_alerts",
        "run_claim_answer_alerts", // BO-16 (0137)
        "run_vehicle_paper_alerts", // GES-03 (0142)
        // GES-02 (0133): the documents library, all called by the app
        "create_document",
        "document_claim_files", // 0191
        "document_links",
        "document_opened",
        "document_paper_of",
        "document_papers",
        "document_proofs",
        "document_upload_key",
        "document_uploads",
        "remove_document",
      ].includes(f.proname);
      expect(f, f.proname).toMatchObject({
        owner: second
          ? "fastgo_staff_auth"
          : orderWriter
            ? "fastgo_order_writer"
            : "fastgo_public_reader",
        app: ![
          "account_for_login",
          "sms_tracking_payload",
          "email_order_payload", // CLX1: the worker only
          "email_contact_receipt_payload", // FE-06: the worker only
          "email_held_alert", // CLX4: the worker only
          "sms_held_alert", // ZA8: the worker only
          "push_payload", // CLX6: the worker only
          "drop_push_subscription",
          "push_enqueue", // CLX6: the trigger functions, nobody calls them
          "push_forget_closed",
          "webhook_enqueue_status", // XA4: the trigger functions, nobody calls them
          "webhook_enqueue_test",
          "webhook_enqueue_weight_price",
          "sms_order_payload", // CMD-06: the worker only
          "sms_slot_payload", // GH-38 SUI-03: the worker only
          "sms_recurring_payload", // CMD-11: the worker only
          "recurring_orders_due", // CMD-11: the worker only
          "purge_recipient_positions", // GH-38 SUI-03: the worker only
          "mint_recipient_link", // GH-38: the worker only
          "assert_order_actor",
          "own_driver", // LIV-11 (0154): internal, as the next three
          "history_months",
          "zone_label",
          "driver_planning_days",
          "loss_json", // GH-26: internal, called by the other definers only
          "driver_work_open", // ZB3: internal, called by close_driver only
          "parcels_held_by", // WA5: internal
          "release_driver_work", // WA5: internal
          "end_driver_access", // WA5: internal, called by the two closings
          "driver_block_reasons", // GH-290: internal, called by lock_assign and assign_mission only
          "dispatch_actor", // GH-293: internal, called by the dispatch reads only
          "dispatch_waiting",
          "dispatch_ranked", // GH-296: internal, the ranking of the drivers
          "driver_last_position", // BOR1: internal, called by dispatch_map only
          "round_audit", // BO-15 A07 (0138): internal
          "recurring_audit", // GES-09 (0146): internal
          "recurring_average", // GES-09 (0146): internal
          "recurring_check_companies", // GES-09 (0146): internal
          "recurring_due", // GES-09 (0146): internal
          "recurring_holds", // GES-09 (0146): internal
          "round_stop_json", // GES-09 (0146): internal
          "zone_stops", // GES-09 (0146): internal
          "round_busy", // BO-15 A07 (0138): internal
          "round_holds", // BO-15 A07 (0138): internal
          "round_leg_mission", // BO-15 A07 (0138): internal
          "round_lock_orders", // BO-15 A07 (0138): internal
          "round_stop_state", // BO-15 A07 (0138): internal
          "round_take_over", // BO-15 A07 (0138): internal
          "auto_dispatch_plan", // ZA6 (0189): internal
          "auto_dispatch_state", // BO-15 (0132): internal
          "auto_dispatch_pause_audit", // ZA6 (0189)
          "offer_next_driver",
          "judge_drivers",
          "keep_landmark_mark", // SUI-03 (0175): the trigger function
          "keep_nobody",
          "offer_due",
          "dispatch_offers_due", // the worker only, as the two below
          "dispatch_offer_order",
          "run_no_driver_alerts",
          "map_stop", // BOR1: internal, called by dispatch_map only
          "driver_on_the_way", // SUI-06 (0151): internal, called by order_driver and recipient_driver only
          "zone_outline", // ADM6: internal, called by create_zone and update_zone
          "zone_points",
          "zone_saved",
          "driver_position_live", // BOR1: the trigger function, nobody calls it
          "run_offer_timeouts", // GH-296: the worker only
          "run_confirmation_alerts", // BOR4: the worker only
          "move_parcel_apply", // GH-38 SUI-04: internal, called by move_parcel and recipient_return_parcel only
          "delivery_validatable", // RA2: internal
          "live_parcel_unchanged", // RA2: internal, called by request_agent_validation and validate_delivery only
          "agent_validation_json", // RA2: internal
          "parcel_facts", // 0099: internal
          "parcel_tab_members", // 0099: internal
          "sms_weight_payload", // 0099: the worker only
          "close_empty_delivery", // 0097: internal, called by validate_loss and move_parcel_apply only
          "delivery_ready_parcels", // 0097: internal (and the driver writer's definers)
          "recipient_window", // 0097: the same
          "parcel_attempts_alert", // 0097: the trigger function, nobody calls it
          "parcel_weight_price_moved",
          "cash_weight_price_moved", // R208 (0129): a trigger // RA9: the same
          "refresh_weight_price", // RA9: internal, called by price_parcel_weight and that trigger only
          "recipient_return_candidates", // GH-38 SUI-04: the worker only
          "recipient_return_due", // GH-38 SUI-04: internal
          "recipient_return_parcel", // GH-38 SUI-04: the worker only
          "recipient_retry_left", // GH-38 SUI-04: the worker's R501 SMS text test
          "recipient_return_snapshot", // GH-38 SUI-04: the worker's R503 locked read
          "recipient_sms_enqueue", // GH-38 SUI-04: the trigger function, nobody calls it
          "live_alert_enqueue", // LIVE2: the trigger functions, nobody calls them
          "live_dispatch_pause_enqueue", // ZA6 (0189)
          "round_stop_joined", // ZA6 (0189)
          "live_status_enqueue",
          "mission_live_driver", // LIVE3: the trigger function, nobody calls it
          "staff_totp_enrol",
          "staff_totp_reset",
          "staff_invitation_sendable", // #438: the worker only
          "staff_alert_items", // RA7: internal
          "live_alert_update_enqueue", // RA7: the trigger function, nobody calls it
          "live_claim_enqueue", // BO-12 (0188): the trigger of the claims, writes claim.changed
          "run_staff_alerts", // RA7: the worker only
          "run_weight_price_alerts", // BO-01 R208 (0129): the worker only
          "run_claim_answer_alerts", // BO-16 R804 (0137): the worker only
          "run_vehicle_paper_alerts", // GES-03 (0142): the worker only
        ].includes(f.proname),
        ro: false,
        worker:
          f.proname === "staff_invitation_sendable" || // #438
          f.proname === "sms_tracking_payload" ||
          f.proname === "sms_weight_payload" || // BOR6
          f.proname === "email_order_payload" ||
          f.proname === "email_contact_receipt_payload" || // FE-06 (0164)
          f.proname === "email_held_alert" || // CLX4 (0159)
          f.proname === "sms_held_alert" || // ZA8 (0195)
          f.proname === "push_payload" || // CLX6 (0135)
          f.proname === "drop_push_subscription" ||
          f.proname === "sms_order_payload" ||
          f.proname === "sms_slot_payload" ||
          f.proname === "sms_recurring_payload" || // CMD-11 (0181)
          f.proname === "recurring_orders_due" ||
          f.proname === "purge_recipient_positions" ||
          f.proname === "mint_recipient_link" ||
          f.proname === "run_offer_timeouts" ||
          f.proname === "dispatch_offers_due" || // BO-15 (0132)
          f.proname === "dispatch_offer_order" ||
          f.proname === "run_no_driver_alerts" ||
          f.proname === "run_confirmation_alerts" || // BOR4
          f.proname === "run_staff_alerts" || // RA7
          f.proname === "run_weight_price_alerts" || // BO-01 R208 (0129)
          f.proname === "run_claim_answer_alerts" || // BO-16 R804 (0137)
          f.proname === "run_vehicle_paper_alerts" || // GES-03 (0142)
          f.proname === "recipient_return_candidates" || // GH-38 SUI-04
          f.proname === "recipient_return_parcel" ||
          f.proname === "recipient_retry_left" ||
          f.proname === "recipient_return_snapshot",
      });
      expect(f.cfg, f.proname).toContain("search_path=pg_catalog, core");
    }
  });

  it("R101: fastgo_app cannot execute account_for_login (login_account is the door, migration 0010)", async () => {
    const r = await q(
      "select has_function_privilege('fastgo_app', 'core.account_for_login(text,text)', 'EXECUTE') as app, has_function_privilege('fastgo_app', 'core.login_account(text,text)', 'EXECUTE') as door",
    );
    expect(r.rows).toEqual([{ app: false, door: true }]);
  });

  it("R405: tracking returns state, dates and zone names, and nothing personal", async () => {
    const zone = randomUUID();
    await q(
      "insert into core.zones (id, name, name_ar, name_en) values ($1, 'Tunis', 'تونس', 'Tunis')",
      [zone],
    );
    await q("update core.addresses set zone_id = $1 where id = $2", [zone, ids.addressA]);
    const res = await app().withActor(nobody, (tx) =>
      tx.execute(sql`select core.tracking('FG-AAAA-0001', 'fr') as t`),
    );
    const t = (res.rows[0] as { t: Record<string, unknown> }).t;
    // GH-22: the keys of the contract's PublicTracking (the zones come from the addresses of an order with no quote).
    expect(Object.keys(t).sort()).toEqual([
      "eta_at",
      "eta_from",
      "from_city",
      "history",
      "parcel_count",
      "parcel_outcomes",
      "status",
      "to_city",
    ]);
    expect(t).toMatchObject({
      status: "received",
      from_city: "Tunis",
      to_city: null,
      eta_at: null,
      eta_from: null,
    });
    const text = JSON.stringify(t);
    for (const secret of ["Rue Test A", "Destinataire", "+216", "48500", "POINT"])
      expect(text).not.toContain(secret);
    const none = await app().withActor(nobody, (tx) =>
      tx.execute(sql`select core.tracking('FG-ZZZZ-9999', 'fr') as t`),
    );
    expect((none.rows[0] as { t: unknown }).t).toBeNull();
  });

  it("R406: recipient_link finds a live link and returns nothing once it has expired", async () => {
    await q(
      `insert into core.recipient_links (order_id, token_hash, locale, expires_at) values
               ($1, 'live-hash', 'ar', now() + interval '1 hour'), ($1, 'dead-hash', 'fr', now() - interval '1 second')`,
      [orderB],
    );
    const at = new Date();
    const live = await app().withActor(nobody, (tx) =>
      tx.execute(sql`select * from core.recipient_link('live-hash', ${at}::timestamptz)`),
    );
    expect(live.rows).toMatchObject([{ tracking_number: "FG-BBBB-0002", locale: "ar" }]);
    const dead = await app().withActor(nobody, (tx) =>
      tx.execute(sql`select * from core.recipient_link('dead-hash', ${at}::timestamptz)`),
    );
    expect(dead.rows).toEqual([]);
  });

  // The trigger stamps ended_at with now() when the status enters an end state; the test moves that
  // stamp to a fixed date (status unchanged, so the trigger leaves it alone) to test the 24 h rule.
  async function deliveredOrder(tracking: string, hash: string, endedAt: Date) {
    const order = randomUUID();
    await q(
      `insert into core.orders (id, tracking_number, owner_company_id, service, payment_mode, freight_payer,
                                total_millimes, pickup_address_id, recipient_id)
       values ($1, $2, $3, 'standard', 'cashPickup', 'sender', 0, $4, $5)`,
      [order, tracking, ids.companyA, ids.addressA, recipientA],
    );
    await q("update core.orders set status = 'delivered' where id = $1", [order]);
    await q("update core.orders set ended_at = $2 where id = $1", [order, endedAt]);
    await q(
      `insert into core.recipient_links (order_id, token_hash, expires_at) values ($1, $2, $3)`,
      [order, hash, new Date("2027-01-01T00:00:00Z")],
    );
    return order;
  }
  const findLink = (hash: string, when: Date) =>
    app().withActor(nobody, (tx) =>
      tx.execute(sql`select * from core.recipient_link(${hash}, ${when}::timestamptz)`),
    );

  it("R406: a delivered order with a live link returns no row once 24 h have passed", async () => {
    const delivered = new Date("2026-11-10T10:00:00Z");
    await deliveredOrder("FG-DLVR-0001", "delivered-hash", delivered);
    const at = (h: number) => new Date(delivered.getTime() + h * 3_600_000);
    expect((await findLink("delivered-hash", at(23))).rows).toMatchObject([
      { tracking_number: "FG-DLVR-0001" },
    ]);
    expect((await findLink("delivered-hash", at(25))).rows).toEqual([]);
  });

  it("R406: a staff edit after delivery does not reopen the link", async () => {
    const delivered = new Date("2026-11-10T10:00:00Z");
    const order = await deliveredOrder("FG-DLVR-0002", "edited-hash", delivered);
    const later = new Date(delivered.getTime() + 25 * 3_600_000);
    expect((await findLink("edited-hash", later)).rows).toEqual([]);
    // An agent edits the order after delivery: updated_at moves to now, ended_at must not.
    await app().withActor(staff("agent"), (tx) =>
      tx.execute(sql`update core.orders set recipient_id = recipient_id where id = ${order}`),
    );
    const row = (await q("select ended_at, updated_at from core.orders where id = $1", [order]))
      .rows[0];
    expect(row.ended_at).toEqual(delivered);
    expect(row.updated_at.getTime()).toBeGreaterThan(delivered.getTime());
    expect((await findLink("edited-hash", later)).rows).toEqual([]);
    // Right after the edit's own clock the link is still closed: the 24 h count from ended_at, not updated_at.
    expect((await findLink("edited-hash", new Date(row.updated_at.getTime() + 1000))).rows).toEqual(
      [],
    );
  });

  it("account_for_login (no longer callable by the app) takes exactly one identifier and returns phone_verified_at", async () => {
    const a = app();
    await expectDbError(
      q("select * from core.account_for_login('+21620000051', 'c@example.test')"),
      /exactly one/,
    );
    await expectDbError(q("select * from core.account_for_login(null, null)"), /exactly one/);
    await a.withActor(nobody, (tx) =>
      tx.execute(
        sql`select * from core.create_account('individual', 'Client Test D', '+21620000051', null, 'h')`,
      ),
    );
    const r = await q("select * from core.account_for_login('+21620000051', null)");
    expect(r.rows).toHaveLength(1);
    expect(Object.keys(r.rows[0] as object)).toContain("phone_verified_at");
  });

  it("create_account needs a role and a phone number", async () => {
    const a = app();
    await expectDbError(
      a.withActor(nobody, (tx) =>
        tx.execute(sql`select * from core.create_account(null, 'Z', '+21620000041', null, 'h')`),
      ),
      /cannot sign up/,
    );
    await expectDbError(
      a.withActor(nobody, (tx) =>
        tx.execute(sql`select * from core.create_account('individual', 'Z', null, null, 'h')`),
      ),
      /phone number is required/,
    );
  });

  it("create_account signs up an individual or a merchant, refuses staff roles, and login finds them", async () => {
    const a = app();
    const made = await a.withActor(nobody, (tx) =>
      tx.execute(sql`select * from core.create_account('merchant', 'Marchand Test C', '+21620000031',
                       'C@Example.test', 'argon2-test', 'fr', 'Boutique Test C')`),
    );
    const row = made.rows[0] as { new_account_id: string; new_company_id: string };
    expect(row.new_company_id).toBeTruthy();
    const byEmail = () =>
      a.withActor(nobody, (tx) =>
        tx.execute(sql`select * from core.login_account(null, 'c@example.test')`),
      );
    // SEC4 (0218): an e-mail finds the account once it is proved
    expect((await byEmail()).rows).toEqual([]);
    await q("update core.accounts set email_verified_at = now() where id = $1", [
      row.new_account_id,
    ]);
    const login = await byEmail();
    expect(login.rows).toMatchObject([
      {
        id: row.new_account_id,
        role: "merchant",
        company_id: row.new_company_id,
        password_hash: "argon2-test",
      },
    ]);
    await expectDbError(
      a.withActor(nobody, (tx) =>
        tx.execute(sql`select * from core.create_account('admin', 'X', '+21620000032', null, 'h')`),
      ),
      /cannot sign up/,
    );
    await expectDbError(
      a.withActor(nobody, (tx) =>
        tx.execute(
          sql`select * from core.create_account('individual', 'Y', '+21620000031', null, 'h')`,
        ),
      ),
      /unique|duplicate/,
    );
    // Nothing was left behind by the refused calls.
    expect(
      (await q("select count(*)::int as n from core.accounts where phone_e164 in ('+21620000032')"))
        .rows[0].n,
    ).toBe(0);
  });
});

// RV-21: a customer or merchant never gets a raw write on a status, money, owner or tracking column.
describe("RV-21: protected columns", () => {
  let n = 0;
  /** A fresh order and parcel, written as the superuser, so a test can change them without touching the others. */
  const fresh = async (
    status = "received",
    company = ids.companyA,
    address = ids.addressA,
    recipient = recipientA,
  ) => {
    n += 1;
    const order = randomUUID();
    const parcel = randomUUID();
    const tracking = `FG-F${String(n).padStart(3, "0")}-0000`;
    await q(
      `insert into core.orders (id, tracking_number, owner_company_id, service, payment_mode, freight_payer,
                                total_millimes, pickup_address_id, recipient_id, status)
       values ($1, $2, $3, 'standard', 'cashPickup', 'sender', 48500, $4, $5, 'received')`,
      [order, tracking, company, address, recipient],
    );
    // GH-187 (0023): a COD parcel is inserted while its order is `received` (S2) and has the strongest proof level (S3), as
    // createOrder writes it; the order moves to the asked status after.
    await q(
      `insert into core.parcels (id, order_id, size, weight_declared_g, cod_millimes, declared_value_millimes, proof_level)
       values ($1, $2, 'small', 800, 20000, 30000, 'codeOrAgentPhoneWithSignatureAndPhoto')`,
      [parcel, order],
    );
    if (status !== "received")
      await q("update core.orders set status = $2 where id = $1", [order, status]);
    return { order, parcel, tracking };
  };
  const orderRow = async (id: string) =>
    (await q("select * from core.orders where id = $1", [id])).rows[0];
  const parcelRow = async (id: string) =>
    (await q("select * from core.parcels where id = $1", [id])).rows[0];
  const rowCount = (r: unknown) => (r as { rowCount: number | null }).rowCount;
  const app = () => open(db.url("fastgo_app"));
  const A = () => merchant(ids.userA, ids.companyA);

  describe("orders", () => {
    // [column, a valid value for it, granted to the app login?]
    const columns: Array<[string, string, boolean]> = [
      ["id", "gen_random_uuid()", false],
      ["tracking_number", "'FG-HACK-0001'", false],
      ["owner_account_id", "null::uuid", false],
      ["owner_company_id", `'${randomUUID()}'::uuid`, false],
      ["created_by", "null::uuid", false],
      ["idempotency_scope", "'x'", false],
      ["service", "'standard'", false],
      ["payment_mode", "'cashPickup'", false],
      ["freight_payer", "'recipient'", false],
      ["recipient_locale", "'ar'", false],
      ["return_fee_millimes", "1", false], // INV4 (0069): the fee the order announced, filled by the database
      ["travel_fee_millimes", "1", false], // BOR5 (0094): the same for the travel fee
      ["retry_fee_millimes", "1", false], // RA3 (0107): and for the fee of a new delivery attempt
      ["total_millimes", "1", false],
      ["created_at", "now()", false],
      ["updated_at", "now() + interval '1 day'", false],
      ["ended_at", "now()", false],
      ["status", "'delivered'", false], // GH-22 RV-21: no UPDATE grant any more, for any role
      ["pickup_address_id", "null::uuid", true],
      ["recipient_id", "null::uuid", true],
      // GH-22 (migration 0011): written once at creation, by nobody afterwards.
      ["quote_id", "gen_random_uuid()", false],
      ["lines", "'[]'::jsonb", false],
      ["null_lines", "'{}'::text[]", false],
      ["price_list_valid_from", "now()", false],
      // ADM2 (0083): the grid of the order, written once at creation.
      ["price_list_id", "null::uuid", false],
      // ADM4 (0092): the surcharges by name, written at creation and by core.edit_order.
      ["surcharges", "'[]'::jsonb", false],
      ["departure_zone_id", "null::uuid", false],
      ["arrival_zone_id", "null::uuid", false],
      ["address_unconfirmed", "true", false],
      ["sender_name", "'X'", false],
      ["sender_phone", "'+21620000000'", false],
      ["pickup_slot_start", "now()", false],
      ["pickup_slot_end", "now()", false],
      ["delivery_slot_start", "now()", false],
      ["delivery_slot_end", "now()", false],
      ["delivery_instructions", "'X'", false],
      ["content", "'X'", false],
      ["fragile", "true", false],
      ["packaging", "true", false],
      ["declared_value_millimes", "1", false],
      ["freight_payer_accepted", "true", false],
      ["terms_accepted_at", "now()", false],
      ["idempotency_body_hash", "'x'", false],
      // GH-22 (0012): written by the definers only.
      ["canceled_at", "now()", false],
      ["cancel_fee", "'none'", false],
      ["cancel_fee_millimes", "1", false],
      ["canceled_by", "null::uuid", false],
      // RA6 (0112, R209): written by core.hold_order only.
      ["hold_reasons", "'{}'", false],
      // CMD-10 (0131): set at creation, frozen.
      ["promo_code_id", "null::uuid", false],
      // QA5 (0167): the shop's own order number, set at creation.
      ["shop_reference", "'X'", false],
      // ZA3 (0192): the delivery values the order was told, written by the database only.
      ["delivery_attempts_max", "9", false],
      ["recipient_answer_hours", "9", false],
      ["depot_keeping_hours", "9", false],
      ["code_value_threshold_millimes", "1", false],
      // ZA4 (0194): the gap, the report delay and the cap the order keeps, written by the database only.
      ["weight_tolerance_flat_g", "9", false],
      ["weight_tolerance_flat_up_to_g", "9", false],
      ["weight_tolerance_percent", "9", false],
      ["claim_report_delay_hours", "9", false],
      ["claim_flat_cap_millimes", "1", false],
    ];
    it("lists every column of the table, so a new column cannot be forgotten", async () => {
      const r = await q(
        "select column_name from information_schema.columns where table_schema = 'core' and table_name = 'orders'",
      );
      expect(r.rows.map((c) => c.column_name).sort()).toEqual(columns.map(([c]) => c).sort());
    });
    it.each(columns)(
      "a merchant cannot update %s on their own order (%s, granted: %s)",
      async (column, value, granted) => {
        const { order } = await fresh();
        const before = await orderRow(order);
        const update = app().withActor(A(), (tx) =>
          tx.execute(sql.raw(`update core.orders set ${column} = ${value} where id = '${order}'`)),
        );
        if (granted) {
          // The column is granted to the login but the policy is staff only: no error, no row.
          expect(rowCount(await update)).toBe(0);
        } else {
          await expectDbError(update, /permission denied/);
        }
        expect(await orderRow(order)).toEqual(before);
      },
    );
    it("an agent cannot re-point an order to another company's recipient or address", async () => {
      const { order } = await fresh();
      const before = await orderRow(order);
      await expectDbError(
        app().withActor(staff("agent"), (tx) =>
          tx.execute(sql`update core.orders set recipient_id = ${recipientB} where id = ${order}`),
        ),
        /foreign key/,
      );
      await expectDbError(
        app().withActor(staff("agent"), (tx) =>
          tx.execute(
            sql`update core.orders set pickup_address_id = ${ids.addressB} where id = ${order}`,
          ),
        ),
        /foreign key/,
      );
      expect(await orderRow(order)).toEqual(before);
    });
    it("GH-22 RV-21: not even an agent updates the status through the app login any more (the definers move it)", async () => {
      const { order } = await fresh();
      await expectDbError(
        app().withActor(staff("agent"), (tx) =>
          tx.execute(sql`update core.orders set status = 'confirmed' where id = ${order}`),
        ),
        /permission denied/,
      );
      expect((await orderRow(order)).status).toBe("received");
      // CONTROL: the two keys an agent may correct are still granted
      const r = await app().withActor(staff("agent"), (tx) =>
        tx.execute(sql`update core.orders set recipient_id = recipient_id where id = ${order}`),
      );
      expect(rowCount(r)).toBe(1);
    });
    it("tracking number, owner and creator never change, whoever writes", async () => {
      const { order } = await fresh();
      for (const set of [
        "tracking_number = 'FG-NEW0-0001'",
        `owner_company_id = '${ids.companyB}'`,
        `created_by = '${staffId}'`,
      ]) {
        await expect(
          q(`update core.orders set ${set} where id = $1`, [order]),
          set,
        ).rejects.toThrow(/never change/);
      }
    });
    it("a merchant inserts an order with themselves as creator, and nobody else", async () => {
      const insert = (tracking: string, createdBy: string) =>
        app().withActor(A(), (tx) =>
          tx.execute(sql`insert into core.orders (tracking_number, owner_company_id, created_by, service, payment_mode,
                           freight_payer, total_millimes, pickup_address_id, recipient_id)
                         values (${tracking}, ${ids.companyA}, ${createdBy}, 'standard', 'cashPickup', 'sender', 0,
                                 ${ids.addressA}, ${recipientA})`),
        );
      await expectDbError(insert("FG-INSR-0002", ids.userB), /row-level security/);
      expect(rowCount(await insert("FG-INSR-0003", ids.userA))).toBe(1);
      expect(
        (
          await q(
            "select count(*)::int as n from core.orders where tracking_number = 'FG-INSR-0002'",
          )
        ).rows[0].n,
      ).toBe(0);
    });
    // RV-21 round 2: INSERT is granted by column too, so a merchant cannot backdate an order or pick its status.
    it.each([
      ["id", "gen_random_uuid()"],
      ["status", "'received'"],
      ["created_at", "now() - interval '30 days'"],
      ["updated_at", "now() - interval '30 days'"],
      ["ended_at", "now()"],
    ])("a merchant cannot set %s when creating an order (%s)", async (column, value) => {
      const tracking = `FG-INS${column.length}-${String(n++).padStart(4, "0")}`
        .toUpperCase()
        .slice(0, 12);
      await expectDbError(
        app().withActor(A(), (tx) =>
          tx.execute(
            sql.raw(`insert into core.orders (tracking_number, owner_company_id, created_by, service, payment_mode,
                       freight_payer, total_millimes, pickup_address_id, recipient_id, ${column})
                     values ('${tracking}', '${ids.companyA}', '${ids.userA}', 'standard', 'cashPickup', 'sender', 0,
                             '${ids.addressA}', '${recipientA}', ${value})`),
          ),
        ),
        /permission denied/,
      );
      expect(
        (
          await q("select count(*)::int as n from core.orders where tracking_number = $1", [
            tracking,
          ])
        ).rows[0].n,
      ).toBe(0);
    });
    it("CONTROL: the granted columns insert, the others take their default (a fresh status and clock)", async () => {
      const r = await app().withActor(A(), (tx) =>
        tx.execute(sql`insert into core.orders (tracking_number, owner_company_id, created_by, service, payment_mode,
                         freight_payer, total_millimes, pickup_address_id, recipient_id)
                       values ('FG-CTRL-0001', ${ids.companyA}, ${ids.userA}, 'standard', 'cashPickup', 'sender', 0,
                               ${ids.addressA}, ${recipientA})
                       returning status, ended_at, created_at = updated_at as same_clock`),
      );
      expect(r.rows).toEqual([{ status: "received", ended_at: null, same_clock: true }]);
    });
    it("updated_at moves on every update and ended_at is set by the trigger when the status ends", async () => {
      const { order } = await fresh("confirmed");
      const before = await orderRow(order);
      expect(before.ended_at).toBeNull();
      // JS dates keep milliseconds only, Postgres keeps microseconds: two updates in the same millisecond would read
      // as equal here. Wait a few ms so that "moves" is measurable (flaky on CI otherwise, #269).
      const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
      await tick();
      // The status is moved by the owner of the tables here (the app login cannot, GH-22 RV-21): the trigger is the same.
      await q("update core.orders set status = 'delivered' where id = $1", [order]);
      const after = await orderRow(order);
      expect(after.ended_at).not.toBeNull();
      expect(after.updated_at.getTime()).toBeGreaterThan(before.updated_at.getTime());
      // A later edit moves updated_at, never ended_at.
      await tick();
      await app().withActor(staff("agent"), (tx) =>
        tx.execute(sql`update core.orders set recipient_id = recipient_id where id = ${order}`),
      );
      const edited = await orderRow(order);
      expect(edited.ended_at).toEqual(after.ended_at);
      expect(edited.updated_at.getTime()).toBeGreaterThan(after.updated_at.getTime());
    });
    it("a merchant listing reads orders through the owner indexes", async () => {
      // Enough rows for the planner to prefer an index, and the sequential scan switched off so the test
      // fails only if the policy hides the owner test from the planner.
      await q(
        `insert into core.orders (tracking_number, owner_company_id, service, payment_mode, freight_payer,
                                  total_millimes, pickup_address_id, recipient_id)
         select 'FG-X' || lpad(g::text, 3, '0') || '-0000', $1, 'standard', 'cashPickup', 'sender', 0, $2, $3
           from generate_series(1, 300) g`,
        [ids.companyB, ids.addressB, recipientB],
      );
      await q("analyze core.orders");
      const plan = await app().withActor(merchant(ids.userB, ids.companyB), async (tx) => {
        await tx.execute(sql`set local enable_seqscan = off`);
        const r = await tx.execute(
          sql`explain select id from core.orders where owner_company_id = ${ids.companyB} order by created_at desc limit 10`,
        );
        return (r.rows as Array<Record<string, string>>).map((x) => x["QUERY PLAN"]).join("\n");
      });
      expect(plan).toMatch(/orders_owner_company/);
    });
  });

  describe("parcels", () => {
    const columns: Array<[string, string, boolean]> = [
      ["id", "gen_random_uuid()", false],
      ["order_id", `'${randomUUID()}'::uuid`, false],
      ["created_at", "now()", false],
      ["barcode", "'GF000001'", true],
      ["size", "'large'", true],
      ["weight_declared_g", "1", true],
      ["recover_from", "null", false], // WA5 (0202): set and cleared by the definers only
      ["recovered_at", "now()", false], // WA5 (0202)
      ["weight_measured_g", "1", true],
      ["declared_value_millimes", "1", true],
      ["cod_millimes", "1", false], // GH-26 RV-21 (0028) and GH-187 (0023): no UPDATE grant, frozen at order time
      ["proof_level", "'codeOrPhotoWithPosition'", true],
      ["attempts", "1", false], // GH-26 R5 (0028): only the trigger counts, the login has no right on it
      ["updated_at", "now() + interval '1 day'", false],
      ["status", "'delivered'", false], // GH-22 RV-01: no longer granted: the definers move it
      ["position", "9", false], // GH-22: set once, at creation
      ["return_fault", "'none'", false], // INV4 (0069): set by hand_back_parcel only
    ];
    it("lists every column of the table", async () => {
      const r = await q(
        "select column_name from information_schema.columns where table_schema = 'core' and table_name = 'parcels'",
      );
      expect(r.rows.map((c) => c.column_name).sort()).toEqual(columns.map(([c]) => c).sort());
    });
    it.each(columns)(
      "a merchant cannot update %s on a parcel of their order (granted to the login: %s)",
      async (column, value, granted) => {
        const { parcel } = await fresh();
        const before = await parcelRow(parcel);
        const update = app().withActor(A(), (tx) =>
          tx.execute(
            sql.raw(`update core.parcels set ${column} = ${value} where id = '${parcel}'`),
          ),
        );
        if (granted) expect(rowCount(await update)).toBe(0);
        else await expectDbError(update, /permission denied/);
        expect(await parcelRow(parcel)).toEqual(before);
      },
    );
    it("a merchant adds a parcel while the order is received, never after, and never sets the status", async () => {
      const open1 = await fresh("received");
      const done = await fresh("delivered");
      const insert = (order: string, extra = "") =>
        app().withActor(A(), (tx) =>
          tx.execute(
            sql.raw(`insert into core.parcels (order_id, size, weight_declared_g, proof_level${extra ? ", status" : ""})
                              values ('${order}', 'small', 500, 'codeOrPhotoWithPosition'${extra ? `, ${extra}` : ""})`),
          ),
        );
      expect(rowCount(await insert(open1.order))).toBe(1);
      await expectDbError(insert(done.order), /row-level security/);
      await expectDbError(insert(open1.order, "'delivered'"), /permission denied/);
      expect(
        (await q("select count(*)::int as n from core.parcels where order_id = $1", [done.order]))
          .rows[0].n,
      ).toBe(1);
    });
    it("GH-96 RV-21: only the owner or staff who move orders add a parcel to a received order", async () => {
      const insert = (actor: Actor, order: string) =>
        app().withActor(actor, (tx) =>
          tx.execute(sql`insert into core.parcels (order_id, size, weight_declared_g, proof_level)
                         values (${order}, 'small', 500, 'codeOrPhotoWithPosition')`),
        );
      const count = async (order: string) =>
        (await q("select count(*)::int as n from core.parcels where order_id = $1", [order]))
          .rows[0].n;
      // Customer service reads every order but does not move them: refused.
      const cs = await fresh("received");
      await expectDbError(insert(staff("customer_service"), cs.order), /row-level security/);
      expect(await count(cs.order)).toBe(1);
      // Another merchant: refused (the order is not even visible to them).
      const other = await fresh("received");
      await expectDbError(
        insert(merchant(ids.userB, ids.companyB), other.order),
        /row-level security/,
      );
      expect(await count(other.order)).toBe(1);
      // CONTROL: the owner and operations are allowed.
      const own = await fresh("received");
      expect(rowCount(await insert(A(), own.order))).toBe(1);
      expect(rowCount(await insert(staff("operations"), own.order))).toBe(1);
      expect(await count(own.order)).toBe(3);
    });
    it("staff cannot change the money of a parcel once the order is confirmed, and a parcel never changes order", async () => {
      const { order, parcel } = await fresh("confirmed");
      const before = await parcelRow(parcel);
      // GH-187 (0023): the COD has no UPDATE grant any more, whatever the state; the declared value is frozen by parcels_freeze.
      for (const [set, refusal] of [
        ["cod_millimes = 5", /permission denied/],
        ["declared_value_millimes = 5", /frozen/],
      ] as const) {
        await expectDbError(
          app().withActor(staff("agent"), (tx) =>
            tx.execute(sql.raw(`update core.parcels set ${set} where id = '${parcel}'`)),
          ),
          refusal,
        );
      }
      const other = await fresh("received");
      await expect(
        q("update core.parcels set order_id = $1 where id = $2", [other.order, parcel]),
      ).rejects.toThrow(/stays on its order/);
      expect(await parcelRow(parcel)).toEqual(before);
      // CONTROL: before confirmation the declared value may change; the COD may not (GH-187: set at order time only).
      const open1 = await fresh("received");
      const ok = await app().withActor(staff("agent"), (tx) =>
        tx.execute(
          sql`update core.parcels set declared_value_millimes = 5 where id = ${open1.parcel}`,
        ),
      );
      expect(rowCount(ok)).toBe(1);
      await expectDbError(
        app().withActor(staff("agent"), (tx) =>
          tx.execute(sql`update core.parcels set cod_millimes = 5 where id = ${open1.parcel}`),
        ),
        /permission denied/,
      );
      expect(order).toBeTruthy();
    });
  });

  describe("status_events", () => {
    it("GH-96: the app reads status and time of an event, never the driver position or the actor", async () => {
      const { order } = await fresh();
      await q(
        `insert into core.status_events (order_id, subject_type, subject_id, to_status, actor_id, location)
         values ($1, 'order', $1, 'confirmed', $2, 'SRID=4326;POINT(10.18 36.8)')`,
        [order, staffId],
      );
      for (const column of ["location", "actor_id"]) {
        for (const actor of [A(), staff("admin")]) {
          await expectDbError(
            app().withActor(actor, (tx) =>
              tx.execute(
                sql.raw(`select ${column} from core.status_events where order_id = '${order}'`),
              ),
            ),
            /permission denied/,
          );
        }
      }
      // CONTROL: status and time stay readable by the owner.
      const ok = await app().withActor(A(), (tx) =>
        tx.execute(
          sql`select to_status, occurred_at from core.status_events where order_id = ${order}`,
        ),
      );
      expect((ok.rows as { to_status: string }[]).map((r) => r.to_status)).toContain("confirmed");
    });
    it("a merchant cannot write a `delivered` event, and the tracking does not move", async () => {
      const { order, tracking } = await fresh();
      await expectDbError(
        app().withActor(A(), (tx) =>
          tx.execute(sql`insert into core.status_events (order_id, subject_type, subject_id, to_status, actor_id)
                         values (${order}, 'order', ${order}, 'delivered', ${ids.userA})`),
        ),
        /permission denied/, // GH-26 S4: the login has no INSERT on the history at all (it was a row-level security refusal before)
      );
      expect(
        (await q("select count(*)::int as n from core.status_events where order_id = $1", [order]))
          .rows[0].n,
      ).toBe(0);
      const t = await app().withActor({ userId: "", accountId: "", role: "individual" }, (tx) =>
        tx.execute(sql`select core.tracking(${tracking}, 'fr') as t`),
      );
      expect((t.rows[0] as { t: { status: string } }).t.status).toBe("received");
    });
  });

  describe("companies", () => {
    it("a merchant cannot change the status or the tax number of their company", async () => {
      const before = (
        await q("select status, tax_number from core.companies where id = $1", [ids.companyA])
      ).rows[0];
      for (const set of ["status = 'suspended'", "tax_number = '1234567/A/M/000'"]) {
        await expectDbError(
          app().withActor(A(), (tx) =>
            tx.execute(sql.raw(`update core.companies set ${set} where id = '${ids.companyA}'`)),
          ),
          /staff only/,
        );
      }
      expect(
        (await q("select status, tax_number from core.companies where id = $1", [ids.companyA]))
          .rows[0],
      ).toEqual(before);
    });
  });

  describe("delivery codes", () => {
    it("the app has no INSERT on delivery_codes, whoever it acts for (0047, RV-21: the API makes the codes through make_delivery_codes); the hash is never readable", async () => {
      const open1 = await fresh("received");
      const insert = (parcel: string, actor: Actor) =>
        app().withActor(actor, (tx) =>
          tx.execute(sql`insert into core.delivery_codes (parcel_id, code_hash, expires_at)
                         values (${parcel}, 'hmac-owner', now() + interval '1 day')`),
        );
      await expectDbError(insert(open1.parcel, A()), /permission denied/);
      await expectDbError(insert(open1.parcel, staff("customer_service")), /permission denied/);
      await expectDbError(insert(open1.parcel, staff("admin")), /permission denied/);
      expect(
        (
          await q("select count(*)::int as n from core.delivery_codes where parcel_id = $1", [
            open1.parcel,
          ])
        ).rows[0].n,
      ).toBe(0);
      await q(
        `insert into core.delivery_codes (parcel_id, code_hash, expires_at) values ($1, 'hmac-owner', now() + interval '1 day')`,
        [open1.parcel],
      );
      // The Drizzle column set leaves the hash out; a plain select of the table does not work as the app.
      const ok = await app().withActor(staff("agent"), (tx) =>
        tx
          .select(tables.deliveryCodeColumns)
          .from(tables.deliveryCodes)
          .where(sql`parcel_id = ${open1.parcel}`),
      );
      expect(ok).toHaveLength(1);
      expect(ok[0]).not.toHaveProperty("codeHash");
      await expectDbError(
        app().withActor(staff("agent"), (tx) => tx.select().from(tables.deliveryCodes)),
        /permission denied/,
      );
    });
  });

  describe("hash-free column sets", () => {
    it("accountColumns and recipientLinkColumns select as the app, the full table does not", async () => {
      const admin = staff("admin");
      const accounts = await app().withActor(admin, (tx) =>
        tx.select(tables.accountColumns).from(tables.accounts),
      );
      expect(accounts.length).toBeGreaterThan(0);
      for (const a of accounts) expect(a).not.toHaveProperty("passwordHash");
      const links = await app().withActor(admin, (tx) =>
        tx.select(tables.recipientLinkColumns).from(tables.recipientLinks),
      );
      for (const l of links) expect(l).not.toHaveProperty("tokenHash");
      await expectDbError(
        app().withActor(admin, (tx) => tx.select().from(tables.accounts)),
        /permission denied/,
      );
    });
  });
});
