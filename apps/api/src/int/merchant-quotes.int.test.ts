/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { merchantsOptions } from "../merchants/wiring.ts";
import { ordersOptions } from "../orders/wiring.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import { expectDbError, startRedis, startTestDb, type TestDb } from "./harness.ts";

// GES-10 (YB3, DR14, DR15, DR17, CC4): the merchant quotes over HTTP, against a real database and Redis: from the quote request of the website to
// a priced order, every refusal with nothing written, the expiry, two contract calls at once, the guard, the audit log and the PDF. Fake data.

const ORIGIN = "https://gofast.example";

/** Added to the merchant routes' clock: how a quote gets old. */
let clock = 0;
let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const square = (lon: number, lat: number) =>
  `ST_Multi(ST_GeomFromText('POLYGON((${lon} ${lat}, ${lon + 0.1} ${lat}, ${lon + 0.1} ${lat + 0.1}, ${lon} ${lat + 0.1}, ${lon} ${lat}))', 4326))::geography`;
const ZONES = { alpha: randomUUID(), bravo: randomUUID() };
const PIN = { from: { x: 10.05, y: 36.05 }, to: { x: 10.15, y: 36.05 } };

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 8);
  await q(
    `insert into core.zones (id, name, name_ar, name_en, governorate, area, active) values
       ($1, 'Alpha', 'ألفا', 'Alpha town', 'Tunis', ${square(10, 36)}, true),
       ($2, 'Bravo', 'برافو', 'Bravo town', 'Ariana', ${square(10.1, 36)}, true)`,
    [ZONES.alpha, ZONES.bravo],
  );
  await q("update core.pricing_settings set fragile_fee_millimes = 1500");
  const deps = { db: appDb, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(
    auth,
    pricingOptions(deps),
    ordersOptions(deps),
    merchantsOptions({ ...deps, now: () => new Date(Date.now() + clock) }),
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
  redis?.disconnect();
  await stopRedis?.();
  await testDb?.stop();
});

type Json = Record<string, any>;
let ipSeq = 0;
const call = async (
  method: "GET" | "POST" | "PATCH",
  url: string,
  opts: { body?: unknown; who?: Who; key?: string } = {},
): Promise<{ status: number; body: Json }> => {
  const res = await app.inject({
    method,
    url,
    remoteAddress: `10.87.0.${(ipSeq += 1) % 250}`,
    payload: opts.body as object | undefined,
    headers: {
      ...(opts.who ? { cookie: `session=${opts.who.cookie}`, origin: ORIGIN } : {}),
      ...(method === "POST" ? { "idempotency-key": opts.key ?? randomUUID() } : {}),
    },
  });
  return { status: res.statusCode, body: res.json() as Json };
};
const refusal = (r: { status: number; body: Json }) => [
  r.status,
  r.body.error?.code,
  (r.body.error?.fields ?? []).map((f: Json) => `${f.name}:${f.reason}`),
];

let phoneSeq = 0;
type Who = { id: string; cookie: string; phone: string; company?: string };
async function person(role: string): Promise<Who> {
  const customer = role === "individual" || role === "merchant";
  phoneSeq += 1;
  const phone = `+2162288${String(1000 + phoneSeq)}`;
  const id = (
    await q(
      `insert into core.accounts (kind, role, full_name, phone_e164, phone_verified_at) values ($1, $2, 'Test Devis', $3, ${customer ? "now()" : "null"}) returning id`,
      [role === "merchant" ? "merchant" : customer ? "customer" : "staff", role, phone],
    )
  ).rows[0].id as string;
  let company: string | undefined;
  if (role === "merchant") {
    company = (
      await q(
        "insert into core.companies (legal_name) values ('Boutique Test Grille') returning id",
      )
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
  return {
    id,
    phone,
    company,
    cookie: await new SessionStore(redis).create(id, !customer, validFrom),
  };
}

let ops: Who;
let admin: Who;
let mgmt: Who;
beforeAll(async () => {
  ops = await person("operations");
  admin = await person("admin");
  mgmt = await person("management");
});

const tunis = (days = 0) =>
  new Date(Date.now() + days * 86_400_000).toLocaleDateString("en-CA", {
    timeZone: "Africa/Tunis",
  });

const terms = {
  credit_limit_millimes: 5_000_000,
  payment_terms_days: 30,
  cod_cycle: "weekly",
  cod_offsets_overdue: true,
};
const noFees = {
  distance_millimes: null,
  weight_included_g: null,
  weight_per_kg_millimes: null,
  fragile_millimes: null,
};
const line = (over: Json = {}) => ({
  service: "standard",
  zone_id: null,
  base_millimes: 6500,
  packaging_millimes: 2000,
  ...over,
});
const body = (over: Json = {}) => ({
  shop: "Boutique Test Devis",
  phone: "+21620888001",
  email: "devis@example.test",
  valid_until: tunis(30),
  terms,
  prices: [line()],
  fees: noFees,
  ...over,
});
const make = async (over: Json = {}, who = ops) => {
  const res = await call("POST", "/v1/merchant-quotes", { who, body: body(over) });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
};
const approve = (id: string, who = mgmt, key?: string) =>
  call("POST", `/v1/merchant-quotes/${id}/approve`, { who, key });
const close = (id: string, outcome: string, who = ops, key?: string) =>
  call("POST", `/v1/merchant-quotes/${id}/close`, { who, key, body: { outcome } });
const contractIt = (id: string, company: string, over: Json = {}, who = ops, key?: string) =>
  call("POST", `/v1/merchant-quotes/${id}/contract`, {
    who,
    key,
    body: { company_id: company, effective_on: tunis(), ...over },
  });
const read = async (id: string) => {
  const res = await call("GET", `/v1/merchant-quotes/${id}`, { who: ops });
  expect(res.status).toBe(200);
  return res.body;
};
/** A quote in the wanted state, made through the routes. */
const inState = async (state: "draft" | "approved" | "accepted", over: Json = {}) => {
  const id = (await make(over)).id as string;
  if (state === "draft") return id;
  expect((await approve(id)).status).toBe(200);
  if (state === "approved") return id;
  expect((await close(id, "accepted")).status).toBe(200);
  return id;
};
const written = async () =>
  (
    await q(
      `select (select count(*) from core.merchant_quotes) as quotes,
              (select coalesce(string_agg(status, ',' order by number), '') from core.merchant_quotes) as states,
              (select count(*) from core.contracts) as contracts, (select count(*) from core.price_lists) as grids,
              (select count(*) from core.prices) as prices,
              (select count(*) from gestion.audit_events where entity in ('merchantQuote', 'priceList', 'contract')) as audits`,
    )
  ).rows[0];
/** The refusal is the expected one and left the database as it was. */
const refused = async (
  send: () => Promise<{ status: number; body: Json }>,
  status: number,
  code: string,
  fields: string[] = [],
) => {
  const before = await written();
  expect(refusal(await send())).toEqual([status, code, fields]);
  expect(await written()).toEqual(before);
};
const merchantPerson = () => person("merchant");
const closeCompany = (id: string) =>
  q("update core.companies set status = 'closed' where id = $1", [id]);
const request = async (type: "quote" | "question") =>
  (
    await q(
      `select o_ref from core.create_contact_request($1, 'Test Devis', '+21620888002', 'demande@example.test', null, 'Demande fictive',
         null, null, null, null, now())`,
      [type],
    )
  ).rows[0].o_ref as string;

describe("GES-10: from the request of the website to a priced order", () => {
  it("GES-10: request, quote, approval, answer, contract, the two approvals, and the company pays the quoted price", async () => {
    const merchant = await merchantPerson();
    const ref = await request("quote");
    const made = await make({ ticket_ref: ref, company_id: null });
    expect(made).toMatchObject({
      number: expect.stringMatching(/^DV-\d{4,}$/),
      status: "draft",
      expired: false,
      ticket_ref: ref,
      company_id: null,
      prices: [line()],
      fees: noFees,
      terms,
      created_by: ops.id,
      approved_by: null,
      closed_at: null,
      contract_id: null,
    });
    expect((await approve(made.id)).body).toMatchObject({
      status: "approved",
      approved_by: mgmt.id,
    });
    expect((await close(made.id, "accepted")).body).toMatchObject({
      status: "accepted",
      closed_by_name: "Test Devis",
    });
    const done = await contractIt(made.id, merchant.company!, {}, admin);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body).toMatchObject({
      status: "contracted",
      company_id: merchant.company,
      company_name: "Boutique Test Grille",
      closed_at: expect.any(String),
      contracted_at: expect.any(String),
    });
    const { contract_id: contract, price_list_id: grid } = done.body;
    const terms0 = (
      await q(
        "select status, company_id, credit_limit_millimes::int as credit, payment_terms_days, cod_offsets_overdue from core.contracts where id = $1",
        [contract],
      )
    ).rows[0];
    expect(terms0).toEqual({
      status: "draft",
      company_id: merchant.company,
      credit: 5_000_000,
      payment_terms_days: 30,
      cod_offsets_overdue: true,
    });
    // DR17, CC4: the grid is another person's to approve than the one who made the contract.
    expect((await call("POST", `/v1/contracts/${contract}/approve`, { who: ops })).status).toBe(
      200,
    );
    expect((await call("POST", `/v1/price-lists/${grid}/approve`, { who: mgmt })).status).toBe(200);
    const priced = await call("POST", "/v1/quotes", {
      who: merchant,
      body: {
        service: "standard",
        parcel_type: "small",
        parcels: [{ weight_g: 1000 }],
        departure: { text: "12 Rue Test Devis", pin: PIN.from },
        arrival: { text: "34 Avenue Test Devis", pin: PIN.to },
      },
    });
    expect(priced.status, JSON.stringify(priced.body)).toBe(201);
    expect(priced.body.total_millimes).toBe(6500);

    const audit = (
      await q(
        "select action, actor_id, details from gestion.audit_events where entity = 'merchantQuote' and entity_id = $1 order by at",
        [made.id],
      )
    ).rows;
    expect(audit.map((a) => [a.action, a.actor_id])).toEqual([
      ["merchantQuotePrepared", ops.id],
      ["merchantQuoteApproved", mgmt.id],
      ["merchantQuoteClosed", ops.id],
      ["merchantQuoteContracted", admin.id],
    ]);
    expect(JSON.stringify(audit)).not.toMatch(/Boutique Test|\+216|example\.test/);
  });
});

describe("GES-10: the refusals, with nothing written", () => {
  it("GES-10: a new quote", async () => {
    const closed = await merchantPerson();
    await closeCompany(closed.company!);
    const question = await request("question");
    const send = (over: Json) => () =>
      call("POST", "/v1/merchant-quotes", { who: ops, body: body(over) });
    await refused(send({ prices: [line(), line()] }), 400, "VALIDATION_FAILED", [
      "prices.1:duplicate",
    ]);
    await refused(send({ shop: "   " }), 400, "VALIDATION_FAILED", ["shop:minLength"]);
    await refused(send({ shop: "a\u0000b" }), 400, "VALIDATION_FAILED", ["shop:invalid"]);
    await refused(
      send({ email: "a\u0000@example.test" }),
      400,
      "VALIDATION_FAILED",
      expect.any(Array),
    );
    for (const day of [tunis(-1), "0000-01-01"])
      await refused(send({ valid_until: day }), 422, "RULE_REFUSED", ["valid_until:pastDate"]);
    await refused(
      send({ prices: [line(), line({ zone_id: randomUUID() })] }),
      422,
      "RULE_REFUSED",
      ["prices.1.zone_id:unknownZone"],
    );
    for (const ref of ["T-999999", question])
      await refused(send({ ticket_ref: ref }), 422, "RULE_REFUSED", ["ticket_ref:notQuoteRequest"]);
    for (const company of [randomUUID(), closed.company!])
      await refused(send({ company_id: company }), 422, "RULE_REFUSED", [
        "company_id:unknownCompany",
      ]);
  });

  it("GES-10: the text is stored trimmed, and the zone's line keeps its zone", async () => {
    const made = await make({
      shop: "  Boutique Fictive  ",
      email: null,
      valid_until: tunis(),
      prices: [line(), line({ zone_id: ZONES.bravo.toUpperCase(), packaging_millimes: null })],
    });
    expect(made.shop).toBe("Boutique Fictive");
    expect(made.prices[1]).toEqual(line({ zone_id: ZONES.bravo, packaging_millimes: null }));
  });

  it("GES-10 CC4: nobody approves their own quote, even once management", async () => {
    const author = await person("admin");
    const id = (await make({}, author)).id as string;
    await q("update core.accounts set role = 'management' where id = $1", [author.id]);
    const validFrom = (
      await q(
        "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
        [author.id],
      )
    ).rows[0].v as string;
    const now = {
      ...author,
      cookie: await new SessionStore(redis).create(author.id, true, validFrom),
    };
    await refused(() => approve(id, now), 403, "SAME_ACTOR", ["status:preparedBySelf"]);
  });

  it("GES-10: the steps a state does not allow", async () => {
    const draftId = await inState("draft");
    const approvedId = await inState("approved");
    const acceptedId = await inState("accepted");
    const merchant = await merchantPerson();
    await refused(() => approve(approvedId), 409, "STATE_CONFLICT", ["status:notDraft"]);
    for (const outcome of ["accepted", "refused"])
      await refused(() => close(draftId, outcome), 409, "STATE_CONFLICT", ["status:notApproved"]);
    for (const outcome of ["accepted", "refused"])
      await refused(() => close(acceptedId, outcome), 409, "STATE_CONFLICT", [
        "status:alreadyClosed",
      ]);
    for (const id of [draftId, approvedId])
      await refused(() => contractIt(id, merchant.company!), 409, "STATE_CONFLICT", [
        "status:notAccepted",
      ]);
    await refused(() => approve(randomUUID()), 404, "NOT_FOUND");
    await refused(() => close(randomUUID(), "refused"), 404, "NOT_FOUND");
    await refused(() => contractIt(randomUUID(), merchant.company!), 404, "NOT_FOUND");
    await refused(() => contractIt(acceptedId, randomUUID()), 404, "NOT_FOUND");
    // a draft and an approved quote can be withdrawn, an approved one refused
    expect((await close(draftId, "withdrawn", admin)).body.status).toBe("withdrawn");
    expect((await close(approvedId, "refused")).body.status).toBe("refused");
  });

  it("GES-10: the company of the quote, the day of the grid, and a refused grid rolls the contract back", async () => {
    const named = await merchantPerson();
    const other = await merchantPerson();
    const id = await inState("accepted", { company_id: named.company });
    await refused(() => contractIt(id, other.company!), 422, "RULE_REFUSED", [
      "company_id:otherCompany",
    ]);
    for (const day of [tunis(-1), "0000-01-01"])
      await refused(
        () => contractIt(id, named.company!, { effective_on: day }),
        422,
        "RULE_REFUSED",
        ["effective_on:pastDate"],
      );
    expect((await contractIt(id, named.company!)).status).toBe(200);
    await refused(() => contractIt(id, named.company!), 409, "STATE_CONFLICT", [
      "status:alreadyContracted",
    ]);
  });

  it("GES-10: a quote of a closed company is still read, and gives no contract", async () => {
    const merchant = await merchantPerson();
    const id = await inState("accepted", { company_id: merchant.company });
    await closeCompany(merchant.company!);
    await refused(() => contractIt(id, merchant.company!), 404, "NOT_FOUND");
    expect((await read(id)).status).toBe("accepted");
    // It would wait for ever: it can be withdrawn, once, and gives no contract after that.
    expect((await close(id, "withdrawn")).body.status).toBe("withdrawn");
    await refused(() => close(id, "withdrawn"), 409, "STATE_CONFLICT", ["status:alreadyClosed"]);
    const open = await merchantPerson();
    await refused(() => contractIt(id, open.company!), 409, "STATE_CONFLICT", [
      "status:notAccepted",
    ]);
  });

  it("GES-10: on its last day a quote is still approved and accepted", async () => {
    const id = await inState("draft", { valid_until: tunis(1) });
    clock = 86_400_000;
    try {
      expect((await read(id)).expired).toBe(false);
      expect((await approve(id)).body.status).toBe("approved");
      expect((await close(id, "accepted")).body.status).toBe("accepted");
    } finally {
      clock = 0;
    }
  });

  it("GES-10: after its last day a quote can only be withdrawn or refused", async () => {
    const merchant = await merchantPerson();
    const draftId = await inState("draft", { valid_until: tunis(1) });
    const approvedId = await inState("approved", { valid_until: tunis(1) });
    const acceptedId = await inState("accepted", { valid_until: tunis(1) });
    clock = 3 * 86_400_000;
    try {
      expect((await read(draftId)).expired).toBe(true);
      expect((await read(approvedId)).expired).toBe(true);
      expect((await read(acceptedId)).expired).toBe(false);
      await refused(() => approve(draftId), 409, "STATE_CONFLICT", ["status:expired"]);
      await refused(() => close(approvedId, "accepted"), 409, "STATE_CONFLICT", ["status:expired"]);
      expect((await close(draftId, "withdrawn")).body).toMatchObject({
        status: "withdrawn",
        expired: false,
      });
      expect((await close(approvedId, "refused")).body.status).toBe("refused");
      // accepted in time: the contract can still be made, from the day of that clock
      const made = await contractIt(acceptedId, merchant.company!, { effective_on: tunis(3) });
      expect(made.status, JSON.stringify(made.body)).toBe(200);
    } finally {
      clock = 0;
    }
  });
});

describe("GES-10: once, and never rewritten", () => {
  it("GES-10 R202: a replay answers the same, and another content on the key is refused", async () => {
    const key = randomUUID();
    const send = (over: Json = {}) =>
      call("POST", "/v1/merchant-quotes", { who: ops, key, body: body(over) });
    const first = await send();
    const again = await send();
    expect([again.status, again.body]).toEqual([201, first.body]);
    await refused(() => send({ shop: "Autre Boutique" }), 409, "KEY_REUSED", expect.any(Array));

    const id = first.body.id as string;
    for (const step of [
      (k: string) => approve(id, mgmt, k),
      (k: string) => close(id, "accepted", ops, k),
    ]) {
      const k = randomUUID();
      const one = await step(k);
      expect(one.status).toBe(200);
      expect((await step(k)).body).toEqual(one.body);
    }
    const merchant = await merchantPerson();
    const k = randomUUID();
    const one = await contractIt(id, merchant.company!, {}, ops, k);
    const before = await written();
    expect((await contractIt(id, merchant.company!, {}, ops, k)).body).toEqual(one.body);
    expect(await written()).toEqual(before);
  });

  it("GES-10: two contract calls at once make one contract and one grid", async () => {
    const merchant = await merchantPerson();
    const id = await inState("accepted");
    const before = await written();
    const both = await Promise.all([
      contractIt(id, merchant.company!),
      contractIt(id, merchant.company!, {}, admin),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(refusal(both.find((r) => r.status === 409)!)).toEqual([
      409,
      "STATE_CONFLICT",
      ["status:alreadyContracted"],
    ]);
    const after = await written();
    expect(Number(after.contracts) - Number(before.contracts)).toBe(1);
    expect(Number(after.grids) - Number(before.grids)).toBe(1);
  });

  it("GES-10: the guard refuses a direct change or delete, and the app login writes nothing", async () => {
    const draftId = await inState("draft");
    const approvedId = await inState("approved");
    for (const [text, id] of [
      ["update core.merchant_quotes set shop = 'Autre' where id = $1", draftId],
      ["update core.merchant_quotes set valid_until = valid_until + 1 where id = $1", approvedId],
      ["update core.merchant_quotes set status = 'draft' where id = $1", approvedId],
      ["update core.merchant_quotes set approved_at = now() where id = $1", approvedId],
      ["delete from core.merchant_quotes where id = $1", draftId],
    ] as const)
      await expectDbError(
        q(text, [id]),
        /GES-10: this change of a merchant quote is not allowed|GES-10: a merchant quote is never deleted/,
      );
    await expectDbError(
      q("truncate core.merchant_quotes"),
      /GES-10: a merchant quote is never deleted/,
    );
    for (const login of ["fastgo_app", "fastgo_readonly", "fastgo_worker"] as const) {
      const client = new pg.Client({ connectionString: testDb.url(login) });
      await client.connect();
      await expectDbError(client.query("delete from core.merchant_quotes"), /permission denied/);
      await client.end();
    }
  });

  it("GES-10: the list is newest first, filtered and paged", async () => {
    const ref = await request("quote");
    const first = await inState("draft", { ticket_ref: ref });
    const second = await inState("approved", { ticket_ref: ref });
    const page = async (query: string) => {
      const res = await call("GET", `/v1/merchant-quotes?ticket_ref=${ref}${query}`, { who: ops });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body;
    };
    const ids = (p: Json) => p.items.map((i: Json) => i.id);
    const one = await page("&limit=1");
    expect(ids(one)).toEqual([second]);
    const two = await page(`&limit=1&cursor=${one.next_cursor}`);
    expect([ids(two), two.next_cursor]).toEqual([[first], null]);
    expect(ids(await page("&status=approved"))).toEqual([second]);
    expect(ids(await page("&status=approved&status=draft"))).toEqual([second, first]);
    const bad = await call("GET", "/v1/merchant-quotes?cursor=abc", { who: ops });
    expect(refusal(bad)).toEqual([400, "VALIDATION_FAILED", ["cursor:invalid"]]);
  });
});

describe("GES-10: the PDF", () => {
  const pdf = (id: string, query = "") =>
    app.inject({
      method: "GET",
      url: `/v1/merchant-quotes/${id}/pdf${query}`,
      headers: { cookie: `session=${mgmt.cookie}`, origin: ORIGIN },
    });

  it("GES-10: refused for a draft or a withdrawn quote, given for an approved one in the three languages", async () => {
    const id = await inState("draft", { prices: [line(), line({ zone_id: ZONES.alpha })] });
    const no = await pdf(id);
    expect([no.statusCode, no.json().error.fields[0].reason]).toEqual([409, "notApproved"]);
    const number = (await approve(id)).body.number as string;
    for (const lang of ["", "?lang=ar", "?lang=en"]) {
      const res = await pdf(id, lang);
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toBe("application/pdf");
      expect(res.headers["content-disposition"]).toBe(`attachment; filename="${number}.pdf"`);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.rawPayload.subarray(0, 5).toString()).toBe("%PDF-");
    }
    expect((await close(id, "withdrawn")).status).toBe(200);
    expect((await pdf(id)).statusCode).toBe(409);
    expect((await pdf(randomUUID())).statusCode).toBe(404);
  });
});
