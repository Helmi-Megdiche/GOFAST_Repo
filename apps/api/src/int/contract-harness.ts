import { execFile } from "node:child_process";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { afterAll, beforeAll, expect } from "vitest";
import { parse } from "yaml";
import { JoseGoogleVerifier } from "../auth/google.ts";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { bankOptions } from "../bank/wiring.ts";
import { campaignsOptions } from "../campaigns/wiring.ts";
import { cashOptions } from "../cash/wiring.ts";
import { invoicesOptions } from "../invoices/wiring.ts";
import { paymentsOptions } from "../payments/wiring.ts";
import { refundsOptions } from "../refunds/wiring.ts";
import { apiKeyHash } from "../merchants/partner/partner-keys.ts";
import { merchantsOptions } from "../merchants/wiring.ts";
import { customersOptions } from "../customers/wiring.ts";
import { Keys } from "../auth/crypto.ts";
import { Passwords } from "../auth/password.ts";
import { Db } from "../db/index.ts";
import { enrol } from "../driver/enrol-cli.ts";
import { driverApplicationsOptions } from "../driver-applications/wiring.ts";
import { documentsOptions } from "../documents/wiring.ts";
import { fleetOptions } from "../fleet/wiring.ts";
import { driverOptions } from "../driver/wiring.ts";
import { bundledSpecPath } from "../http/spec.ts";
import { claimsOptions } from "../claims/wiring.ts";
import { contactOptions } from "../contact/wiring.ts";
import { clientErrorsOptions } from "../errors/wiring.ts";
import { MemoryFileStore } from "../files/file-store.ts";
import { FakeScanner } from "../files/scan.ts";
import { meOptions } from "../me/wiring.ts";
import { usersOptions } from "../users/wiring.ts";
import { FakeCallBridge } from "../orders/call-bridge.ts";
import { ordersOptions } from "../orders/wiring.ts";
import { alertsOptions } from "../alerts/wiring.ts";
import { auditOptions } from "../audit/wiring.ts";
import { zonesOptions } from "../zones/wiring.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import { approveContract } from "./approve-contract.ts";
import { account as cashAccount, asApp, individual, seedMission, seedOrder } from "./cash-seed.ts";
import { seedMerchants, stagingEnrol, startRedis, startTestDb, type TestDb } from "./harness.ts";

/**
 * The seeded API that the Schemathesis runs test (`contract.int.test.ts` and `contract-*.int.test.ts`). One file per area, so the files run side by side: in one
 * file the runs waited for each other and took 16 of the 19 minutes of the job (CI6). Runs that read what another run wrote stay in the
 * same file, in order (the claims of the customer, then the claim queue of staff).
 */
process.env.MSYS_NO_PATHCONV = "1";
const run = promisify(execFile);
let app: NestFastifyApplication;
let port: number;
let testDb: TestDb;
let db: Db;
let redis: Redis;
let stopRedis: () => Promise<void>;
export const ORIGIN = "https://gofast.example";
/** PRO-08: the Shopify app of the runs, its shop (connected by the key `partnerKey`) and one refused order of it. */
export const SHOPIFY_APP = {
  clientId: "contract-client",
  clientSecret: "contract-secret-of-32-characters-at-least",
};
export const SHOPIFY_SHOP = "contrat.myshopify.com";
export const SHOPIFY_ORDER = "5b0b3c52-0c56-4a8e-9a57-1c9f3a0d7e11";
// The tracking number the contract gives as an example (common.yaml): Schemathesis tries examples first, so with this order in
// the database the 200 answer is tested too, not only the 404.
const EXAMPLE_TRACKING = "FG-7K4M-2QXP";

/** What the runs of a file need: filled by `startContractApi`, before the first test. */
export const c = {
  holderAccount: "",
  holderCookie: "",
  closerAccount: "",
  closerCookie: "",
  appBearer: "",
  sessionCookie: "",
  staffCookie: "",
  driverBearer: "",
  // A second driver, for the run that removes phones only: removing a phone ends its session, and every later run with it would answer 401.
  phoneBearer: "",
  /** LIV-01: a driver whose PIN the generator may try: its wrong PINs lock nobody else. */
  pinBearer: "",
  logisticsCookie: "",
  claimsStaffCookie: "",
  cashierCookie: "",
  /** XA4: an admin of a merchant company, and a live API key of theirs. */
  merchantCookie: "",
  partnerKey: "",
  accountantCookie: "",
  adminCookie: "",
  testDb: undefined as unknown as TestDb,
  // ESP-07: a new delivery under way with a message of each side, of the customer of `sessionCookie` and of a new driver. Made just before
  // its run: the earlier runs of a file cancel or move the orders and missions they list. Also forgets
  // the 20 messages a minute of both.
  seedChat: async (): Promise<{ order: string; mission: string; bearer: string }> => ({
    order: "",
    mission: "",
    bearer: "",
  }),
  resetChatLimits: async () => {},
};

/** A staff session that the API accepts: it carries the account's own `sessions_valid_from`, any other value is refused from the first call. */
async function staffSession(accountId: string): Promise<string> {
  const { rows } = await testDb.superClient.query<{ v: string }>(
    "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
    [accountId],
  );
  return new SessionStore(redis).create(accountId, true, rows[0]!.v);
}

/** A session of a new management account: the admin's run on the staff accounts closes or changes the ones it finds. */
export async function managementSession(): Promise<string> {
  const { rows } = await testDb.superClient.query<{ id: string }>(
    "insert into core.accounts (kind, role, full_name) values ('staff', 'management', 'Direction Contrat') returning id",
  );
  return staffSession(rows[0]!.id);
}

/** Starts and seeds the API of this test file, and stops it after the last test. */
export function startContractApi(): void {
  beforeAll(async () => {
    // The pricing routes need a database (zones, prices, quotes) and Redis (per-IP limits).
    testDb = await startTestDb();
    c.testDb = testDb;
    const r = await startRedis();
    stopRedis = r.stop;
    redis = createRedis(r.url);
    db = new Db(testDb.url("fastgo_app"), 4);
    // Not real délégations: two squares, so a generated pin or zone can be in zone as well as out of it.
    await testDb.superClient.query(
      `insert into core.zones (name, name_ar, name_en, governorate, area) values
         ('Alpha', 'ألفا', 'Alpha', 'Tunis', ST_Multi(ST_GeomFromText('POLYGON((10 36, 10.1 36, 10.1 36.1, 10 36.1, 10 36))', 4326))::geography),
         ('Bravo', 'برافو', 'Bravo', 'Ariana', ST_Multi(ST_GeomFromText('POLYGON((10.1 36, 10.2 36, 10.2 36.1, 10.1 36.1, 10.1 36))', 4326))::geography)`,
    );
    // GH-22: a customer with a session and an order (the example tracking number), so the order routes answer 200 too.
    const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
    const account = (
      await q(
        `insert into core.accounts (kind, role, full_name, phone_e164, phone_verified_at) values ('customer', 'individual', 'Client Contrat', '+21620777001', now()) returning id`,
      )
    ).rows[0].id as string;
    const zone = (await q("select id from core.zones where name = 'Alpha'")).rows[0].id as string;
    const address = (
      await q(
        `insert into core.addresses (owner_account_id, line, zone_id) values ($1, 'Rue du Contrat', $2) returning id`,
        [account, zone],
      )
    ).rows[0].id as string;
    const recipient = (
      await q(
        `insert into core.recipients (owner_account_id, name, phone_e164, address_id) values ($1, 'Destinataire Contrat', '+21620777002', $2) returning id`,
        [account, address],
      )
    ).rows[0].id as string;
    // GH-140: every seed order carries its pickup window (the API refuses to answer for a row without one).
    const order = (
      await q(
        `insert into core.orders (tracking_number, owner_account_id, created_by, service, payment_mode, freight_payer, total_millimes, pickup_address_id, recipient_id, pickup_slot_start, pickup_slot_end)
       values ($1, $2, $2, 'standard', 'cashPickup', 'sender', 10000, $3, $4, '2026-11-20T08:00:00Z', '2026-11-20T10:00:00Z') returning id`,
        [EXAMPLE_TRACKING, account, address, recipient],
      )
    ).rows[0].id as string;
    await q(
      `insert into core.parcels (order_id, size, weight_declared_g, proof_level, position, barcode) values ($1, 'small', 800, 'codeOrPhotoWithPosition', 1, $2)`,
      [order, `${EXAMPLE_TRACKING}-1`],
    );
    await q(
      `insert into core.status_events (order_id, subject_type, subject_id, to_status, actor_id) values ($1, 'order', $1, 'received', $2)`,
      [order, account],
    );
    // GH-120a: the non-null side of the new parcel fields, so the response schema check meets a measured weight and a proof time too.
    await q("update core.parcels set weight_measured_g = 790 where order_id = $1", [order]);
    await q(
      "insert into core.proofs (parcel_id, kind, captured_at) select id, 'photo', now() from core.parcels where order_id = $1",
      [order],
    );
    // GH-120a F3: the two other sides of `cancel_option`, so the response schema check meets a `withFee` with a number (an assigned order whose
    // driver has arrived: the amount is the setting) and a canceled order that keeps the fee it was canceled with (`applies`, 5000).
    const assigned = (
      await q(
        `insert into core.orders (tracking_number, owner_account_id, created_by, service, payment_mode, freight_payer, total_millimes, pickup_address_id, recipient_id, status, pickup_slot_start, pickup_slot_end)
       values ('FG-ASGN-0001', $1, $1, 'standard', 'cashPickup', 'sender', 10000, $2, $3, 'assigned', '2026-11-20T08:00:00Z', '2026-11-20T10:00:00Z') returning id`,
        [account, address, recipient],
      )
    ).rows[0].id as string;
    await q(
      `insert into core.missions (order_id, kind, status, accepted_at, arrived_at) values ($1, 'pickup', 'arrived', '2000-01-01T00:00:00Z', now())`,
      [assigned],
    );
    const canceled = (
      await q(
        `insert into core.orders (tracking_number, owner_account_id, created_by, service, payment_mode, freight_payer, total_millimes, pickup_address_id, recipient_id, status, canceled_at, cancel_fee, cancel_fee_millimes, canceled_by, pickup_slot_start, pickup_slot_end)
       values ('FG-CNCL-0001', $1, $1, 'standard', 'cashPickup', 'sender', 10000, $2, $3, 'canceled', now(), 'applies', 5000, $1, '2026-11-20T08:00:00Z', '2026-11-20T10:00:00Z') returning id`,
        [account, address, recipient],
      )
    ).rows[0].id as string;
    for (const [o, code] of [
      [assigned, "FG-ASGN-0001"],
      [canceled, "FG-CNCL-0001"],
    ] as const) {
      await q(
        `insert into core.parcels (order_id, size, weight_declared_g, proof_level, position, barcode) values ($1, 'small', 800, 'codeOrPhotoWithPosition', 1, $2)`,
        [o, `${code}-1`],
      );
      await q(
        `insert into core.status_events (order_id, subject_type, subject_id, to_status, actor_id) values ($1, 'order', $1, 'received', $2)`,
        [o, account],
      );
    }
    // GH-25: the second-factor key too, and the back-office origin, for the staff sign-in route.
    // GH-212: a real token check against a local key set (no token Schemathesis makes can pass it: 401).
    const googleKey = await generateKeyPair("RS256");
    const google = new JoseGoogleVerifier(
      ["test-client.apps.googleusercontent.com"],
      createLocalJWKSet({
        keys: [{ ...(await exportJWK(googleKey.publicKey)), kid: "k1", alg: "RS256" }],
      }),
    );
    const deps = { db, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6), google };
    const auth = authOptions(
      { nodeEnv: "test", allowedOrigins: [ORIGIN, "https://backoffice.gofast.example"] },
      deps,
    );
    const merged = mergeOptions(
      auth,
      pricingOptions(deps),
      // SUI-05: the proofs of delivery, with a memory store.
      ordersOptions({
        ...deps,
        proofs: { files: new MemoryFileStore() },
        // SUI-08: calls on, so the two call routes can answer 201
        calls: { bridge: new FakeCallBridge() },
      }),
      meOptions(deps),
      claimsOptions({
        ...deps,
        attachments: { files: new MemoryFileStore(), scanner: new FakeScanner() },
      }),
      // GH-27: a generated captcha answer never passes, so no run reaches the store; a memory store stands in for S3 here (the real one
      // is tested in contact.int.test.ts).
      contactOptions({ ...deps, altchaHmacKey: "h".repeat(40), files: new MemoryFileStore() }),
      // GH-62: no generated captcha answer passes, so the public routes store nothing.
      driverApplicationsOptions({
        ...deps,
        altchaHmacKey: "h".repeat(40),
        files: new MemoryFileStore(),
        scanner: new FakeScanner(),
      }),
      // GH-230: the failure photo, with a memory store and a fake scan (the real ones are tested in driver-photos.int.test.ts).
      driverOptions({
        ...deps,
        callsOn: true,
        photos: { files: new MemoryFileStore(), scanner: new FakeScanner() },
      }),
      cashOptions(deps),
      invoicesOptions(deps),
      paymentsOptions(deps),
      refundsOptions(deps),
      bankOptions(deps),
      // XA3, XA4: with `imports`, the partner routes; with a key, the webhooks can be created.
      merchantsOptions({
        ...deps,
        imports: { redis, authSecret: deps.authSecret },
        webhookSecretKey: Buffer.alloc(32, 9),
        shopify: SHOPIFY_APP,
      }),
      customersOptions(deps),
      clientErrorsOptions(deps),
      campaignsOptions({ ...deps, emailDailyLimit: 300 }),
      auditOptions(deps),
      alertsOptions(deps),
      zonesOptions(deps),
      // GES-02: the documents library, over a memory store.
      documentsOptions({ db, files: new MemoryFileStore(), scanner: new FakeScanner() }),
      fleetOptions(deps),
      usersOptions(deps),
    );
    app = await createApp(
      { trustProxy: false },
      { ...auth, controllers: merged.controllers, providers: merged.providers },
    );
    const validFrom = (
      await q(
        "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
        [account],
      )
    ).rows[0].v as string;
    c.sessionCookie = await new SessionStore(redis).create(account, false, validFrom);
    // GH-22 4b-2b: an agent, for confirmOrder (the customer's session is refused it with a documented 403).
    const agent = (
      await q(
        `insert into core.accounts (kind, role, full_name) values ('staff', 'agent', 'Agent Contrat') returning id`,
      )
    ).rows[0].id as string;
    const agentFrom = (
      await q(
        "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
        [agent],
      )
    ).rows[0].v as string;
    c.staffCookie = await new SessionStore(redis).create(agent, true, agentFrom);
    // GH-23: a customer with no order, whose account the closeMe run closes (204, then 401 for every later call: all documented).
    c.closerAccount = (
      await q(
        `insert into core.accounts (kind, role, full_name, phone_e164, phone_verified_at) values ('customer', 'individual', 'Client Fermeture', '+21620777003', now()) returning id`,
      )
    ).rows[0].id as string;
    const closerFrom = (
      await q(
        "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
        [c.closerAccount],
      )
    ).rows[0].v as string;
    c.closerCookie = await new SessionStore(redis).create(c.closerAccount, false, closerFrom);
    // B1 minor 2: a customer who keeps an ACTIVE order of their own, that no other route of this file reaches (the seed order is cancelled by the
    // cancelOrder run, so it cannot be the account that must stay refused by closeMe: the first version of the assertion found it closed).
    c.holderAccount = (
      await q(
        `insert into core.accounts (kind, role, full_name, phone_e164, phone_verified_at) values ('customer', 'individual', 'Client Actif', '+21620777004', now()) returning id`,
      )
    ).rows[0].id as string;
    const holderAddress = (
      await q(
        `insert into core.addresses (owner_account_id, line, zone_id) values ($1, 'Rue Active', $2) returning id`,
        [c.holderAccount, zone],
      )
    ).rows[0].id as string;
    const holderRecipient = (
      await q(
        `insert into core.recipients (owner_account_id, name, phone_e164, address_id) values ($1, 'Destinataire Actif', '+21620777005', $2) returning id`,
        [c.holderAccount, holderAddress],
      )
    ).rows[0].id as string;
    await q(
      `insert into core.orders (tracking_number, owner_account_id, created_by, service, payment_mode, freight_payer, total_millimes, pickup_address_id, recipient_id, status)
       values ('FG-HOLD-0001', $1, $1, 'standard', 'cashPickup', 'sender', 10000, $2, $3, 'confirmed')`,
      [c.holderAccount, holderAddress, holderRecipient],
    );
    const holderFrom = (
      await q(
        "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
        [c.holderAccount],
      )
    ).rows[0].v as string;
    c.holderCookie = await new SessionStore(redis).create(c.holderAccount, false, holderFrom);
    // APP-01: the same customer on the client app.
    c.appBearer = await new SessionStore(redis).create(c.holderAccount, false, holderFrom, {
      bearer: true,
    });
    // ADM5: an admin and a management member for the staff account routes, with one invited person and one pending role change to read.
    {
      const staff = async (role: string, name: string, email: string) =>
        (
          await q(
            "insert into core.accounts (kind, role, full_name, email) values ('staff', $1, $2, $3) returning id",
            [role, name, email],
          )
        ).rows[0].id as string;
      const admin = await staff("admin", "Admin Contrat", "admin.contrat@fastgo.example");
      const recruit = await staff("agent", "Recrue Contrat", "recrue.contrat@fastgo.example");
      await q(
        `insert into gestion.role_changes (account_id, role_before, role_after, opens_account, requested_by, requested_at)
         values ($1, 'agent', 'accountant', false, $2, now())`,
        [recruit, admin],
      );
      c.adminCookie = await staffSession(admin);
    }
    {
      const company = (
        await q("insert into core.companies (legal_name) values ('Boutique Contrat') returning id")
      ).rows[0].id as string;
      const merchant = (
        await q(
          `insert into core.accounts (kind, role, full_name, phone_e164, phone_verified_at) values ('customer', 'merchant', 'Commerçant Contrat', '+21620777006', now()) returning id`,
        )
      ).rows[0].id as string;
      await q(
        "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
        [company, merchant],
      );
      const from = (
        await q(
          "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
          [merchant],
        )
      ).rows[0].v as string;
      c.merchantCookie = await new SessionStore(redis).create(merchant, false, from);
      // SEC3 (R104): a live key works only with an approved contract
      await approveContract(testDb, company);
      c.partnerKey = `fg_live_${"c0".repeat(32)}`;
      await q(
        `insert into core.api_keys (company_id, created_by, name, mode, key_hash, last4, created_at)
         values ($1, $2, 'Contrat', 'live', $3, 'c0c0', now())`,
        [company, merchant, apiKeyHash(c.partnerKey)],
      );
      await q(
        `insert into core.shopify_shops (shop, key_id, company_id, mode, connected_at, created_at)
         select $1, id, company_id, mode, now(), now() from core.api_keys where key_hash = $2`,
        [SHOPIFY_SHOP, apiKeyHash(c.partnerKey)],
      );
      await q(
        `insert into core.shopify_orders (id, shop, shopify_id, name, state, reason, next_attempt_at, created_at, changed_at)
         values ($1, $2, 1001, '#1001', 'refused', 'phone', now(), now(), now())`,
        [SHOPIFY_ORDER, SHOPIFY_SHOP],
      );
    }
    await stagingEnrol(testDb.superClient);
    // GH-205: a driver with a phone (the staging command's code), signed in with the bearer, and a Logistique member with the cookie.
    const signedInDriver = async (who: { name: string; phone: string; label: string }) => {
      const { driverId } = await enrol(
        testDb.superClient,
        new Keys(deps.authSecret),
        new Passwords(),
        who,
        "4821",
      );
      const { id: deviceId, v } = (
        await q(
          `select d.id, extract(epoch from a.sessions_valid_from)::text as v
             from core.driver_devices d join core.accounts a on a.id = d.driver_id where d.driver_id = $1`,
          [driverId],
        )
      ).rows[0] as { id: string; v: string };
      const bearer = await new SessionStore(redis).create(driverId, true, v, {
        deviceId,
        bearer: true,
      });
      return { driverId, bearer };
    };
    const enrolled = await signedInDriver({
      name: "Chauffeur Contrat",
      phone: "+21620777009",
      label: "Phone Contrat",
    });
    c.driverBearer = enrolled.bearer;
    c.phoneBearer = (
      await signedInDriver({
        name: "Chauffeur Telephones",
        phone: "+21620777019",
        label: "Phone Telephones",
      })
    ).bearer;
    c.pinBearer = (
      await signedInDriver({
        name: "Chauffeur Pin",
        phone: "+21620777029",
        label: "Phone Pin",
      })
    ).bearer;
    // GH-205 DA3: two live missions for this driver (an offer on a confirmed order, and an accepted delivery leg with a COD-free cash
    // amount), so listMissions answers 200 with real rows and the response schema is checked on them.
    {
      const confirmed = (
        await q(
          `insert into core.orders (tracking_number, owner_account_id, created_by, service, payment_mode, freight_payer, total_millimes, pickup_address_id, recipient_id, status, pickup_slot_start, pickup_slot_end)
           values ('FG-MSSN-0001', $1, $1, 'standard', 'cashDelivery', 'recipient', 10000, $2, $3, 'confirmed', '2026-11-20T08:00:00Z', '2026-11-20T10:00:00Z') returning id`,
          [account, address, recipient],
        )
      ).rows[0].id as string;
      await q(
        `insert into core.parcels (order_id, size, weight_declared_g, proof_level, position) values ($1, 'small', 800, 'codeOrPhotoWithPosition', 1)`,
        [confirmed],
      );
      await q(
        `insert into core.missions (order_id, driver_id, kind, status) values ($1, $2, 'pickup', 'proposed')`,
        [confirmed, enrolled.driverId],
      );
      await q(
        `insert into core.missions (order_id, driver_id, kind, status, accepted_at) values ($1, $2, 'delivery', 'accepted', now())`,
        [confirmed, enrolled.driverId],
      );
      const keys = new Keys(deps.authSecret);
      let chats = 0;
      let chatDriver = "";
      c.resetChatLimits = async () => {
        await redis.del(
          keys.mac("chat-send", account),
          keys.mac("chat-send", chatDriver),
          keys.mac("call-account", account),
          keys.mac("call-account", chatDriver),
        );
      };
      c.seedChat = async () => {
        chats += 1;
        const { driverId, bearer } = await signedInDriver({
          name: "Chauffeur Chat",
          phone: `+2162077710${chats}`,
          label: "Phone Chat",
        });
        chatDriver = driverId;
        const order = (
          await q(
            `insert into core.orders (tracking_number, owner_account_id, created_by, service, payment_mode, freight_payer, total_millimes, pickup_address_id, recipient_id, status, pickup_slot_start, pickup_slot_end)
             values ($4, $1, $1, 'standard', 'cashDelivery', 'recipient', 10000, $2, $3, 'picked_up', '2026-11-20T08:00:00Z', '2026-11-20T10:00:00Z') returning id`,
            [account, address, recipient, `FG-CHAT-000${chats}`],
          )
        ).rows[0].id as string;
        const mission = (
          await q(
            `insert into core.missions (order_id, driver_id, kind, status, accepted_at) values ($1, $2, 'delivery', 'accepted', now()) returning id`,
            [order, chatDriver],
          )
        ).rows[0].id as string;
        await q(
          `insert into core.delivery_messages (order_id, mission_id, sender, author_id, body, sent_at)
           values ($1, $2, 'customer', $3, 'Bonjour', now()), ($1, $2, 'driver', $4, 'J''arrive', now())`,
          [order, mission, account, chatDriver],
        );
        await c.resetChatLimits();
        return { order, mission, bearer };
      };
    }
    const logistics = (
      await q(
        `insert into core.accounts (kind, role, full_name) values ('staff', 'logistics', 'Logistique Contrat') returning id`,
      )
    ).rows[0].id as string;
    const logisticsFrom = (
      await q(
        "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
        [logistics],
      )
    ).rows[0].v as string;
    c.logisticsCookie = await new SessionStore(redis).create(logistics, true, logisticsFrom);
    // BO-12: a Service client account, for the staff claim routes.
    const claimsStaff = (
      await q(
        `insert into core.accounts (kind, role, full_name) values ('staff', 'customer_service', 'Service Contrat')
         returning id, extract(epoch from sessions_valid_from)::text as v`,
      )
    ).rows[0] as { id: string; v: string };
    c.claimsStaffCookie = await new SessionStore(redis).create(claimsStaff.id, true, claimsStaff.v);
    // GH-234 (C3): the cash routes. One session per state for the enrolled driver (made through the definers, as the driver), a cashier and an
    // accountant with the cookie. Ids made by Schemathesis answer 404 (documented); the lists carry the real sessions in every state, so the
    // response schema is checked on each of them.
    {
      const merchants = await seedMerchants(testDb);
      const priv = await individual(testDb);
      const drv = { user: enrolled.driverId, role: "driver" };
      const cashier = { user: await cashAccount(testDb, "cashier"), role: "cashier" };
      const accountant = { user: await cashAccount(testDb, "accountant"), role: "accountant" };
      c.cashierCookie = await staffSession(cashier.user);
      c.accountantCookie = await staffSession(accountant.user);
      const T = "2026-12-01T09:00:00Z";
      const fn = (who: typeof drv, name: string, args: unknown[], types: string) =>
        asApp(testDb, who, `select gestion.${name}(${types}) as r`, args);
      for (const state of ["closed", "escalated", "gapPending", "counted", "declared", "open"]) {
        const order = await seedOrder(testDb, merchants, priv, { total: 5000 });
        const mission = await seedMission(testDb, order.id, enrolled.driverId);
        const session = (
          await asApp(
            testDb,
            drv,
            "select gestion.record_cash_collection($1::uuid, $2::timestamptz) as r",
            [mission, T],
          )
        )[0]!.r.session_id as string;
        if (state === "open") break;
        await fn(
          drv,
          "declare_cash_handover",
          [session, "open", 5000, T],
          "$1::uuid, $2, $3::bigint, $4::timestamptz",
        );
        if (state === "declared") continue;
        const gap = state === "closed" ? 5000 : 4500;
        await fn(
          cashier,
          "count_cash_session",
          [session, "declared", gap, gap === 5000 ? null : "pièce manquante", T],
          "$1::uuid, $2, $3::bigint, $4, $5::timestamptz",
        );
        if (state === "counted") continue;
        await fn(
          drv,
          "confirm_cash_count",
          [session, "counted", state === "closed", state === "closed" ? null : "je conteste", T],
          "$1::uuid, $2, $3::boolean, $4, $5::timestamptz",
        );
        if (state === "escalated")
          await fn(
            accountant,
            "resolve_cash_gap",
            [session, "gapPending", "unjustified", "injustifié", T],
            "$1::uuid, $2, $3, $4, $5::timestamptz",
          );
      }
    }
    await app.listen(0, "0.0.0.0");
    port = (app.getHttpServer().address() as AddressInfo).port;
  });
  afterAll(async () => {
    await app?.close();
    await db?.close();
    redis?.disconnect();
    await stopRedis?.();
    await testDb?.stop();
  });
}

/** The address of the listening app, for a success answer Schemathesis cannot make up. */
export const contractUrl = (path: string) => `http://127.0.0.1:${port}${path}`;

/** What `GET /v1/driver/session` answers to this bearer: 200 while its driver is signed in. */
export async function driverSessionStatus(bearer: string): Promise<number> {
  const res = await fetch(`http://127.0.0.1:${port}/v1/driver/session`, {
    headers: { Authorization: `Bearer ${bearer}` },
  });
  return res.status;
}

/**
 * The contract with the one way of signing in that a run uses. Where a route takes the cookie OR a bearer, Schemathesis makes up the one the run
 * does not send, and a made-up bearer wins over a valid cookie: every answer is then 401 and nothing behind the sign-in is checked.
 * SEC1: and with the 415 that the introduction of the contract gives every route with a body (the body of its 400): Schemathesis sends
 * bytes that are not UTF-8.
 */
async function specFor(headers: string[]): Promise<string> {
  const sends = (name: string) => headers.some((h) => h.startsWith(`${name}: `));
  type Op = {
    security?: Record<string, unknown>[];
    requestBody?: unknown;
    responses: Record<string, unknown>;
  };
  const spec = parse(await readFile(bundledSpecPath(), "utf8")) as {
    paths: Record<string, Record<string, Op>>;
  };
  const signsIn = sends("Cookie") || sends("Authorization");
  for (const operation of Object.values(spec.paths).flatMap((path) => Object.values(path))) {
    if (operation.requestBody) operation.responses["415"] = operation.responses["400"];
    const used = operation.security?.filter((s) => "sessionCookie" in s === sends("Cookie"));
    if (signsIn && used?.length) operation.security = used;
  }
  const file = join(await mkdtemp(join(tmpdir(), "contract-")), "spec.json");
  await writeFile(file, JSON.stringify(spec), { mode: 0o644 });
  return file;
}

/** The operations that Schemathesis warns about because (nearly) every answer was 401 or 403. It passes them: both are in the contract. */
function refusedOnly(output: string): string[] {
  const warning = /returned only 401\/403 responses\n([\s\S]*?)💡/.exec(output)?.[1] ?? "";
  return [...warning.matchAll(/^ +- (.+)$/gm)].map((m) => m[1]!.trim());
}

/**
 * One Schemathesis run over `ids`. A non-zero exit code makes `run` throw, so the check can fail. `pathId` puts that value in every `{id}` of the
 * run (a config file), so a run can reach the success answers of one seeded resource instead of the 404 of a made-up id.
 * An operation that only answered 401 or 403 fails the run, because nothing of it was checked; `refused` names those that rightly do,
 * `mayRefuse` those where chance decides (nothing Schemathesis makes up can pass, and it counts a few 400 or none): the test shows a success itself.
 */
export async function schemathesis(
  ids: string[],
  excludeChecks: string[],
  headers: string[] = [],
  pathId?: string,
  refused: string[] = [],
  mayRefuse: string[] = [],
): Promise<void> {
  let config: string[] = [];
  if (pathId) {
    const file = join(await mkdtemp(join(tmpdir(), "schemathesis-")), "schemathesis.toml");
    await writeFile(file, `[parameters]\n"path.id" = "${pathId}"\n`, { mode: 0o644 });
    config = ["-v", `${file}:/st.toml:ro`];
  }
  const args = [
    "run",
    "--rm",
    ...config,
    "--add-host",
    "host.docker.internal:host-gateway",
    "-v",
    `${await specFor(headers)}:/spec.yaml:ro`,
    "schemathesis/schemathesis:4.33.4",
    ...(pathId ? ["--config-file", "/st.toml"] : []),
    "run",
    "/spec.yaml",
    "--url",
    `http://host.docker.internal:${port}`,
    "--checks",
    "all",
    "--exclude-checks",
    excludeChecks.join(","),
    ...headers.flatMap((h) => ["-H", h]),
    ...ids.flatMap((id) => ["--include-operation-id", id]),
  ];
  const result = await run("docker", args, { timeout: 150_000 }).catch((e) => e);
  expect(
    result.code,
    `${result.stdout ?? ""}
${result.stderr ?? ""}`,
  ).toBeUndefined();
  expect(
    refusedOnly(result.stdout).filter((operation) => !mayRefuse.includes(operation)),
    "operations that only answered 401 or 403",
  ).toEqual(refused);
}
