/* eslint-disable @typescript-eslint/no-explicit-any -- the answers are read as plain JSON */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MemoryFileStore } from "../files/file-store.ts";
import { closingPassword } from "./harness.ts";
import { account, asApp, codeOf } from "./cash-seed.ts";
import { type Env, ORIGIN, startDelivery } from "./driver-delivery-setup.ts";
import { readyDriver } from "./driver-ready.ts";

// ESP-07 (0145): the rating of a delivery, by the customer, by the recipient's link, and as the staff read it. Fake names, fake phones.

const DAY = 86_400_000;
const GOOD = "4821";
let env: Env;
beforeAll(async () => {
  env = await startDelivery({ files: new MemoryFileStore(), vapidPublicKey: "test-key" });
}, 240_000);
afterAll(async () => {
  await env?.stop();
});

type S = { cookie: string };
type D = { id: string; bearer: string };

let ips = 0;
const call = async (
  method: "GET" | "PUT" | "PATCH" | "DELETE" | "POST",
  url: string,
  s: S | null,
  body?: unknown,
) => {
  ips += 1; // one address per call: the public limits are not what is tested here
  const r = await env.app.inject({
    method,
    url,
    remoteAddress: `10.143.${Math.floor(ips / 250)}.${ips % 250}`,
    payload: body as object | undefined,
    headers: {
      origin: ORIGIN,
      ...(method === "POST" ? { "idempotency-key": randomUUID() } : {}),
      ...(s ? { cookie: `session=${s.cookie}` } : {}),
    },
  });
  return { status: r.statusCode, body: (r.body ? r.json() : null) as any };
};
const read = (s: S | null, order: string) => call("GET", `/v1/orders/${order}/rating`, s);
const rate = (s: S | null, order: string, body: object) =>
  call("PUT", `/v1/orders/${order}/rating`, s, body);
const link = (tok: string) => call("GET", `/v1/recipient-links/${tok}`, null);
const patch = (tok: string, body: object) =>
  call("PATCH", `/v1/recipient-links/${tok}`, null, body);
const refused = (r: { status: number; body: any }) => [r.status, r.body?.error?.fields];
const conflict = (name: string, reason: string) => [409, [{ name, reason }]];
const rowsOf = async (order: string) =>
  (await env.q("select * from core.delivery_ratings where order_id = $1", [order])).rows;
const endedAt = (order: string, ms: number) =>
  env.q("update core.orders set ended_at = $2 where id = $1", [order, env.iso(ms)]);

/** An arrived delivery mission and the session of the sender. */
async function arrived(n = 1, o: { merchant?: boolean } = {}) {
  const d: D = await env.driver();
  const m = await env.arrivedWithCodes(d, n, o);
  for (const p of m.parcels) await env.setCode(p, GOOD);
  const row = await env.one("select created_by, owner_company_id from core.orders where id = $1", [
    m.order,
  ]);
  const owner = await env.session(row.created_by as string);
  return { d, ...m, owner, company: row.owner_company_id as string | null };
}
const handOver = async (d: D, parcel: string) => {
  const res = await env.proof(d, parcel, env.proofBody(GOOD));
  expect(res.json().proof_status).toBe("verified");
};
async function delivered(o: { merchant?: boolean } = {}) {
  const x = await arrived(1, o);
  await handOver(x.d, x.parcels[0]!);
  return x;
}
/** A live recipient link of the order. */
async function linkOf(order: string, expiresInMs = 40 * DAY) {
  const tok = randomBytes(16).toString("base64url");
  await env.q(
    "insert into core.recipient_links (order_id, token_hash, locale, expires_at) values ($1, $2, 'fr', $3)",
    [order, createHash("sha256").update(tok).digest("hex"), env.iso(expiresInMs)],
  );
  return tok;
}
const localeOfLink = async (order: string) =>
  (await env.one("select locale from core.recipient_links where order_id = $1", [order])).locale;

/** A customer account, with its company when it is a merchant. */
async function customer(role: "individual" | "merchant", company?: string | null) {
  const id = await account(env.testDb, role);
  if (role === "merchant") {
    const c =
      company ??
      ((await env.one("insert into core.companies (legal_name) values ('Autre Test') returning id"))
        .id as string);
    await env.q(
      "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
      [c, id],
    );
  }
  return env.session(id);
}

describe("ESP-07 the customer rates the delivery", () => {
  it("ESP-07 once, with words and a trimmed comment; the same again is 200 and one row; a different one is alreadyRated", async () => {
    const o = await delivered();
    const ended = (await env.one("select ended_at from core.orders where id = $1", [o.order]))
      .ended_at as Date;
    expect((await read(o.owner, o.order)).body).toEqual({
      state: "open",
      open_until: new Date(ended.getTime() + 30 * DAY).toISOString(),
      rated_by: null,
      // AC15: the first word of "Karim Ben Salah", never the rest.
      driver_first_name: "Karim",
      rating: null,
    });
    const body = { stars: 4, tags: ["fast", "courteous"], comment: "  Très bien  " };
    const first = await rate(o.owner, o.order, body);
    expect(first.status).toBe(200);
    expect(first.body).toEqual({
      state: "rated",
      open_until: null,
      rated_by: "customer",
      driver_first_name: null,
      rating: {
        stars: 4,
        tags: ["courteous", "fast"],
        comment: "Très bien",
        rated_at: env.iso(),
      },
    });
    env.clock.now += 60_000;
    const again = await rate(o.owner, o.order, { ...body, comment: "Très bien" });
    expect([again.status, again.body]).toEqual([200, first.body]);
    for (const other of [{ ...body, stars: 5 }, { stars: 4 }, { ...body, comment: "x" }])
      expect(refused(await rate(o.owner, o.order, other))).toEqual(
        conflict("stars", "alreadyRated"),
      );
    expect((await read(o.owner, o.order)).body).toEqual(first.body);
    expect(await rowsOf(o.order)).toMatchObject([{ driver_id: o.d.id, rated_by: "customer" }]);
  });

  it("ESP-07 left out, the tags are [] and the comment is empty; a NUL in the comment is 400", async () => {
    const o = await delivered();
    expect(refused(await rate(o.owner, o.order, { stars: 1, comment: "a\u0000b" }))).toEqual([
      400,
      [{ name: "comment", reason: "invalid" }],
    ]);
    const res = await rate(o.owner, o.order, { stars: 1 });
    expect(res.body.rating).toMatchObject({ stars: 1, tags: [], comment: "" });
  });

  it("ESP-07 notDelivered before delivery, and for a canceled or returned order", async () => {
    const o = await arrived(1);
    const check = async () => {
      expect((await read(o.owner, o.order)).body).toEqual({
        state: "notDelivered",
        open_until: null,
        rated_by: null,
        driver_first_name: null,
        rating: null,
      });
      expect(refused(await rate(o.owner, o.order, { stars: 5 }))).toEqual(
        conflict("stars", "notDelivered"),
      );
    };
    await check();
    for (const status of ["canceled", "returned"]) {
      await env.q("update core.orders set status = $2 where id = $1", [o.order, status]);
      await endedAt(o.order, 0);
      await check();
    }
    expect(await rowsOf(o.order)).toEqual([]);
  });

  it("ESP-07 AC15 no name once the driver's account is closed, and the delivery can still be rated", async () => {
    const o = await delivered();
    await env.q(
      `update core.accounts set status = 'closed', closed_at = $2, full_name = null, phone_e164 = null, email = null, google_sub = null,
              password_hash = null, phone_verified_at = null where id = $1`,
      [o.d.id, env.iso()],
    );
    expect((await read(o.owner, o.order)).body).toMatchObject({
      state: "open",
      driver_first_name: null,
    });
    expect((await rate(o.owner, o.order, { stars: 5 })).status).toBe(200);
  });

  it("ESP-07 open a moment before 30 days, closed at 30 days; a stored rating is still replayed after", async () => {
    const o = await delivered();
    await endedAt(o.order, -30 * DAY + 1);
    expect((await read(o.owner, o.order)).body).toMatchObject({
      state: "open",
      open_until: env.iso(1),
    });
    await endedAt(o.order, -30 * DAY);
    expect((await read(o.owner, o.order)).body).toMatchObject({
      state: "closed",
      open_until: null,
      driver_first_name: null,
    });
    expect(refused(await rate(o.owner, o.order, { stars: 5 }))).toEqual(
      conflict("stars", "ratingClosed"),
    );
    expect(await rowsOf(o.order)).toEqual([]);
    await endedAt(o.order, -30 * DAY + 1);
    expect((await rate(o.owner, o.order, { stars: 5 })).status).toBe(200);
    await endedAt(o.order, -60 * DAY);
    expect((await rate(o.owner, o.order, { stars: 5 })).status).toBe(200);
  });

  it("ESP-07 another account 404, staff and driver 403, no session 401; a company colleague reads and rates for the company", async () => {
    const own = await delivered();
    const firm = await delivered({ merchant: true });
    const firmOwner = await customer("merchant", firm.company);
    const strangers = [await customer("individual"), await customer("merchant")];
    for (const s of strangers)
      for (const order of [own.order, firm.order, randomUUID()]) {
        expect((await read(s, order)).status).toBe(404);
        expect((await rate(s, order, { stars: 5 })).status).toBe(404);
      }
    const driver = await env.driver();
    const others = [
      await env.staff("agent"),
      await env.staff("admin"),
      await env.session(driver.id, true, { deviceId: driver.device, bearer: false }),
    ];
    for (const s of others) {
      expect((await read(s, own.order)).status).toBe(403);
      expect((await rate(s, own.order, { stars: 5 })).status).toBe(403);
    }
    expect((await read(null, own.order)).status).toBe(401);
    expect((await rate(null, own.order, { stars: 5 })).status).toBe(401);
    const colleague = await customer("merchant", firm.company);
    expect((await rate(firmOwner, firm.order, { stars: 3 })).status).toBe(200);
    expect((await read(colleague, firm.order)).body.rating).toMatchObject({ stars: 3 });
    expect((await rate(colleague, firm.order, { stars: 3 })).status).toBe(200);
    expect(refused(await rate(colleague, firm.order, { stars: 2 }))).toEqual(
      conflict("stars", "alreadyRated"),
    );
    expect(await rowsOf(own.order)).toEqual([]);
  });

  it("ESP-07 a partially delivered order can be rated", async () => {
    const o = await arrived(2);
    await handOver(o.d, o.parcels[0]!);
    await env.q("update core.parcels set status = 'lost' where id = $1", [o.parcels[1]]);
    await env.q("update core.orders set status = 'partially_delivered' where id = $1", [o.order]);
    await endedAt(o.order, 0);
    expect((await rate(o.owner, o.order, { stars: 2, tags: ["late"] })).status).toBe(200);
    expect(await rowsOf(o.order)).toMatchObject([{ driver_id: o.d.id }]);
  });

  it("ESP-07 after a second delivery, the rating counts for the driver of the last hand-over", async () => {
    const o = await arrived(2);
    await handOver(o.d, o.parcels[0]!);
    const p = o.parcels[1]!;
    const failed = await env.event(o.d, o.mission, {
      type: "deliveryFailed",
      parcels: [
        {
          parcel_id: p,
          reason_code: "recipientAbsent",
          photo_id: await env.photo(o.d.id, o.mission),
          offline_failed_attempts: 0,
        },
      ],
    });
    expect(failed.statusCode).toBe(200);
    const retried = await call("POST", `/v1/parcels/${p}/retry`, await env.staff("operations"), {
      from: "delivery_failed",
    });
    expect(retried.status, JSON.stringify(retried.body)).toBe(200);
    const next = await env.driver();
    await env.q("update core.accounts set full_name = 'Walid Test' where id = $1", [next.id]);
    await readyDriver(env.q, next.id, { seen: env.iso() });
    const assigned = await call("POST", "/v1/dispatch/assignments", await env.staff("logistics"), {
      order_id: o.order,
      driver_id: next.id,
    });
    expect(assigned.status, JSON.stringify(assigned.body)).toBe(201);
    const m2 = assigned.body.mission_id as string;
    expect((await env.accept(next, m2)).statusCode).toBe(200);
    env.clock.now += 10 * 60_000;
    expect((await env.event(next, m2, { type: "arrived" })).statusCode).toBe(200);
    await env.setCode(p, GOOD);
    await handOver(next, p);
    expect((await read(o.owner, o.order)).body.driver_first_name).toBe("Walid");
    expect((await rate(o.owner, o.order, { stars: 5 })).status).toBe(200);
    expect(await rowsOf(o.order)).toMatchObject([{ driver_id: next.id }]);
  });
});

describe("ESP-07 the recipient rates through their link", () => {
  it("ESP-07 rating is null before delivery and a rating is notDelivered", async () => {
    const o = await arrived(1);
    const tok = await linkOf(o.order);
    expect((await link(tok)).body.rating).toBeNull();
    expect(refused(await patch(tok, { rating: 5 }))).toEqual(conflict("rating", "notDelivered"));
  });

  it("ESP-07 once; the same stars again 200; different stars 409; then the customer is alreadyRated and sees no stars", async () => {
    const o = await delivered();
    const tok = await linkOf(o.order);
    expect((await link(tok)).body.rating).toEqual({ state: "open", stars: null });
    const first = await patch(tok, { rating: 4 });
    expect([first.status, first.body.rating]).toEqual([200, { state: "rated", stars: 4 }]);
    const again = await patch(tok, { rating: 4 });
    expect([again.status, again.body.rating]).toEqual([200, { state: "rated", stars: 4 }]);
    expect(refused(await patch(tok, { rating: 1 }))).toEqual(conflict("rating", "alreadyRated"));
    expect(refused(await rate(o.owner, o.order, { stars: 4 }))).toEqual(
      conflict("stars", "alreadyRated"),
    );
    expect((await read(o.owner, o.order)).body).toEqual({
      state: "rated",
      open_until: null,
      rated_by: "recipient",
      driver_first_name: null,
      rating: null,
    });
    expect(await rowsOf(o.order)).toMatchObject([
      { driver_id: o.d.id, rated_by: "recipient", author_id: null, stars: 4 },
    ]);
  });

  it("ESP-07 the customer first: the recipient gets 409, sees no stars, and nothing else of that PATCH is written", async () => {
    const o = await delivered();
    const tok = await linkOf(o.order);
    expect((await rate(o.owner, o.order, { stars: 2 })).status).toBe(200);
    expect((await link(tok)).body.rating).toEqual({ state: "rated", stars: null });
    expect(refused(await patch(tok, { locale: "ar", rating: 2 }))).toEqual(
      conflict("rating", "alreadyRated"),
    );
    expect(await localeOfLink(o.order)).toBe("fr");
    expect(refused(await patch(tok, { landmark: "Porte bleue", rating: 2 }))).toEqual(
      conflict("landmark", "orderEnded"),
    );
  });

  it("ESP-07 a rating with another change is stored with it", async () => {
    const o = await delivered();
    const tok = await linkOf(o.order);
    expect((await patch(tok, { locale: "ar", rating: 3 })).status).toBe(200);
    expect(await localeOfLink(o.order)).toBe("ar");
  });

  it("ESP-07 a dead link is 404: expired, unknown, or 24 h after the end", async () => {
    const o = await delivered();
    const expired = await linkOf(o.order, -1);
    const tok = await linkOf(o.order);
    await endedAt(o.order, -DAY);
    for (const t of [expired, tok, randomBytes(16).toString("base64url")])
      expect((await patch(t, { rating: 5 })).status).toBe(404);
    expect(await rowsOf(o.order)).toEqual([]);
  });

  it("ESP-07 the customer and the recipient at the same time: one row, one 200, one alreadyRated", async () => {
    for (let i = 0; i < 3; i++) {
      const o = await delivered();
      const tok = await linkOf(o.order);
      const [a, b] = await Promise.all([
        rate(o.owner, o.order, { stars: 5 }),
        patch(tok, { rating: 1 }),
      ]);
      expect([a.status, b.status].sort()).toEqual([200, 409]);
      expect((a.status === 409 ? a : b).body.error.fields[0].reason).toBe("alreadyRated");
      expect(await rowsOf(o.order)).toHaveLength(1);
    }
  });
});

describe("ESP-07 the staff read the ratings of a driver (DR19)", () => {
  const ratingsOf = (s: S | null, driver: string) =>
    call("GET", `/v1/drivers/${driver}/ratings`, s);
  const performance = async (s: S, driver: string) =>
    (await call("GET", `/v1/drivers/${driver}/performance`, s)).body;
  /** A stored rating of a new order, `stars` given at `ms` (an instant). */
  async function stored(driver: string, stars: number, ms: number) {
    const o = await env.delivery((await env.driver()).id, { n: 1 });
    await env.q(
      `insert into core.delivery_ratings (order_id, driver_id, rated_by, stars, rated_at) values ($1, $2, 'recipient', $3, $4)`,
      [o.order, driver, stars, new Date(ms).toISOString()],
    );
    return o.order;
  }
  /** 00:00 in Tunis (UTC+1 all year) of the first of the 30 days. */
  const windowStart = () => {
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Tunis" }).format(
      env.clock.now - 29 * DAY,
    );
    return Date.parse(`${day}T00:00:00+01:00`);
  };

  it("ESP-07 the last 30 Tunis days, newest first, the average's two numbers, and never a name", async () => {
    const o = await delivered();
    expect(
      (await rate(o.owner, o.order, { stars: 4, tags: ["careful"], comment: "Bien" })).status,
    ).toBe(200);
    const first = await stored(o.d.id, 2, windowStart());
    await stored(o.d.id, 5, windowStart() - 1);
    const logistics = await env.staff("logistics");
    const res = await ratingsOf(logistics, o.d.id);
    expect(res.status).toBe(200);
    const tracking = (
      await env.one("select tracking_number from core.orders where id = $1", [o.order])
    ).tracking_number;
    expect(res.body.items.map((i: any) => i.order_id)).toEqual([o.order, first]);
    expect(res.body.items[0]).toEqual({
      id: expect.any(String),
      order_id: o.order,
      tracking_number: tracking,
      rated_by: "customer",
      stars: 4,
      tags: ["careful"],
      comment: "Bien",
      rated_at: env.iso(),
    });
    expect(JSON.stringify(res.body)).not.toMatch(/Client Test|Leila|Sami|Karim|\+216/);
    expect(await performance(logistics, o.d.id)).toMatchObject({ ratings: 2, stars_total: 6 });
  });

  it("ESP-07 none is an empty list and zeros; at most 20", async () => {
    const d = await env.driver();
    const staff = await env.staff("admin");
    expect((await ratingsOf(staff, d.id)).body).toEqual({ items: [] });
    expect(await performance(staff, d.id)).toMatchObject({ ratings: 0, stars_total: 0 });
    for (let i = 0; i < 21; i++) await stored(d.id, 3, env.clock.now - i * 60_000);
    const items = (await ratingsOf(staff, d.id)).body.items;
    expect(items).toHaveLength(20);
    expect(items[19].rated_at).toBe(env.iso(-19 * 60_000));
    expect(await performance(staff, d.id)).toMatchObject({ ratings: 21, stars_total: 63 });
  });

  it("ESP-07 DR19: four roles read, every other is 403, no session 401, unknown driver 404", async () => {
    const d = await env.driver();
    for (const role of ["management", "operations", "logistics", "admin"])
      expect((await ratingsOf(await env.staff(role), d.id)).status, role).toBe(200);
    for (const role of ["agent", "customer_service", "accountant", "cashier"])
      expect((await ratingsOf(await env.staff(role), d.id)).status, role).toBe(403);
    const self = await env.session(d.id, true, { deviceId: d.device, bearer: false });
    expect((await ratingsOf(self, d.id)).status).toBe(403);
    expect((await ratingsOf(await customer("individual"), d.id)).status).toBe(403);
    expect((await ratingsOf(null, d.id)).status).toBe(401);
    expect((await ratingsOf(await env.staff("admin"), randomUUID())).status).toBe(404);
  });
});

describe("ESP-07 the table and R105", () => {
  it("ESP-07 R105: closing the account empties the comment and keeps the stars", async () => {
    const o = await delivered();
    expect((await rate(o.owner, o.order, { stars: 4, comment: "Merci Karim" })).status).toBe(200);
    const { created_by: user } = await env.one("select created_by from core.orders where id = $1", [
      o.order,
    ]);
    await env.q("update core.accounts set phone_e164 = '+21620559999' where id = $1", [user]);
    const closed = await call(
      "DELETE",
      "/v1/me",
      o.owner,
      await closingPassword({ query: env.q }, user as string),
    );
    expect(closed.status, JSON.stringify(closed.body)).toBe(204);
    expect(await rowsOf(o.order)).toMatchObject([{ stars: 4, comment: "" }]);
  });

  it("ESP-07 R105: a rating sent while the account is closing leaves no comment behind", async () => {
    const o = await delivered();
    const { created_by: user } = await env.one("select created_by from core.orders where id = $1", [
      o.order,
    ]);
    const c = new pg.Client({ connectionString: env.testDb.url("fastgo_app") });
    await c.connect();
    try {
      await c.query("begin");
      await c.query(
        "select set_config('app.user_id', $1, true), set_config('app.role', 'individual', true)",
        [user],
      );
      expect((await c.query("select core.close_account() as r")).rows[0].r).toBe("closed");
      const late = rate(o.owner, o.order, { stars: 1, comment: "Karim a crié" });
      // The rating is really waiting for the close before it commits.
      await expect
        .poll(
          async () =>
            (
              await env.one(
                "select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and query like '%rate_order%'",
                [],
              )
            ).n,
          { timeout: 10_000 },
        )
        .toBeGreaterThan(0);
      await c.query("commit");
      expect((await late).status).toBe(404);
    } finally {
      await c.end();
    }
    expect(await rowsOf(o.order)).toHaveLength(0);
  });

  it("ESP-07 fastgo_app reads nothing of the table directly", async () => {
    const who = { user: randomUUID(), role: "admin" };
    expect(await codeOf(asApp(env.testDb, who, "select * from core.delivery_ratings", []))).toBe(
      "42501",
    );
  });
});
