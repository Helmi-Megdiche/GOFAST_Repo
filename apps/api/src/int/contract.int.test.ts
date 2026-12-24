import { execFile } from "node:child_process";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { JoseGoogleVerifier } from "../auth/google.ts";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { cashOptions } from "../cash/wiring.ts";
import { invoicesOptions } from "../invoices/wiring.ts";
import { paymentsOptions } from "../payments/wiring.ts";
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
import { MemoryFileStore } from "../files/file-store.ts";
import { FakeScanner } from "../files/scan.ts";
import { meOptions } from "../me/wiring.ts";
import { usersOptions } from "../users/wiring.ts";
import { ordersOptions } from "../orders/wiring.ts";
import { alertsOptions } from "../alerts/wiring.ts";
import { auditOptions } from "../audit/wiring.ts";
import { zonesOptions } from "../zones/wiring.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import { account as cashAccount, asApp, individual, seedMission, seedOrder } from "./cash-seed.ts";
import { seedMerchants, stagingEnrol, startRedis, startTestDb, type TestDb } from "./harness.ts";

process.env.MSYS_NO_PATHCONV = "1";
const run = promisify(execFile);
let app: NestFastifyApplication;
let port: number;
let testDb: TestDb;
let db: Db;
let redis: Redis;
let stopRedis: () => Promise<void>;
let closerCookie: string;
let holderAccount = "";
let holderCookie = "";
let sessionCookie = "";
let staffCookie = "";
let driverBearer = "";
let logisticsCookie = "";
let claimsStaffCookie = "";
let cashierCookie = "";
let accountantCookie = "";
let adminCookie = "";
let managementCookie = "";
const ORIGIN = "https://gofast.example";
// The tracking number the contract gives as an example (common.yaml): Schemathesis tries examples first, so with this order in
// the database the 200 answer is tested too, not only the 404.
const EXAMPLE_TRACKING = "FG-7K4M-2QXP";

beforeAll(async () => {
  // The pricing routes need a database (zones, prices, quotes) and Redis (per-IP limits).
  testDb = await startTestDb();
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
    ordersOptions({ ...deps, proofs: { files: new MemoryFileStore() } }),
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
      photos: { files: new MemoryFileStore(), scanner: new FakeScanner() },
    }),
    cashOptions(deps),
    invoicesOptions(deps),
    paymentsOptions(deps),
    merchantsOptions(deps),
    customersOptions(deps),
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
  sessionCookie = await new SessionStore(redis).create(account, false, validFrom);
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
  staffCookie = await new SessionStore(redis).create(agent, true, agentFrom);
  // GH-23: a customer with no order, whose account the closeMe run closes (204, then 401 for every later call: all documented).
  const closer = (
    await q(
      `insert into core.accounts (kind, role, full_name, phone_e164, phone_verified_at) values ('customer', 'individual', 'Client Fermeture', '+21620777003', now()) returning id`,
    )
  ).rows[0].id as string;
  const closerFrom = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [closer],
    )
  ).rows[0].v as string;
  closerCookie = await new SessionStore(redis).create(closer, false, closerFrom);
  // B1 minor 2: a customer who keeps an ACTIVE order of their own, that no other route of this file reaches (the seed order is cancelled by the
  // cancelOrder run, so it cannot be the account that must stay refused by closeMe: the first version of the assertion found it closed).
  holderAccount = (
    await q(
      `insert into core.accounts (kind, role, full_name, phone_e164, phone_verified_at) values ('customer', 'individual', 'Client Actif', '+21620777004', now()) returning id`,
    )
  ).rows[0].id as string;
  const holderAddress = (
    await q(
      `insert into core.addresses (owner_account_id, line, zone_id) values ($1, 'Rue Active', $2) returning id`,
      [holderAccount, zone],
    )
  ).rows[0].id as string;
  const holderRecipient = (
    await q(
      `insert into core.recipients (owner_account_id, name, phone_e164, address_id) values ($1, 'Destinataire Actif', '+21620777005', $2) returning id`,
      [holderAccount, holderAddress],
    )
  ).rows[0].id as string;
  await q(
    `insert into core.orders (tracking_number, owner_account_id, created_by, service, payment_mode, freight_payer, total_millimes, pickup_address_id, recipient_id, status)
     values ('FG-HOLD-0001', $1, $1, 'standard', 'cashPickup', 'sender', 10000, $2, $3, 'confirmed')`,
    [holderAccount, holderAddress, holderRecipient],
  );
  const holderFrom = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [holderAccount],
    )
  ).rows[0].v as string;
  holderCookie = await new SessionStore(redis).create(holderAccount, false, holderFrom);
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
    const boss = await staff("management", "Direction Contrat", "direction.contrat@fastgo.example");
    const recruit = await staff("agent", "Recrue Contrat", "recrue.contrat@fastgo.example");
    await q(
      `insert into gestion.role_changes (account_id, role_before, role_after, opens_account, requested_by, requested_at)
       values ($1, 'agent', 'accountant', false, $2, now())`,
      [recruit, admin],
    );
    adminCookie = await new SessionStore(redis).create(admin, true, "0");
    managementCookie = await new SessionStore(redis).create(boss, true, "0");
  }
  await stagingEnrol(testDb.superClient);
  // GH-205: a driver with a phone (the staging command's code), signed in with the bearer, and a Logistique member with the cookie.
  const enrolled = await enrol(
    testDb.superClient,
    new Keys(deps.authSecret),
    new Passwords(),
    { name: "Chauffeur Contrat", phone: "+21620777009", label: "Phone Contrat" },
    "4821",
  );
  const driverFrom = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [enrolled.driverId],
    )
  ).rows[0].v as string;
  const phone = (
    await q("select id from core.driver_devices where driver_id = $1", [enrolled.driverId])
  ).rows[0].id as string;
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
  }
  driverBearer = await new SessionStore(redis).create(enrolled.driverId, true, driverFrom, {
    deviceId: phone,
    bearer: true,
  });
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
  logisticsCookie = await new SessionStore(redis).create(logistics, true, logisticsFrom);
  // BO-12: a Service client account, for the staff claim routes.
  const claimsStaff = (
    await q(
      `insert into core.accounts (kind, role, full_name) values ('staff', 'customer_service', 'Service Contrat')
       returning id, extract(epoch from sessions_valid_from)::text as v`,
    )
  ).rows[0] as { id: string; v: string };
  claimsStaffCookie = await new SessionStore(redis).create(claimsStaff.id, true, claimsStaff.v);
  // GH-234 (C3): the cash routes. One session per state for the enrolled driver (made through the definers, as the driver), a cashier and an
  // accountant with the cookie. Ids made by Schemathesis answer 404 (documented); the lists carry the real sessions in every state, so the
  // response schema is checked on each of them.
  {
    const merchants = await seedMerchants(testDb);
    const priv = await individual(testDb);
    const drv = { user: enrolled.driverId, role: "driver" };
    const cashier = { user: await cashAccount(testDb, "cashier"), role: "cashier" };
    const accountant = { user: await cashAccount(testDb, "accountant"), role: "accountant" };
    cashierCookie = await new SessionStore(redis).create(cashier.user, true, "0");
    accountantCookie = await new SessionStore(redis).create(accountant.user, true, "0");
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

// Schemathesis 4 tests the running API against the bundled contract. Only the operations that have a
// handler are included; each PR adds its own `--include-operation-id` as it lands (PR 4a, PR 4b).
const IMPLEMENTED = [
  "getHealth",
  "getStaging",
  "createZoneCheck",
  "listZoneOutlines",
  "getQuote",
  "getTracking",
  "getRecipientLink",
  "getRecipientLinkDriver",
];

/** One Schemathesis run over `ids`. A non-zero exit code makes `run` throw, so the check can fail. */
async function schemathesis(
  ids: string[],
  excludeChecks: string[],
  headers: string[] = [],
): Promise<void> {
  const args = [
    "run",
    "--rm",
    "--add-host",
    "host.docker.internal:host-gateway",
    "-v",
    `${bundledSpecPath()}:/spec.yaml:ro`,
    "schemathesis/schemathesis:4.33.4",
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
}

describe("Schemathesis against the contract", () => {
  it("finds no difference on the implemented operations", async () => {
    // An undeclared method answers 404 NOT_FOUND, not 405: the cahier has no 405 (open question on #7).
    await schemathesis(IMPLEMENTED, ["unsupported_method"]);
  });

  // createQuote has its own run. A 422 RULE_REFUSED (`outOfZone`, `addressUnconfirmed`) depends on the state
  // of the database (the zones) and on a rule across two fields (an address with neither a pin nor a
  // zone_id), which the schema cannot express, so Schemathesis reads a schema-valid body answered 422 as
  // "rejected" (`positive_data_acceptance`, ST202). The contract documents that 422. Every other check
  // still runs on this operation: status codes, response schema, headers, content type, and that an
  // invalid body is rejected.
  // listServices is with it: this run has no session, so a well-formed `customer_id` answers 400 `staffOnly` (ADM8).
  it("finds no difference on createQuote (422) and listServices (400 staffOnly), which may refuse a valid request", async () => {
    await schemathesis(
      ["createQuote", "listServices"],
      ["unsupported_method", "positive_data_acceptance"],
    );
  });

  // GH-25 T60: the staff sign-in answers 401 to a schema-valid body that is not a staff member with the right code, which Schemathesis
  // reads as "rejected" (`positive_data_acceptance`); the contract documents that 401, and 429 after the limits. Every other check runs.
  it("finds no difference on createStaffSession, which answers 401 for a valid body", async () => {
    // GH-192: the sign-in needs an allowed Origin without a cookie; without it every generated request is a 403 and the run checks
    // only the guard (a 403 counts as a valid rejection), never the validation (400).
    await schemathesis(
      ["createStaffSession"],
      ["unsupported_method", "positive_data_acceptance"],
      [`Origin: ${ORIGIN}`],
    );
  });

  // GH-22: the order routes, signed in as a customer who owns an order. createOrder refuses a schema-valid body in many ways
  // that depend on the state (an unknown quote is 404, a moved grid or an unverified phone is 422), so, like createQuote, it
  // does not run `positive_data_acceptance`. `negative_data_rejection` is off too: the fixed Cookie header of this run is always
  // sent, so a request "missing the session cookie" is never made (the 401 is tested in orders.api.int.test.ts). A createOrder
  // body made by Schemathesis cannot match a stored quote, so its success path is tested there, with a real quote; here it
  // reaches the 404 and 422 answers. Every other check runs, and listOrders and getOrder answer 200 for the seeded order.
  it("finds no difference on the order routes, signed in", async () => {
    await schemathesis(
      ["createOrder", "listOrders", "getOrder", "cancelOrder", "getOrderProofs", "getProofImage"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${sessionCookie}`, `Origin: ${ORIGIN}`],
    );
  });

  // ESP-07: the seeded order is not delivered, so rateOrder answers 409 (documented). SUI-06: getOrderDriver answers 200, `none`. A run of its own, for the time of one test.
  it("finds no difference on the rating of an order, signed in", async () => {
    await schemathesis(
      ["getOrderRating", "rateOrder", "getOrderDriver"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${sessionCookie}`, `Origin: ${ORIGIN}`],
    );
  });

  // GH-122: the address book and the saved recipients, signed in as the customer. A PATCH or DELETE with an id made by Schemathesis
  // answers 404 (documented), and a schema-valid body that is blank after trimming answers 400, so `positive_data_acceptance` is off
  // like for the order routes; `negative_data_rejection` too, for the same reason (the Cookie header is fixed). The success paths and
  // the rights between owners are in me-addresses.int.test.ts.
  // One run per resource: the eight operations in one run did not fit the 120 s of a test.
  for (const [name, ids] of [
    ["the address book", ["listAddresses", "createAddress", "updateAddress", "deleteAddress"]],
    [
      "the saved recipients",
      ["listRecipients", "createRecipient", "updateRecipient", "deleteRecipient"],
    ],
  ] as const) {
    it(`finds no difference on ${name}, signed in`, async () => {
      await schemathesis(
        [...ids],
        ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
        [`Cookie: session=${sessionCookie}`, `Origin: ${ORIGIN}`],
      );
    });
  }

  // GH-182: the return balance of the signed-in private customer (200, 0 here). `negative_data_rejection` is off as for the other
  // signed-in runs (the fixed Cookie header is always sent).
  it("finds no difference on getMyBalance, signed in as a private customer", async () => {
    await schemathesis(
      ["getMyBalance"],
      ["unsupported_method", "negative_data_rejection"],
      [`Cookie: session=${holderCookie}`, `Origin: ${ORIGIN}`],
    );
  });

  // GH-23 B3: closeMe. A customer with an active order of their own: every answer is the documented 409. The second run closes an
  // account that has none: 204, then 401 (the session is gone), both in the contract.
  it("finds no difference on closeMe, signed in with an active order (409)", async () => {
    await schemathesis(
      ["closeMe"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${holderCookie}`, `Origin: ${ORIGIN}`],
    );
    // B1 minor 2: the run asked to close the seed account many times with generated input; the active order must have refused every one.
    expect(
      (
        await testDb.superClient.query("select status from core.accounts where id = $1", [
          holderAccount,
        ])
      ).rows[0].status,
    ).toBe("active");
  });
  it("finds no difference on closeMe, signed in with no order (204, then 401)", async () => {
    await schemathesis(
      ["closeMe"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${closerCookie}`, `Origin: ${ORIGIN}`],
    );
  });

  // GH-212: the Google sign-in. A schema-valid body with a token no key signed is 401 (documented), which Schemathesis reads as
  // "rejected" (`positive_data_acceptance`). The success paths are in google-signin.int.test.ts.
  it("finds no difference on the Google sign-in", async () => {
    await schemathesis(
      ["createGoogleSession"],
      ["unsupported_method", "positive_data_acceptance"],
      [`Origin: ${ORIGIN}`],
    );
  });

  // ADM6: the zones admin, signed in as Logistique. A schema-valid outline with crossing sides is 400 and a taken name 409 (documented), so
  // `positive_data_acceptance` is off; `negative_data_rejection` too (the Cookie header is fixed).
  for (const [name, ids] of [
    ["the zone list and map", ["listZones", "getZonesMap"]],
    ["the zone writes", ["createZone", "updateZone"]],
  ] as const) {
    it(`finds no difference on ${name}, signed in`, async () => {
      await schemathesis(
        [...ids],
        ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
        [`Cookie: session=${logisticsCookie}`, `Origin: ${ORIGIN}`],
      );
    });
  }

  // GH-24: the claim routes, signed in as the customer who owns the example order (FG-7K4M-2QXP, the contract's example), so a generated
  // createTicket opens a claim (201) and the others meet it or a 404. A schema-valid category outside the list, or a blank message, answers
  // 400, so `positive_data_acceptance` is off as for the address book; `negative_data_rejection` too (the Cookie header is fixed). The
  // success paths, the rights and the states are in claims.int.test.ts.
  it("finds no difference on the claim routes, signed in", async () => {
    await schemathesis(
      ["createTicket", "listTickets", "getTicket", "createTicketMessage", "reopenTicket"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${sessionCookie}`, `Origin: ${ORIGIN}`],
    );
  });

  // BO-12: the staff claim routes, signed in as Service client, the two POSTs shared with customers included. A made-up reference is 404, a
  // blank text 400, a taken title or an assignee that is nobody 422, all documented, so `positive_data_acceptance` is off as above. The
  // success paths are in claims-staff.int.test.ts.
  for (const [name, ids] of [
    [
      "the staff claim queue and claims",
      ["listTicketQueue", "listTicketAssignees", "getStaffTicket", "updateTicket"],
    ],
    ["the claim POSTs as staff", ["createTicket", "createTicketMessage"]],
    [
      "the reply templates",
      ["listTicketTemplates", "createTicketTemplate", "updateTicketTemplate"],
    ],
  ] as const) {
    it(`finds no difference on ${name}, signed in as staff`, async () => {
      await schemathesis(
        [...ids],
        ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
        [`Cookie: session=${claimsStaffCookie}`, `Origin: ${ORIGIN}`],
      );
    });
  }

  // GH-27: the public contact form and its captcha. A schema-valid form answers 422 (`captcha` `failed`: Schemathesis cannot solve the
  // proof of work), and 429 after the per-IP limit, both documented, so `positive_data_acceptance` is off. Every other check runs,
  // `negative_data_rejection` included (no Cookie header here): a form that breaks the schema must be 400 before the limit and the
  // captcha. The 201 path, the file and the refusals are in contact.int.test.ts.
  it("finds no difference on the contact form and its captcha (public)", async () => {
    await schemathesis(
      ["getCaptchaChallenge", "createContactRequest"],
      ["unsupported_method", "positive_data_acceptance"],
    );
  });

  // GH-413: the claim files, signed in as the customer. A generated file is almost never one of the four types (400 `badType`) and a
  // made-up id is 404.
  it("finds no difference on the claim attachments, signed in", async () => {
    await schemathesis(
      ["createTicketAttachment", "getTicketAttachment"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${sessionCookie}`, `Origin: ${ORIGIN}`],
    );
  });

  // GH-205 DA1: the two public driver routes answer 404 to a schema-valid body or id that is not an enrolled phone (and 429 after the
  // limits), which Schemathesis reads as "rejected" (`positive_data_acceptance`); both are in the contract. The success paths, the lock
  // and the rights are in driver-signin.int.test.ts.
  it("finds no difference on the driver sign-in and the device hint (public)", async () => {
    await schemathesis(
      ["getDriverDevice", "createDriverSession"],
      ["unsupported_method", "positive_data_acceptance"],
      // the cookie sign-in needs an allowed Origin (login CSRF, supervisor on #205); without it every call is 403
      [`Origin: ${ORIGIN}`],
    );
  });

  // GH-205: the signed-in driver routes with `Authorization: Bearer` (the Android app), then the phones as Logistique with the cookie.
  // A deleteDevice id made by Schemathesis is 404 (documented); the fixed header means no request lacks the session, so
  // `negative_data_rejection` is off like for the order routes. `ignored_auth` is off on the bearer run only: these routes list the
  // cookie OR the bearer, and Schemathesis checks the cookie by sending a broken one beside the fixed (valid) bearer, which wins by
  // design. The opposite (a broken bearer beside a valid cookie is 401) runs in the Logistique run below and in driver-signin.int.test.ts.
  it("finds no difference on the driver session and the phones, signed in with the bearer", async () => {
    await schemathesis(
      ["getDriverSession", "listDevices", "deleteDevice"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection", "ignored_auth"],
      [`Authorization: Bearer ${driverBearer}`],
    );
  });
  // GH-205 DA2: the availability routes with the bearer. Every body Schemathesis sends is a valid boolean or a refused one (400); a driver
  // with no mission never meets the 409 (that answer is in the contract and in driver-duty.int.test.ts). `ignored_auth` is off for the
  // reason given above.
  it("finds no difference on the driver duty routes, signed in with the bearer", async () => {
    await schemathesis(
      ["getDriverDuty", "setDriverDuty"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection", "ignored_auth"],
      [`Authorization: Bearer ${driverBearer}`],
    );
  });
  // GH-205 DA3: the mission routes with the bearer. A mission id made by Schemathesis is 404 (documented, as another driver's); the
  // seeded driver has a live offer and an accepted leg, so the list answers 200 with rows. Accept, refuse and event answer the
  // documented 409/422 on state the generator cannot know, so `positive_data_acceptance` is off; `ignored_auth` as above.
  it("finds no difference on the driver mission routes, signed in with the bearer", async () => {
    await schemathesis(
      ["listMissions", "acceptMission", "refuseMission", "createMissionEvent", "createParcelProof"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection", "ignored_auth"],
      [`Authorization: Bearer ${driverBearer}`],
    );
  });
  // GH-230 (LIV-10, R502): the failure photo with the bearer. A mission id made by Schemathesis is 404 (documented, as another driver's)
  // and a file it makes is almost never a jpeg or a png (400 `invalidType`, documented), so `positive_data_acceptance` is off; the 201,
  // the 200 `stored: false`, the 409, the 422 and the 503 are in driver-photos.int.test.ts. `ignored_auth` as above.
  it("finds no difference on the failure photo upload, signed in with the bearer", async () => {
    await schemathesis(
      ["createMissionPhoto"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection", "ignored_auth"],
      [`Authorization: Bearer ${driverBearer}`],
    );
  });
  // GH-230: the staff read of a photo, as Logistique. A photo id made by Schemathesis is 404 (documented); the 200 is in driver-photos.int.test.ts.
  it("finds no difference on the failure photo read, signed in as Logistique", async () => {
    await schemathesis(
      ["getPhoto"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${logisticsCookie}`, `Origin: ${ORIGIN}`],
    );
  });
  it("finds no difference on the phones, signed in as Logistique", async () => {
    await schemathesis(
      ["listDevices", "deleteDevice"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${logisticsCookie}`, `Origin: ${ORIGIN}`],
    );
  });

  // BO-11, LIV-01 (#189): the first launch (public). A schema-valid code or registration answers 422 (no code was sent) and 429 after the
  // limits, both documented, so `positive_data_acceptance` is off. The flows are in driver-registration.int.test.ts.
  it("finds no difference on the driver's first launch (public)", async () => {
    await schemathesis(
      ["sendDriverRegistrationCode", "registerDriverPhone"],
      ["unsupported_method", "positive_data_acceptance"],
    );
  });
  // BO-11 DR19: the drivers as Logistique. A made-up id is 404, a taken phone 422 and the hourly cap 429, all documented;
  // `negative_data_rejection` is off (the Cookie header is fixed).
  it("finds no difference on the drivers routes, signed in as Logistique", async () => {
    await schemathesis(
      [
        "listDrivers",
        "getDriver",
        "getDriverPerformance",
        "getDriverRatings",
        "getDriverCash",
        "createDriver",
        "openDriverPhoneRegistration",
      ],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${logisticsCookie}`, `Origin: ${ORIGIN}`],
    );
  });

  // GH-62 (BO-11, FE-05): the public side answers 422 (no solved captcha, no live token) and 429 after the limits, both documented; a
  // made-up upload_token or file passes the schema, so `positive_data_acceptance` is off. Flows in driver-applications.int.test.ts.
  it("finds no difference on the driver application (public)", async () => {
    await schemathesis(
      ["startDriverApplication", "addDriverApplicationDocument", "createDriverApplication"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
    );
  });
  it("finds no difference on the driver applications of staff, signed in as Logistique", async () => {
    await schemathesis(
      [
        "listDriverApplications",
        "getDriverApplication",
        "getDriverApplicationDocument",
        "acceptDriverApplication",
        "refuseDriverApplication",
      ],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${logisticsCookie}`, `Origin: ${ORIGIN}`],
    );
  });

  // confirmOrder is for staff: signed in as an agent, it answers 200 or 409 for the seeded order and 404 for the others.
  it("finds no difference on confirmOrder, signed in as an agent", async () => {
    await schemathesis(
      ["confirmOrder"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${staffCookie}`, `Origin: ${ORIGIN}`],
    );
  });

  // GH-234 (C3): the cash routes, one run per role. An id made by Schemathesis is 404 (documented, EX17), a body that breaks the schema
  // is 400 and the rules (409, 422) depend on the state of a session, so `positive_data_acceptance` is off like for the order routes.
  // `negative_data_rejection` is off: the fixed session header means no request lacks it. `ignored_auth` is off on the bearer run (the
  // routes list the cookie OR the bearer, see the driver runs above). The lists carry one session of each state, so every state's body is
  // checked against the schema. The full flow, the roles and the refusals are in cash.int.test.ts.
  it("finds no difference on the cash routes, signed in as the driver with the bearer", async () => {
    await schemathesis(
      [
        "listCashSessions",
        "getCashSession",
        "declareCashHandover",
        "confirmCashCount",
        "enterMissionCash",
      ],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection", "ignored_auth"],
      [`Authorization: Bearer ${driverBearer}`],
    );
  });
  it("finds no difference on the cash routes, signed in as the cashier", async () => {
    await schemathesis(
      ["listCashSessions", "getCashSession", "countCashSession"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${cashierCookie}`, `Origin: ${ORIGIN}`],
    );
  });
  it("finds no difference on the cash routes, signed in as the accountant", async () => {
    await schemathesis(
      ["listCashSessions", "getCashSession", "resolveCashGap"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${accountantCookie}`, `Origin: ${ORIGIN}`],
    );
  });

  // INV1: the invoice routes, signed in as the accountant (who reads all). An id made by Schemathesis is 404 (documented, EX09), a cursor or a
  // date that is schema-valid but unreadable is 400, so `positive_data_acceptance` is off like for the cash routes; `negative_data_rejection`
  // is off (the Cookie header is fixed). The amounts, the scopes and the pages are in invoices.int.test.ts.
  it("finds no difference on the invoice routes, signed in as the accountant", async () => {
    await schemathesis(
      ["listInvoices", "getInvoice"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${accountantCookie}`, `Origin: ${ORIGIN}`],
    );
  });

  // ADM5: the staff accounts. An id made by Schemathesis is 404, a role change or a resend depends on the state (409), so
  // `positive_data_acceptance` is off, and `negative_data_rejection` too (the Cookie header is fixed). The flows are in staff-users.int.test.ts.
  it("finds no difference on the staff account routes, signed in as an admin", async () => {
    await schemathesis(
      ["listStaffUsers", "createStaffUser", "updateStaffUser", "resendStaffInvitation"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${adminCookie}`, `Origin: ${ORIGIN}`],
    );
  });
  // BOR7: the customer records, signed in as an admin. A made-up id is 404, a cursor that is schema-valid but unreadable and a blank name are 400,
  // a taken phone 422 and a locked contact 409, all documented, so `positive_data_acceptance` is off, and `negative_data_rejection` too (the
  // Cookie header is fixed). The figures, the rights and the rules are in customer-records.int.test.ts.
  it("finds no difference on the customer record routes, signed in as an admin", async () => {
    await schemathesis(
      [
        "listCustomerRecords",
        "createCustomerRecord",
        "getCustomerRecord",
        "updateCustomerRecord",
        "suspendCustomerRecord",
        "reopenCustomerRecord",
      ],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${adminCookie}`, `Origin: ${ORIGIN}`],
    );
  });
  // RA7: the alerts of staff. A made-up id is 404 and a schema-valid cursor that is no alert 400, both documented, so
  // `positive_data_acceptance` is off, and `negative_data_rejection` too (the Cookie header is fixed). The rest is in alerts.int.test.ts.
  it("finds no difference on the alerts of staff, signed in as an admin", async () => {
    await schemathesis(
      ["listStaffAlerts", "updateStaffAlert"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${adminCookie}`, `Origin: ${ORIGIN}`],
    );
  });
  it("finds no difference on the role changes, signed in as management", async () => {
    await schemathesis(
      ["listRoleChanges", "approveRoleChange"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${managementCookie}`, `Origin: ${ORIGIN}`],
    );
  });
  it("finds no difference on the staff invitation routes (public)", async () => {
    await schemathesis(
      ["openStaffInvitation", "acceptStaffInvitation"],
      ["unsupported_method", "positive_data_acceptance"],
    );
  });

  // GES-07: mileage, maintenance, equipment and fleet expenses, signed in as Logistique. A made-up vehicle or record id is 404
  // and a rule across stored data is a documented 409 or 422 (`positive_data_acceptance`); the rules are in fleet.int.test.ts.
  it("GES-07 finds no difference on the fleet operations, signed in as Logistique", async () => {
    await schemathesis(
      [
        "listVehicleMileage",
        "addVehicleMileage",
        "removeVehicleMileage",
        "listVehicleMaintenance",
        "createVehicleMaintenance",
        "updateVehicleMaintenance",
        "removeVehicleMaintenance",
        "listEquipment",
        "createEquipment",
        "updateEquipment",
        "listFleetExpenses",
        "createFleetExpense",
        "getFleetExpense",
        "updateFleetExpense",
        "removeFleetExpense",
      ],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${logisticsCookie}`, `Origin: ${ORIGIN}`],
    );
  });
});
