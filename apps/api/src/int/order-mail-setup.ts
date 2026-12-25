import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { dispatchOptions } from "../dispatch/wiring.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { merchantsOptions } from "../merchants/wiring.ts";
import { ordersOptions } from "../orders/wiring.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// CLX1 (CMD-06): what order-slip.int.test.ts and order-email.int.test.ts share: the API over a real database and Redis, two zones,
// accounts with a session, and one order placed over HTTP.

const ORIGIN = "https://gofast.example";
const square = (lon: number) =>
  `ST_Multi(ST_GeomFromText('POLYGON((${lon} 36, ${lon + 0.1} 36, ${lon + 0.1} 36.1, ${lon} 36.1, ${lon} 36))', 4326))::geography`;

export type Who = { id: string; phone: string; cookie: string };
export type OrderWorld = {
  testDb: TestDb;
  app: NestFastifyApplication;
  workerDb: Db;
  appDb: Db;
  redis: Redis;
  q: (text: string, values?: unknown[]) => Promise<{ rows: any[] }>; // eslint-disable-line @typescript-eslint/no-explicit-any
  account: (role: string) => Promise<Who>;
  /** Places an order over HTTP and answers it; `key` replays it. */
  place: (who: Who, key?: string, body?: unknown) => Promise<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  orderBody: (who: Who) => Promise<unknown>;
  stop: () => Promise<void>;
};

/** `now`: the clock of the app (CMD-11 moves it); default: the real one. */
export async function startOrderWorld(opts: { now?: () => Date } = {}): Promise<OrderWorld> {
  const testDb = await startTestDb();
  const r = await startRedis();
  const redis: Redis = createRedis(r.url);
  const appDb = new Db(testDb.url("fastgo_app"), 6);
  const workerDb = new Db(testDb.url("fastgo_worker"), 2);
  const q: OrderWorld["q"] = (text, values = []) => testDb.superClient.query(text, values);
  await q(
    `insert into core.zones (id, name, name_ar, name_en, governorate, area, active) values
       ($1, 'Alpha', 'ألفا', 'Alpha town', 'Tunis', ${square(10)}, true),
       ($2, 'Bravo', 'برافو', 'Bravo town', 'Ariana', ${square(10.1)}, true)`,
    [randomUUID(), randomUUID()],
  );
  const deps = {
    db: appDb,
    redis,
    authSecret: "s".repeat(40),
    totpKey: Buffer.alloc(32, 6),
    now: opts.now,
  };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(
    auth,
    pricingOptions(deps),
    ordersOptions({ ...deps, webUrl: "https://app.gofast.example", guest: auth.csrf }),
    // BO-08: the labels and the parcel search, for the scan of what is printed.
    merchantsOptions(deps),
    dispatchOptions(deps),
  );
  const app = await createApp(
    { trustProxy: false },
    {
      ...auth,
      controllers: merged.controllers,
      providers: merged.providers,
      idempotency: new DbIdempotencyStore(appDb, Date.now),
    },
  );

  let n = 0;
  const account: OrderWorld["account"] = async (role) => {
    n += 1;
    const phone = `+2162077${String(1000 + n)}`;
    const staff = role !== "individual" && role !== "merchant";
    const id = (
      await q(
        `insert into core.accounts (kind, role, full_name, phone_e164, phone_verified_at)
         values ($1, $2, 'Compte Fictif', $3, now()) returning id`,
        [staff ? "staff" : role === "merchant" ? "merchant" : "customer", role, phone],
      )
    ).rows[0].id as string;
    const v = (
      await q(
        "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
        [id],
      )
    ).rows[0].v as string;
    if (role === "merchant") {
      const company = (
        await q("insert into core.companies (legal_name) values ('Boutique Fictive') returning id")
      ).rows[0].id as string;
      await q(
        "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
        [company, id],
      );
    }
    return { id, phone, cookie: await new SessionStore(redis).create(id, staff, v) };
  };
  const post = async (who: Who, url: string, body: unknown, key?: string) =>
    app.inject({
      method: "POST",
      url,
      remoteAddress: "10.60.0.1",
      payload: body as object,
      headers: {
        origin: ORIGIN,
        cookie: `session=${who.cookie}`,
        ...(key ? { "idempotency-key": key } : {}),
      },
    });
  const orderBody: OrderWorld["orderBody"] = async (who) => {
    const quote = await post(who, "/v1/quotes", {
      service: "standard",
      parcel_type: "small",
      parcels: [{ weight_g: 1000 }, { weight_g: 3500 }],
      departure: { text: "12 Rue Fictive du Test", pin: { x: 10.05, y: 36.05 } },
      arrival: { text: "34 Avenue Fictive", pin: { x: 10.15, y: 36.05 } },
    });
    if (quote.statusCode !== 201) throw new Error(quote.body);
    const at = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
    return {
      quote_id: quote.json().id,
      accepted_total_millimes: quote.json().total_millimes,
      sender: {
        name: "Expéditeur Test",
        phone: who.phone,
        address: { text: "12 Rue Fictive du Test", pin: { x: 10.05, y: 36.05 } },
        slot: { start_at: at(24), end_at: at(26) },
      },
      recipient: {
        name: "Destinataire Test",
        phone: "+21620999001",
        address: { text: "34 Avenue Fictive", pin: { x: 10.15, y: 36.05 } },
      },
      parcel: {
        type: "small",
        parcels: [{ weight_g: 1000 }, { weight_g: 3500 }],
        content: "Documents",
        fragile: false,
        packaging: false,
      },
      service: { code: "standard" },
      payment_mode: "cashPickup",
      terms_accepted: true,
    };
  };
  const place: OrderWorld["place"] = async (who, key = randomUUID(), body) => {
    const res = await post(who, "/v1/orders", body ?? (await orderBody(who)), key);
    if (res.statusCode !== 201) throw new Error(res.body);
    return res.json();
  };
  return {
    testDb,
    app,
    appDb,
    workerDb,
    redis,
    q,
    account,
    place,
    orderBody,
    stop: async () => {
      await app.close();
      await appDb.close();
      await workerDb.close();
      redis.disconnect();
      await r.stop();
      await testDb.stop();
    },
  };
}
