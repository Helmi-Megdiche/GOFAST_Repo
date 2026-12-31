import { randomUUID } from "node:crypto";
import { CODE_VALIDITY_MS } from "@fastgo/domain";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { runSmsOutbox } from "../auth/outbox-worker.ts";
import { Passwords } from "../auth/password.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { codeText, SmsSender } from "../auth/sms.ts";
import { authOptions } from "../auth/wiring.ts";
import { customersOptions } from "../customers/wiring.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { ordersOptions } from "../orders/wiring.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import { nextCodeMinute, startRedis, startTestDb, type TestDb } from "./harness.ts";

// BO-04, CMD-03, R101, R102: the phone order of a person with no account. The agent sends a code, types what the caller reads, then places
// the order for the account. Over HTTP against a real database, Redis and the SMS worker. Fake names and phones.

const ORIGIN = "https://gofast.example";
const PASSWORD = "correct horse battery";
const MINUTES = CODE_VALIDITY_MS / 60_000;

class CaptureSms extends SmsSender {
  sent: { phone: string; text: string }[] = [];
  override async send(phone: string, text: string): Promise<void> {
    this.sent.push({ phone, text });
  }
  to(phone: string): string[] {
    return this.sent.filter((s) => s.phone === phone).map((s) => s.text);
  }
  codeFor(phone: string): string {
    const m = this.to(phone).at(-1)?.match(/\d{6}/);
    if (!m) throw new Error("no code sent");
    return m[0];
  }
}

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let workerDb: Db;
let app: NestFastifyApplication;
const sms = new CaptureSms();
const square = (lon: number, lat: number) =>
  `ST_Multi(ST_GeomFromText('POLYGON((${lon} ${lat}, ${lon + 0.1} ${lat}, ${lon + 0.1} ${lat + 0.1}, ${lon} ${lat + 0.1}, ${lon} ${lat}))', 4326))::geography`;
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 8);
  workerDb = new Db(testDb.url("fastgo_worker"), 2);
  await q(
    `insert into core.zones (id, name, name_ar, name_en, governorate, area, active) values
       ($1, 'Alpha', 'ألفا', 'Alpha town', 'Tunis', ${square(10, 36)}, true),
       ($2, 'Bravo', 'برافو', 'Bravo town', 'Ariana', ${square(10.1, 36)}, true)`,
    [randomUUID(), randomUUID()],
  );
  const deps = {
    db: appDb,
    redis,
    authSecret: "s".repeat(40),
    totpKey: Buffer.alloc(32, 6),
    passwords: new Passwords(),
  };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(
    auth,
    pricingOptions(deps),
    ordersOptions({ ...deps, guest: auth.csrf }),
    customersOptions(deps),
  );
  app = await createApp(
    { trustProxy: false },
    {
      ...auth,
      controllers: merged.controllers,
      providers: merged.providers,
      idempotency: new DbIdempotencyStore(appDb),
    },
  );
}, 240_000);
afterAll(async () => {
  await app?.close();
  await appDb?.close();
  await workerDb?.close();
  redis?.disconnect();
  await stopRedis?.();
  await testDb?.stop();
});

type Res = {
  statusCode: number;
  headers: Record<string, unknown>;
  body: string;
  json: () => any; // eslint-disable-line @typescript-eslint/no-explicit-any
};
let ipSeq = 0;
const call = (
  method: "GET" | "POST",
  url: string,
  opts: { body?: unknown; cookie?: string; key?: string } = {},
): Promise<Res> => {
  ipSeq += 1;
  return app.inject({
    method,
    url,
    remoteAddress: `10.41.${Math.floor(ipSeq / 250)}.${ipSeq % 250}`,
    payload: opts.body as object | undefined,
    headers: {
      origin: ORIGIN,
      ...(opts.cookie ? { cookie: `session=${opts.cookie}` } : {}),
      ...(opts.key ? { "idempotency-key": opts.key } : {}),
    },
  }) as unknown as Promise<Res>;
};

let phoneSeq = 0;
const nextPhone = () => `+2162${String(8000000 + (phoneSeq += 1))}`;

type Staff = { id: string; cookie: string; phone: string };
async function staff(role: string): Promise<Staff> {
  const phone = nextPhone();
  const kind = role === "individual" ? "customer" : role === "merchant" ? "merchant" : "staff";
  const id = (
    await q(
      `insert into core.accounts (kind, role, full_name, phone_e164) values ($1, $2, 'Compte Test', $3) returning id`,
      [kind, role, phone],
    )
  ).rows[0].id as string;
  if (role === "merchant") {
    const company = (
      await q("insert into core.companies (legal_name) values ('Boutique Test') returning id")
    ).rows[0].id as string;
    await q(
      "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
      [company, id],
    );
  }
  const validFrom = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0].v as string;
  const driver =
    role === "driver"
      ? {
          deviceId: (
            await q(
              `insert into core.driver_devices (driver_id, device_hash, pin_hash) values ($1, $2, 'x') returning id`,
              [id, randomUUID().replace(/-/g, "").padEnd(43, "A")],
            )
          ).rows[0].id as string,
          bearer: false,
        }
      : undefined;
  const cookie = await new SessionStore(redis).create(id, kind === "staff", validFrom, driver);
  return { id, cookie, phone };
}

const send = (who: { cookie?: string }, phone: string, locale = "fr") =>
  call("POST", "/v1/customer-phone-checks", { body: { phone, locale }, cookie: who.cookie });
const verify = (who: { cookie?: string }, phone: string, code: string, locale = "fr") =>
  call("POST", "/v1/customer-phone-checks/verify", {
    body: { phone, locale, code },
    cookie: who.cookie,
  });
const drain = async () => {
  for (let i = 0; i < 6; i += 1) await runSmsOutbox(workerDb, sms);
};
/** A code sent by the agent and read back from the SMS. */
async function codeSent(who: Staff, phone: string, locale = "fr"): Promise<string> {
  const res = await send(who, phone, locale);
  expect(res.statusCode, res.body).toBe(202);
  await drain();
  return sms.codeFor(phone);
}
const wrongOf = (code: string) => (code === "000000" ? "111111" : "000000");
/** The resend delay of the phone is one minute: the tests forget it rather than wait. */
const forgetSends = async () => {
  const keys = await redis.keys("pc*");
  if (keys.length) await redis.del(...keys);
};

const accountsOf = async (phone: string) =>
  (
    await q(
      `select id, kind, role, status, full_name, password_hash, google_sub, locale, phone_verified_at
         from core.accounts where phone_e164 = $1`,
      [phone],
    )
  ).rows;
const auditOf = async (entityId: string) =>
  (
    await q(
      `select actor_id, actor_role, action, entity, details from gestion.audit_events where entity_id = $1 order by at, id`,
      [entityId],
    )
  ).rows;
const count = async (sql: string) => Number((await q(sql)).rows[0].n);
const accountCount = () => count("select count(*) as n from core.accounts");
const smsRows = () => count("select count(*) as n from core.outbox where topic = 'sms.code'");

/** An order taken by phone for `customerId`; without it, `who` orders for themself. */
async function placeFor(
  who: Staff,
  customerId: string | undefined,
  phone: string,
  name: string,
  proofId?: string,
) {
  const quote = await call("POST", "/v1/quotes", {
    body: {
      service: "standard",
      parcel_type: "small",
      parcels: [{ weight_g: 1000 }],
      departure: { text: "12 Rue du Test", pin: { x: 10.05, y: 36.05 } },
      arrival: { text: "34 Avenue du Test", pin: { x: 10.15, y: 36.05 } },
    },
  });
  expect(quote.statusCode, quote.body).toBe(201);
  const at = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
  return call("POST", "/v1/orders", {
    cookie: who.cookie,
    key: randomUUID(),
    body: {
      quote_id: quote.json().id,
      accepted_total_millimes: quote.json().total_millimes,
      customer_id: customerId,
      phone_check_id: proofId,
      sender: {
        name,
        phone,
        address: { text: "12 Rue du Test", pin: { x: 10.05, y: 36.05 } },
        slot: { start_at: at(24), end_at: at(26) },
      },
      recipient: {
        name: "Destinataire Test",
        phone: "+21620999001",
        address: { text: "34 Avenue du Test", pin: { x: 10.15, y: 36.05 } },
        sms_locale: "fr",
      },
      parcel: {
        type: "small",
        parcels: [{ weight_g: 1000 }],
        content: "Documents",
        fragile: false,
        packaging: false,
      },
      service: { code: "standard" },
      payment_mode: "cashPickup",
      terms_accepted: true,
    },
  });
}

describe("BO-04 CMD-03 R102: the caller with no account", () => {
  it("BO-04 CMD-03 R102: an agent sends a code to an unknown phone, the caller's code makes a light account, and the phone order is placed for it", async () => {
    const agent = await staff("agent");
    const phone = nextPhone();
    const sent = await send(agent, phone, "en");
    expect(sent.statusCode, sent.body).toBe(202);
    expect(Object.keys(sent.json()).sort()).toEqual(["expires_at", "resend_at"]);
    await drain();
    const code = sms.codeFor(phone);
    expect(sms.to(phone)).toEqual([codeText("en", code, MINUTES, "customerPhone")]);
    expect(await accountsOf(phone)).toHaveLength(0);

    const res = await verify(agent, phone, code, "en");
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers["set-cookie"]).toBeUndefined();
    const id = res.json().id as string;
    expect(res.json()).toEqual({ id, kind: "customer", name: "", phone_verified: true });
    const [made] = await accountsOf(phone);
    expect(made).toMatchObject({
      id,
      role: "individual",
      status: "active",
      full_name: null,
      password_hash: null,
      google_sub: null,
      locale: "en",
    });
    expect(made.phone_verified_at).not.toBeNull();
    expect(await auditOf(id)).toEqual([
      {
        actor_id: agent.id,
        actor_role: "agent",
        action: "account.createLight",
        entity: "account",
        details: {},
      },
    ]);

    const order = await placeFor(agent, id, phone, "Appelant Test");
    expect(order.statusCode, order.body).toBe(201);
    const stored = (
      await q("select owner_account_id from core.orders where id = $1", [order.json().id])
    ).rows[0];
    expect(stored).toEqual({ owner_account_id: id });
    const detail = await call("GET", `/v1/orders/${order.json().id}`, { cookie: agent.cookie });
    expect(detail.json().staff).toMatchObject({ channel: "phone" });
    expect((await accountsOf(phone))[0].full_name).toBe("Appelant Test");

    // the person signs up later with the same phone and sees the order
    await nextCodeMinute(redis);
    const proof = await call("POST", "/v1/phone-checks", { body: { phone, purpose: "signUp" } });
    expect(proof.statusCode, proof.body).toBe(202);
    await drain();
    const checked = await call("POST", "/v1/phone-checks/verify", {
      body: { phone, purpose: "signUp", code: sms.codeFor(phone) },
    });
    const claim = await call("POST", "/v1/accounts", {
      body: {
        kind: "customer",
        name: "Appelant Test",
        phone,
        phone_check_id: checked.json().phone_check_id,
        password: PASSWORD,
        locale: "fr",
        terms_accepted: true,
      },
    });
    expect(claim.statusCode, claim.body).toBe(201);
    expect(claim.json().user_id).toBe(id);
    const cookie = String([claim.headers["set-cookie"]].flat().join(";")).match(
      /session=([^;]+)/,
    )![1]!;
    const mine = await call("GET", "/v1/orders", { cookie });
    expect((mine.json().items as { id: string }[]).map((o) => o.id)).toEqual([order.json().id]);
  });

  it("R102: a wrong code counts down and makes nothing; the 5th locks (429)", async () => {
    const agent = await staff("agent");
    const phone = nextPhone();
    const code = await codeSent(agent, phone);
    const before = await accountCount();
    for (const left of [4, 3, 2, 1, 0]) {
      const res = await verify(agent, phone, wrongOf(code));
      expect([left, res.statusCode]).toEqual([left, 422]);
      expect(res.json().error.fields).toEqual([
        { name: "code", reason: "wrong", details: { attempts_left: left } },
      ]);
    }
    const locked = await verify(agent, phone, code);
    expect(locked.statusCode).toBe(429);
    expect(Number(locked.headers["retry-after"])).toBeGreaterThan(0);
    expect((await send(agent, phone)).statusCode).toBe(429);
    expect(await accountCount()).toBe(before);
  });

  it("R102: a resend that comes too soon is 429 and queues no SMS; a code works once", async () => {
    const agent = await staff("agent");
    const phone = nextPhone();
    const code = await codeSent(agent, phone);
    const rows = await smsRows();
    expect((await send(agent, phone)).statusCode).toBe(429);
    expect(await smsRows()).toBe(rows);
    expect((await verify(agent, phone, code)).statusCode).toBe(200);
    const again = await verify(agent, phone, code);
    expect(again.statusCode).toBe(422);
    expect(again.json().error.fields[0]).toMatchObject({ name: "code", reason: "noCode" });
  });

  it.each(["individual", "merchant"] as const)(
    "BO-04 BO-10 R102: an account staff made (%s) becomes verified and can be ordered for",
    async (kind) => {
      const agent = await staff("agent");
      const phone = nextPhone();
      const made = await call("POST", "/v1/customer-records", {
        cookie: agent.cookie,
        body: {
          kind,
          name: kind === "merchant" ? "Boutique Test Appel" : "Client Test Appel",
          ...(kind === "merchant" ? { contact_name: "Contact Test" } : {}),
          phone,
        },
      });
      expect(made.statusCode, made.body).toBe(201);
      expect((await accountsOf(phone))[0].phone_verified_at).toBeNull();
      const [before] = await accountsOf(phone);
      const res = await verify(agent, phone, await codeSent(agent, phone, "ar"), "ar");
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({
        id: before.id,
        kind: kind === "merchant" ? "merchant" : "customer",
        name: kind === "merchant" ? "Contact Test" : "Client Test Appel",
        phone_verified: true,
      });
      const after = await accountsOf(phone);
      expect(after).toHaveLength(1);
      // only the proof is new: the name and the language stay
      expect({ ...after[0], phone_verified_at: null }).toEqual(before);
      expect(after[0].phone_verified_at).not.toBeNull();
      expect(
        (await auditOf(before.id))
          .map((r) => r.action)
          .filter((a) => a.startsWith("customer.phone")),
      ).toEqual(["customer.phoneCode", "customer.phoneVerified"]);
      const order = await placeFor(agent, before.id, phone, "Autre Expéditeur");
      expect(order.statusCode, order.body).toBe(201);
    },
  );

  it("R101 R102: a merchant with a password and a phone never proved is verified too", async () => {
    const agent = await staff("agent");
    const phone = nextPhone();
    await q(
      `insert into core.accounts (kind, role, full_name, phone_e164, password_hash) values ('merchant', 'merchant', 'Contact Test', $1, 'x')`,
      [phone],
    );
    const res = await verify(agent, phone, await codeSent(agent, phone));
    expect(res.statusCode, res.body).toBe(200);
    expect((await accountsOf(phone))[0].phone_verified_at).not.toBeNull();
  });

  it("BO-04 R102: two verifies at once give one account", async () => {
    const agent = await staff("agent");
    const other = await staff("operations");
    const phone = nextPhone();
    const code = await codeSent(agent, phone);
    const answers = await Promise.all([verify(agent, phone, code), verify(other, phone, code)]);
    expect(answers.map((a) => a.statusCode).sort()).toEqual([200, 422]);
    expect(await accountsOf(phone)).toHaveLength(1);
  });

  it("BO-04 R101 R102: the definer called twice at once for one phone makes one account and one audit row", async () => {
    const agent = await staff("agent");
    const phone = nextPhone();
    const run = () =>
      appDb.withActor({ accountId: agent.id, userId: agent.id, role: "agent" }, (tx) =>
        tx.execute(sql`select core.phone_order_caller(${phone}, 'fr', now()) as c`),
      );
    const [a, b] = await Promise.all([run(), run()]);
    const idOf = (r: typeof a) => (r.rows[0] as { c: { id: string } }).c.id;
    expect(idOf(a)).toBe(idOf(b));
    expect(await accountsOf(phone)).toHaveLength(1);
    expect((await auditOf(idOf(a))).map((r) => r.action)).toEqual(["account.createLight"]);
  });
});

describe("R101 R105 DR04: who and what is refused", () => {
  it("DR04: every other role is 403 and no session 401, on both routes, with nothing written", async () => {
    const agent = await staff("agent");
    const phone = nextPhone();
    const code = await codeSent(agent, phone);
    const [accounts, rows] = [await accountCount(), await smsRows()];
    for (const role of [
      "logistics",
      "customer_service",
      "accountant",
      "management",
      "cashier",
      "hr",
      "driver",
      "individual",
      "merchant",
    ]) {
      const who = await staff(role);
      const made = await accountCount();
      for (const res of [await send(who, nextPhone()), await verify(who, phone, code)])
        expect([role, res.statusCode, res.json().error.code]).toEqual([role, 403, "ACCESS_DENIED"]);
      expect(await accountCount()).toBe(made);
    }
    expect((await send({}, nextPhone())).statusCode).toBe(401);
    expect((await verify({}, phone, code)).statusCode).toBe(401);
    expect(await smsRows()).toBe(rows);
    expect(await accountsOf(phone)).toHaveLength(0);
    expect(await accountCount()).toBeGreaterThanOrEqual(accounts);
    // the refused calls spent nothing: the code still works
    expect((await verify(agent, phone, code)).statusCode).toBe(200);
  });

  it("DR04: the definers read the stored role: any other account gets 42501", async () => {
    const cashier = await staff("cashier");
    const actor = { accountId: cashier.id, userId: cashier.id, role: "agent" as const };
    for (const query of [
      sql`select core.phone_order_phone_state('+21620999222')`,
      sql`select core.phone_order_caller('+21620999222', 'fr', now())`,
    ])
      await expect(appDb.withActor(actor, (tx) => tx.execute(query))).rejects.toMatchObject({
        cause: { code: "42501" },
      });
    expect(await accountsOf("+21620999222")).toHaveLength(0);
  });

  it("R101: staff and driver phones are phoneTaken and a verified phone phoneVerified, with nothing sent", async () => {
    const agent = await staff("agent");
    const ops = await staff("operations");
    const driver = await staff("driver");
    const verified = await staff("individual");
    await q("update core.accounts set phone_verified_at = now() where id = $1", [verified.id]);
    const [rows, accounts] = [await smsRows(), await accountCount()];
    for (const [phone, reason] of [
      [ops.phone, "phoneTaken"],
      [driver.phone, "phoneTaken"],
      [verified.phone, "phoneVerified"],
    ] as const) {
      const res = await send(agent, phone);
      expect(res.statusCode, res.body).toBe(422);
      expect(res.json().error.fields).toEqual([{ name: "phone", reason }]);
    }
    expect(await smsRows()).toBe(rows);
    expect(await accountCount()).toBe(accounts);
  });

  it("R101: a phone that became a staff one after the send is phoneTaken at the verify, and nothing changes", async () => {
    const agent = await staff("agent");
    const phone = nextPhone();
    const code = await codeSent(agent, phone);
    await q(
      `insert into core.accounts (kind, role, full_name, phone_e164) values ('staff', 'operations', 'Agent Test', $1)`,
      [phone],
    );
    const res = await verify(agent, phone, code);
    expect(res.statusCode, res.body).toBe(422);
    expect(res.json().error.fields).toEqual([{ name: "phone", reason: "phoneTaken" }]);
    expect((await accountsOf(phone))[0].phone_verified_at).toBeNull();
  });

  it.each(["order", "appSignIn", "signUp", "reset"] as const)(
    "R102: a code of purpose %s is refused here",
    async (purpose) => {
      const agent = await staff("agent");
      const phone = nextPhone();
      // a reset code goes only to a phone that has an account
      if (purpose === "reset")
        await q(
          `insert into core.accounts (kind, role, full_name, phone_e164) values ('customer', 'individual', 'Client Test', $1)`,
          [phone],
        );
      expect(
        (await call("POST", "/v1/phone-checks", { body: { phone, purpose } })).statusCode,
      ).toBe(202);
      await drain();
      const res = await verify(agent, phone, sms.codeFor(phone));
      expect(res.statusCode, res.body).toBe(422);
      expect(res.json().error.fields[0]).toMatchObject({ name: "code", reason: "noCode" });
    },
  );

  it("R102: the agent's code opens no session, resets no password, and the public routes refuse its purpose", async () => {
    await forgetSends();
    const agent = await staff("agent");
    const phone = nextPhone();
    const code = await codeSent(agent, phone);
    for (const purpose of ["order", "signUp", "reset", "appSignIn", "googlePhone"]) {
      const res = await call("POST", "/v1/phone-checks/verify", {
        body: { phone, purpose, code },
      });
      expect([purpose, res.statusCode, res.json().error.fields[0].reason]).toEqual([
        purpose,
        422,
        "noCode",
      ]);
      expect(res.json().phone_check_id).toBeUndefined();
    }
    for (const url of ["/v1/phone-checks", "/v1/phone-checks/verify"]) {
      const res = await call("POST", url, {
        body: {
          phone,
          purpose: "customerPhone",
          ...(url.endsWith("verify") ? { code } : {}),
        },
      });
      expect([url, res.statusCode]).toEqual([url, 400]);
    }
    const res = await verify(agent, phone, code);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(Object.keys(res.json()).sort()).toEqual(["id", "kind", "name", "phone_verified"]);
  });

  it("BO-04 R903: the SMS is the agent's text, in Arabic too", async () => {
    const agent = await staff("agent");
    const phone = nextPhone();
    const code = await codeSent(agent, phone, "ar");
    expect(sms.to(phone)).toEqual([codeText("ar", code, MINUTES, "customerPhone")]);
    expect(sms.to(phone)[0]).not.toBe(codeText("ar", code, MINUTES));
    // the queue keeps no code and no phone once sent
    expect(
      await count(
        "select count(*) as n from core.outbox where topic = 'sms.code' and processed_at is not null and payload <> '{}'::jsonb",
      ),
    ).toBe(0);
  });

  it("R805: every send is journaled, sent or refused, with the last four digits only", async () => {
    const agent = await staff("agent");
    const driver = await staff("driver");
    const unknown = nextPhone();
    expect((await send(agent, unknown)).statusCode).toBe(202);
    expect((await send(agent, driver.phone)).statusCode).toBe(422);
    const rows = (
      await q(
        `select actor_role, entity, entity_id, details from gestion.audit_events
           where actor_id = $1 and action = 'customer.phoneCode' order by at, id`,
        [agent.id],
      )
    ).rows;
    expect(rows).toEqual([
      {
        actor_role: "agent",
        entity: "customer",
        entity_id: null,
        details: { state: "none", phone_tail: unknown.slice(-4) },
      },
      {
        actor_role: "agent",
        entity: "customer",
        entity_id: driver.id,
        details: { state: "notCustomer", phone_tail: driver.phone.slice(-4) },
      },
    ]);
  });

  it("R209: the first order taken by phone waits for an agent, the next one confirms itself", async () => {
    const agent = await staff("agent");
    const phone = nextPhone();
    const code = await codeSent(agent, phone);
    const id = (await verify(agent, phone, code)).json().id as string;
    const first = await placeFor(agent, id, phone, "Appelant Test");
    expect(first.statusCode, first.body).toBe(201);
    expect(first.json().status).toBe("received");
    const second = await placeFor(agent, id, phone, "Appelant Test");
    expect(second.statusCode, second.body).toBe(201);
    expect(second.json().status).toBe("confirmed");
  });

  it("R209: a colleague's earlier order does not confirm the first order of a merchant member just verified", async () => {
    const agent = await staff("agent");
    const [phoneA, phoneB] = [nextPhone(), nextPhone()];
    const company = (
      await q("insert into core.companies (legal_name) values ('Boutique Test') returning id")
    ).rows[0].id as string;
    for (const phone of [phoneA, phoneB])
      await q(
        `with a as (insert into core.accounts (kind, role, full_name, phone_e164) values ('merchant', 'merchant', 'Contact Test', $1) returning id)
         insert into core.company_members (company_id, account_id, role) select $2, id, 'admin' from a`,
        [phone, company],
      );
    const order = async (id: string, phone: string) => {
      const res = await placeFor(agent, id, phone, "Contact Test");
      expect(res.statusCode, res.body).toBe(201);
      return res.json().status as string;
    };
    const a = (await verify(agent, phoneA, await codeSent(agent, phoneA))).json().id as string;
    expect(await order(a, phoneA)).toBe("received");
    const b = (await verify(agent, phoneB, await codeSent(agent, phoneB))).json().id as string;
    expect(await order(b, phoneB)).toBe("received");
    expect(await order(b, phoneB)).toBe("confirmed");
  });

  it("R209: a colleague's orders placed after the member's check do not confirm the member's first order", async () => {
    const agent = await staff("agent");
    const a = await staff("merchant");
    const phoneB = nextPhone();
    await q(
      `with a as (insert into core.accounts (kind, role, full_name, phone_e164) values ('merchant', 'merchant', 'Contact Test', $1) returning id)
       insert into core.company_members (company_id, account_id, role)
         select m.company_id, a.id, 'admin' from a, core.company_members m where m.account_id = $2`,
      [phoneB, a.id],
    );
    const placed = async (who: Staff, id: string | undefined, phone: string) => {
      const res = await placeFor(who, id, phone, "Contact Test");
      expect(res.statusCode, res.body).toBe(201);
      return res.json() as { id: string; status: string };
    };
    await verify(agent, a.phone, await codeSent(agent, a.phone));
    const b = (await verify(agent, phoneB, await codeSent(agent, phoneB))).json().id as string;
    // The colleague's order by phone, then one of their own on the website with the member's phone as the shop's contact.
    expect((await placed(agent, a.id, a.phone)).status).toBe("received");
    const web = await placed(a, undefined, a.phone);
    await q("update core.orders set sender_phone = $1 where id = $2", [phoneB, web.id]);
    expect((await placed(agent, b, phoneB)).status).toBe("received");
    expect((await placed(agent, b, phoneB)).status).toBe("confirmed");
  });

  it("R209: an order the customer placed on the website after the check counts as their own", async () => {
    const agent = await staff("agent");
    const customer = await staff("individual");
    await verify(agent, customer.phone, await codeSent(agent, customer.phone));
    const web = await placeFor(customer, undefined, customer.phone, "Appelant Test");
    expect(web.statusCode, web.body).toBe(201);
    const byPhone = await placeFor(agent, customer.id, customer.phone, "Appelant Test");
    expect(byPhone.statusCode, byPhone.body).toBe(201);
    expect(byPhone.json().status).toBe("confirmed");
  });

  it("R209 R102: an order the customer placed before the agent's check, with another phone's code, does not count", async () => {
    const agent = await staff("agent");
    const customer = await staff("individual");
    const other = nextPhone();
    const purpose = "order";
    const sent = await call("POST", "/v1/phone-checks", { body: { phone: other, purpose } });
    expect(sent.statusCode, sent.body).toBe(202);
    await drain();
    const proof = await call("POST", "/v1/phone-checks/verify", {
      body: { phone: other, purpose, code: sms.codeFor(other) },
    });
    expect(proof.statusCode, proof.body).toBe(200);
    const proofId = proof.json().phone_check_id as string;
    const web = await placeFor(customer, undefined, other, "Appelant Test", proofId);
    expect(web.statusCode, web.body).toBe(201);
    await verify(agent, customer.phone, await codeSent(agent, customer.phone));
    const byPhone = await placeFor(agent, customer.id, customer.phone, "Appelant Test");
    expect(byPhone.statusCode, byPhone.body).toBe(201);
    expect(byPhone.json().status).toBe("received");
  });

  it("R805: the audit rows of this flow hold no phone and no name", async () => {
    const rows = (
      await q(
        `select to_jsonb(e)::text as t from gestion.audit_events e where action in ('account.createLight', 'customer.phoneVerified', 'customer.phoneCode')`,
      )
    ).rows.map((r) => r.t as string);
    expect(rows.length).toBeGreaterThan(0);
    for (const t of rows) expect(t).not.toMatch(/\+216|Test/);
  });

  it("R105: the old phone of a closed account is free again and gives a new account", async () => {
    const agent = await staff("agent");
    const phone = nextPhone();
    const first = await verify(agent, phone, await codeSent(agent, phone));
    expect(first.statusCode, first.body).toBe(200);
    await q(
      `update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null, email = null,
              google_sub = null, password_hash = null, phone_verified_at = null where id = $1`,
      [first.json().id],
    );
    await forgetSends();
    const second = await verify(agent, phone, await codeSent(agent, phone));
    expect(second.statusCode, second.body).toBe(200);
    expect(second.json().id).not.toBe(first.json().id);
    expect(await accountsOf(phone)).toHaveLength(1);
  });
});
