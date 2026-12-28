import type { CallBridge } from "../orders/call-bridge.ts";
import { alertsOptions } from "../alerts/wiring.ts";
import { merchantsOptions } from "../merchants/wiring.ts";
import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import pg from "pg";
import { Keys } from "../auth/crypto.ts";
import { Passwords } from "../auth/password.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { createApp } from "../app.ts";
import { cashOptions } from "../cash/wiring.ts";
import { Db } from "../db/index.ts";
import { DELIVERY_CODE_SEAL_INFO, openDeliveryCode } from "../driver/delivery-code-seal.ts";
import { enrol } from "../driver/enrol-cli.ts";
import { dispatchOptions } from "../dispatch/wiring.ts";
import { driverOptions } from "../driver/wiring.ts";
import { MemoryFileStore } from "../files/file-store.ts";
import { FakeScanner } from "../files/scan.ts";
import { documentsOptions } from "../documents/wiring.ts";
import { driverApplicationsOptions } from "../driver-applications/wiring.ts";
import { invoicesOptions } from "../invoices/wiring.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { meOptions } from "../me/wiring.ts";
import { ordersOptions } from "../orders/wiring.ts";
import { pushOptions } from "../push/wiring.ts";
import { RecordsController } from "../customers/records.controller.ts";
import { RecordsRepo } from "../customers/records.repo.ts";
import { RecordsService } from "../customers/records.service.ts";
import { reportsOptions } from "../reports/wiring.ts";
import { vehiclesOptions } from "../vehicles/wiring.ts";
import { staffFilesOptions } from "../staff-files/wiring.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import { stagingEnrol, startRedis, startTestDb, type TestDb } from "./harness.ts";

// GH-230 slice 3 (LIV-05, LIV-06, LIV-07, R401, R402): what the delivery-leg and the proof tests share. Fake names, Tunisian-format fake phones.

export const ORIGIN = "https://gofast.example";
export const SECRET = "s".repeat(40);
export const PIN = "4821";
export type Res = { statusCode: number; json: () => any }; // eslint-disable-line @typescript-eslint/no-explicit-any

export type Env = Awaited<ReturnType<typeof startDelivery>>;

/** The database, redis and the app, with a clock the test moves (ahead of the database's now(), so a mission accepted an hour ago is before every event). */
export async function startDelivery(
  extra: {
    files?: MemoryFileStore;
    vapidPublicKey?: string;
    /** APP-04: the app's push is on (with `vapidPublicKey`). */
    fcm?: boolean;
    /** SUI-08: masked calls on, through this provider. Absent: calls off. With `files` (the order routes). */
    calls?: CallBridge;
    reports?: boolean;
    records?: boolean;
    /** GES-02: the documents library (in-memory object store, fake scanner). */
    documents?: boolean;
    /** The merchant space: keys, partner reads, webhooks and labels. */
    merchants?: boolean;
    /** The idempotency store of the real API (core.idempotency_keys) instead of the in-memory one. */
    sharedIdempotency?: boolean;
    /** Quotes, orders and the recipient link, on the same clock. Not with `files`. */
    checkout?: boolean;
  } = {},
) {
  const testDb: TestDb = await startTestDb();
  const r = await startRedis();
  const redis: Redis = createRedis(r.url);
  const db = new Db(testDb.url("fastgo_app"), 8);
  const migrator = new pg.Client({ connectionString: testDb.url("fastgo_migrator") });
  await migrator.connect();
  await stagingEnrol(testDb.superClient);
  const clock = { now: Date.now() + 3_600_000 };
  const passwords = new Passwords();
  const deps = {
    db,
    redis,
    authSecret: SECRET,
    totpKey: Buffer.alloc(32, 7),
    now: () => new Date(clock.now),
    passwords,
  };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(
    auth,
    driverOptions({ ...deps, callsOn: extra.calls !== undefined }),
    dispatchOptions({ db, authSecret: SECRET, now: () => new Date(clock.now) }),
    cashOptions({ db, now: () => new Date(clock.now) }),
    alertsOptions({ db, now: () => new Date(clock.now) }),
    vehiclesOptions({ db, now: () => new Date(clock.now) }),
    staffFilesOptions({ db, now: () => new Date(clock.now) }),
    // SUI-05: the sender's reads of the proofs, only for the file that asks for them (it brings the object store).
    ...(extra.files
      ? [
          ordersOptions({
            ...deps,
            proofs: { files: extra.files },
            ...(extra.calls ? { calls: { bridge: extra.calls } } : {}),
          }),
        ]
      : []),
    ...(extra.checkout
      ? [pricingOptions(deps), ordersOptions({ ...deps, webUrl: ORIGIN, guest: auth.csrf })]
      : []),
    // FE-13: the push routes and the account's own, for the file that asks for them.
    ...(extra.vapidPublicKey
      ? [meOptions(deps), pushOptions({ ...deps, publicKey: extra.vapidPublicKey, app: extra.fcm })]
      : []),
    // BO-17: the reports of screen A29, on the same clock.
    ...(extra.reports ? [reportsOptions({ db, now: () => new Date(clock.now) })] : []),
    // The library (`documents`) opens a COD statement through the merchants module.
    ...(extra.merchants || extra.documents
      ? [
          merchantsOptions({
            db,
            redis,
            imports: { redis, authSecret: SECRET },
            webhookSecretKey: Buffer.alloc(32, 9),
          }),
        ]
      : []),
    // BO-10: the customer records of A11, on the same clock (their 30 days end at the read).
    ...(extra.documents
      ? [
          // The library opens invoices and application papers through their own services.
          invoicesOptions({ db }),
          driverApplicationsOptions({
            ...deps,
            altchaHmacKey: "h".repeat(40),
            files: new MemoryFileStore(),
            scanner: new FakeScanner(),
          }),
          documentsOptions({ db, files: new MemoryFileStore(), scanner: new FakeScanner() }),
        ]
      : []),
    ...(extra.records
      ? [
          {
            controllers: [RecordsController],
            providers: [
              {
                provide: RecordsService,
                useValue: new RecordsService({
                  port: new RecordsRepo(db),
                  now: () => new Date(clock.now),
                }),
              },
            ],
          },
        ]
      : []),
  );
  const app: NestFastifyApplication = await createApp(
    { trustProxy: false },
    {
      ...auth,
      controllers: merged.controllers,
      providers: merged.providers,
      ...(extra.sharedIdempotency
        ? { idempotency: new DbIdempotencyStore(db, () => clock.now) }
        : {}),
    },
  );
  await testDb.superClient.query(
    `insert into core.zones (name, name_ar, name_en, governorate) values ('Alpha', 'ألفا', 'Alpha', 'Tunis'), ('Bravo', 'برافو', 'Bravo', 'Ariana')`,
  );
  const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
  const one = async (text: string, values: unknown[] = []) => (await q(text, values)).rows[0];
  let seq = 0;

  /** A driver with a phone, a bearer session and duty on. */
  async function driver() {
    seq += 1;
    const done = await enrol(
      migrator,
      new Keys(SECRET),
      passwords,
      { name: "Karim Ben Salah", phone: `+2165${String(7000000 + seq)}`, label: "Samsung A14" },
      PIN,
    );
    const device = (
      await q("select id from core.driver_devices where driver_id = $1 and removed_at is null", [
        done.driverId,
      ])
    ).rows[0].id as string;
    const from = (
      await q(
        "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
        [done.driverId],
      )
    ).rows[0].v as string;
    const bearer = await new SessionStore(redis).create(done.driverId, true, from, {
      deviceId: device,
      bearer: true,
    });
    await q(`insert into core.driver_duty (driver_id, on_duty, since) values ($1, true, now())`, [
      done.driverId,
    ]);
    return { id: done.driverId, bearer, device };
  }

  /**
   * An order `picked_up` with `n` parcels `taken` (barcodes FGP-<seq>-<i>), a recipient in locale `locale`, and its `proposed` delivery mission
   * for `driverId` (what `pickedUp` makes). Fake names, fake phones.
   */
  async function delivery(
    driverId: string,
    o: {
      n?: number;
      locale?: string;
      parcelStatus?: string;
      orderStatus?: string;
      missionStatus?: string;
      /** A merchant order (an order with a company), the only one that may carry COD (FIN-06). */
      merchant?: boolean;
      /** The COD of each parcel, by position (a merchant order only; frozen once the order is confirmed). */
      cods?: number[];
    } = {},
  ) {
    seq += 1;
    const n = o.n ?? 2;
    const zones = (await q("select id from core.zones order by name")).rows as { id: string }[];
    const owner = (
      await q(
        `insert into core.accounts (kind, role, full_name) values ('customer', 'individual', 'Client Test') returning id`,
      )
    ).rows[0].id as string;
    const company = o.merchant
      ? ((
          await one(`insert into core.companies (legal_name) values ('Boutique Test') returning id`)
        ).id as string)
      : null;
    const pickup = (
      await q(
        `insert into core.addresses (owner_account_id, owner_company_id, line, zone_id)
         values (case when $3::uuid is null then $1::uuid end, $3, 'Rue du Départ 1', $2) returning id`,
        [owner, zones[0]!.id, company],
      )
    ).rows[0].id as string;
    const dest = (
      await q(
        `insert into core.addresses (owner_account_id, owner_company_id, line, zone_id)
         values (case when $3::uuid is null then $1::uuid end, $3, 'Avenue de l''Arrivée 9', $2) returning id`,
        [owner, zones[1]!.id, company],
      )
    ).rows[0].id as string;
    const phone = `+2162099${String(1000 + seq)}`;
    const recipient = (
      await q(
        `insert into core.recipients (owner_account_id, owner_company_id, name, phone_e164, address_id)
         values (case when $4::uuid is null then $1::uuid end, $4, 'Leila Destinataire', $2, $3) returning id`,
        [owner, phone, dest, company],
      )
    ).rows[0].id as string;
    const order = (
      await q(
        `insert into core.orders (tracking_number, owner_account_id, created_by, service, payment_mode, freight_payer, total_millimes,
                                  pickup_address_id, recipient_id, sender_name, sender_phone, recipient_locale, owner_company_id)
         values ($1, case when $6::uuid is null then $2::uuid end, $2, 'standard', 'account', 'sender', 10000, $3, $4, 'Sami Expéditeur', '+21620555000', $5, $6) returning id`,
        [
          `FG-D${String(seq).padStart(3, "0")}-0000`,
          owner,
          pickup,
          recipient,
          o.locale ?? "fr",
          company,
        ],
      )
    ).rows[0].id as string;
    const parcels: string[] = [];
    for (let i = 1; i <= n; i++) {
      parcels.push(
        (
          await q(
            `insert into core.parcels (order_id, size, weight_declared_g, proof_level, position, cod_millimes, status, barcode)
             values ($1, 'small', 800, case when $5::bigint > 0 then 'codeOrAgentPhoneWithSignatureAndPhoto' else 'codeOrPhotoWithPosition' end, $2, $5, $3, $4) returning id`,
            [
              order,
              i,
              o.parcelStatus ?? "taken",
              `FGP-${String(seq).padStart(4, "0")}-${i}`,
              o.cods?.[i - 1] ?? 0,
            ],
          )
        ).rows[0].id as string,
      );
    }
    await q("update core.orders set status = $2 where id = $1", [
      order,
      o.orderStatus ?? "picked_up",
    ]);
    const status = o.missionStatus ?? "proposed";
    const mission = (
      await one(
        `insert into core.missions (order_id, driver_id, kind, status, offered_at, accepted_at, arrived_at)
         values ($1, $2, 'delivery', $3, now(),
                 case when $3::text in ('accepted', 'arrived') then date_trunc('milliseconds', now() - interval '1 hour') end,
                 case when $3::text = 'arrived' then date_trunc('milliseconds', now() - interval '30 minutes') end) returning id`,
        [order, driverId, status],
      )
    ).id as string;
    return { order, mission, parcels, phone };
  }

  /** A signed-in staff account of a role (a cookie session), for the routes of dispatch and incidents (GH-26). */
  async function staff(role: string) {
    seq += 1;
    const id = (
      await q(
        `insert into core.accounts (kind, role, full_name) values ('staff', $1, 'Test') returning id`,
        [role],
      )
    ).rows[0].id as string;
    const from = (
      await q(
        "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
        [id],
      )
    ).rows[0].v as string;
    return { id, cookie: await new SessionStore(redis).create(id, true, from) };
  }
  const staffPost = (s: { cookie: string }, url: string, payload: unknown): Promise<Res> =>
    app.inject({
      method: "POST",
      url,
      remoteAddress: "10.26.0.1",
      payload: payload as object,
      headers: { cookie: `session=${s.cookie}`, origin: ORIGIN },
    }) as unknown as Promise<Res>;
  const staffGet = (s: { cookie: string }, url: string): Promise<Res> =>
    app.inject({
      method: "GET",
      url,
      remoteAddress: "10.26.0.1",
      headers: { cookie: `session=${s.cookie}`, origin: ORIGIN },
    }) as unknown as Promise<Res>;

  /** A cookie session of an existing account (a customer: the sender of an order; `false` for a merchant's, a phone binding for a driver's web session). */
  async function session(
    id: string,
    persistent = true,
    device?: { deviceId: string; bearer: boolean },
  ) {
    const from = (
      await q(
        "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
        [id],
      )
    ).rows[0].v as string;
    return { id, cookie: await new SessionStore(redis).create(id, persistent, from, device) };
  }

  /** A scanned, stored photo of the mission (what the photo route writes), unused. */
  async function photo(driverId: string, missionId: string) {
    const file = (
      await q(
        `insert into core.files (storage_key, mime_type, size_bytes, sha256, scanned_at)
         values ($1, 'image/jpeg', 2000, $2, now()) returning id`,
        [`photo/${randomUUID()}`, "a".repeat(64)],
      )
    ).rows[0].id as string;
    return (
      await q(
        `insert into core.mission_photos (mission_id, file_id, driver_id) values ($1, $2, $3) returning id`,
        [missionId, file, driverId],
      )
    ).rows[0].id as string;
  }

  const iso = (offsetMs = 0) => new Date(clock.now + offsetMs).toISOString();
  const auth_ = (d: { bearer: string }) => ({ authorization: `Bearer ${d.bearer}` });
  const accept = (d: { bearer: string }, id: string): Promise<Res> =>
    app.inject({
      method: "POST",
      url: `/v1/missions/${id}/accept`,
      remoteAddress: "127.0.0.1",
      headers: auth_(d),
    }) as unknown as Promise<Res>;
  const list = (d: { bearer: string }, query = ""): Promise<Res> =>
    app.inject({
      method: "GET",
      url: `/v1/missions${query}`,
      remoteAddress: "127.0.0.1",
      headers: auth_(d),
    }) as unknown as Promise<Res>;
  const event = (d: { bearer: string }, id: string, body: Record<string, unknown>): Promise<Res> =>
    app.inject({
      method: "POST",
      url: `/v1/missions/${id}/events`,
      remoteAddress: "127.0.0.1",
      payload: { event_id: randomUUID(), occurred_at: iso(), ...body },
      headers: auth_(d),
    }) as unknown as Promise<Res>;
  const proof = (
    d: { bearer: string },
    parcel: string,
    body: Record<string, unknown>,
  ): Promise<Res> =>
    app.inject({
      method: "POST",
      url: `/v1/parcels/${parcel}/proofs`,
      remoteAddress: "127.0.0.1",
      payload: body,
      headers: auth_(d),
    }) as unknown as Promise<Res>;

  /** The body of a proof: a fresh event id, now, the code, online unless said otherwise. */
  const proofBody = (code: string, o: Record<string, unknown> = {}) => ({
    event_id: randomUUID(),
    occurred_at: iso(),
    client_sent_at: iso(),
    proof: {
      kind: "code",
      code,
      checked_offline: false,
      offline_failed_attempts: 0,
      ...((o.proof as object | undefined) ?? {}),
    },
    ...Object.fromEntries(Object.entries(o).filter(([k]) => k !== "proof")),
  });

  /** An `arrived` delivery mission whose parcels are `in_transit` with a known code each (the codes by the API's own path: the accept). */
  async function arrivedWithCodes(
    d: { id: string; bearer: string },
    n = 2,
    o: { merchant?: boolean; cods?: number[] } = {},
  ) {
    const m = await delivery(d.id, { n, ...o });
    const accepted = await accept(d, m.mission);
    if (accepted.statusCode !== 200) throw new Error(`accept: ${accepted.statusCode}`);
    // The driver arrives 30 minutes after the acceptance (the clock moves), by the real route: `occurred_at` is not before the acceptance.
    clock.now += 30 * 60_000;
    const arrived = await event(d, m.mission, { type: "arrived" });
    if (arrived.statusCode !== 200) throw new Error(`arrived: ${arrived.statusCode}`);
    return m;
  }

  /** Overwrite the code of a parcel with a known one (the HMAC the API would have stored), keeping its offline fields coherent. */
  async function setCode(parcel: string, code: string) {
    const { createHmac } = await import("node:crypto");
    const hash = createHmac("sha256", SECRET)
      .update(`delivery-code\0${parcel}:${code}`)
      .digest("base64url");
    await q("update core.delivery_codes set code_hash = $2 where parcel_id = $1", [parcel, hash]);
  }

  /** The codes of an order's parcels (by position), opened from `code_sealed` with the key the API derives (SUI-02): the tests' only way to know them. */
  async function codesOf(order: string): Promise<string[]> {
    const key = new Keys(SECRET).derive(DELIVERY_CODE_SEAL_INFO);
    const rows = (
      await q(
        `select c.code_sealed from core.delivery_codes c join core.parcels p on p.id = c.parcel_id where p.order_id = $1 order by p.position`,
        [order],
      )
    ).rows as { code_sealed: string }[];
    return rows.map((r) => openDeliveryCode(key, r.code_sealed));
  }

  async function stop() {
    await app?.close();
    await migrator?.end().catch(() => undefined);
    redis?.disconnect();
    await db?.close().catch(() => undefined);
    await r.stop();
    await testDb?.stop();
  }

  return {
    redisUrl: r.url,
    testDb,
    app,
    clock,
    q,
    one,
    driver,
    delivery,
    accept,
    list,
    event,
    proof,
    proofBody,
    arrivedWithCodes,
    setCode,
    codesOf,
    iso,
    session,
    staff,
    staffPost,
    staffGet,
    photo,
    /** A connection string of the test database ("postgres" is the superuser), for tests that need their own clients. */
    url: testDb.url,
    stop,
  };
}
