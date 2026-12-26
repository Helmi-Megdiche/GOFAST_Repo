import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { merchantsOptions } from "../merchants/wiring.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { pdfPages, scanPdf } from "../pdf/scan.test-util.ts";
import { account } from "./cash-seed.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// PRO-06 (P09, MER8): GET /v1/parcel-labels over HTTP, against a real database and Redis. What a label says is in merchants/labels/*.test.ts.

const ORIGIN = "https://gofast.example";

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 8);
  const deps = { db: appDb, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(auth, merchantsOptions({ db: appDb, redis }));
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

const get = (url: string, cookie?: string) =>
  app.inject({
    method: "GET",
    url,
    remoteAddress: "10.34.0.2",
    headers: cookie ? { cookie: `session=${cookie}`, origin: ORIGIN } : {},
  });
const labels = (ids: string[], cookie?: string, more = "") =>
  get(`/v1/parcel-labels?${ids.map((id) => `order_id=${id}`).join("&")}${more}`, cookie);

type Who = { id: string; cookie: string; company?: string; address?: string; recipient?: string };

async function person(role: string, company?: string): Promise<Who> {
  const id = await account(testDb, role);
  let companyId = company;
  let address: string | undefined;
  let recipient: string | undefined;
  if (role === "merchant") {
    if (!companyId) {
      companyId = (
        await q(
          `insert into core.companies (legal_name, tax_number) values ('Societe Fictive', 'TN-FAKE-78') returning id`,
        )
      ).rows[0].id as string;
      address = (
        await q(
          `insert into core.addresses (owner_company_id, line, landmark) values ($1, 'Rue Fictive', 'Porte bleue') returning id`,
          [companyId],
        )
      ).rows[0].id as string;
      recipient = (
        await q(
          `insert into core.recipients (owner_company_id, name, phone_e164, address_id) values ($1, 'Amel B.', '+21650000000', $2) returning id`,
          [companyId, address],
        )
      ).rows[0].id as string;
    }
    await q(
      "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
      [companyId, id],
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
  const staff = role !== "individual" && role !== "merchant";
  const cookie = await new SessionStore(redis).create(id, staff, validFrom, driver);
  return { id, cookie, company: companyId, address, recipient };
}

let seq = 0;
/** An order of the company of `who` with one parcel per status given (inserted by the owner of the database). */
async function order(who: Who, statuses: string[] = ["to_collect"]): Promise<string> {
  seq += 1;
  const tracking = `FG-L${String(seq).padStart(3, "0")}-0000`;
  const id = (
    await q(
      `insert into core.orders (tracking_number, owner_company_id, created_by, service, payment_mode, freight_payer, total_millimes, lines, null_lines, pickup_address_id, recipient_id)
       values ($1, $2, $3, 'standard', 'cashPickup', 'sender', 1000, $4::jsonb, $5, $6, $7) returning id`,
      [
        tracking,
        who.company,
        who.id,
        JSON.stringify([
          { kind: "base", millimes: 1000 },
          { kind: "vat", millimes: null },
          { kind: "stamp", millimes: null },
        ]),
        ["vat", "stamp"],
        who.address,
        who.recipient,
      ],
    )
  ).rows[0].id as string;
  for (const [i, status] of statuses.entries())
    await q(
      `insert into core.parcels (order_id, position, barcode, size, weight_declared_g, proof_level, cod_millimes, status)
       values ($1, $2, $3, 'document', 500, 'codeOrSignatureAndPhoto', 0, $4)`,
      [id, i + 1, `${tracking}-${i + 1}`, status],
    );
  return id;
}

const expectPdf = (r: Awaited<ReturnType<typeof get>>, pages: number) => {
  expect(r.statusCode, r.body.slice(0, 300)).toBe(200);
  expect(r.headers["content-type"]).toBe("application/pdf");
  expect(r.headers["content-disposition"]).toBe('attachment; filename="labels.pdf"');
  expect(r.headers["cache-control"]).toBe("no-store");
  expect(r.rawPayload.toString("latin1").match(/\/Type \/Page\b/g)?.length).toBe(pages);
};
const error = (r: Awaited<ReturnType<typeof get>>) => {
  const rest = { ...r.json().error, trace_id: undefined };
  return [r.statusCode, rest];
};

let mine: Who;
let colleague: Who;
let other: Who;
beforeAll(async () => {
  mine = await person("merchant");
  other = await person("merchant");
  colleague = await person("merchant", mine.company);
});

describe("PRO-06: GET /v1/parcel-labels", () => {
  it("PRO-06: one page per parcel, for one order and for several, in French and Arabic", async () => {
    const two = await order(mine, ["to_collect", "to_collect"]);
    const one = await order(mine);
    expectPdf(await labels([two], mine.cookie), 2);
    expectPdf(await labels([one, two], mine.cookie), 3);
    const arabic = await labels([one], mine.cookie, "&lang=ar");
    expectPdf(arabic, 1);
    expect(arabic.rawPayload.toString("latin1")).toContain("NotoSansArabic");
  });

  it("PRO-06: format=thermal gives 100 × 150 mm pages, to the merchant and to staff", async () => {
    const staff = await person("operations");
    const id = await order(mine, ["to_collect", "to_collect"]);
    const boxes = (r: Awaited<ReturnType<typeof get>>) =>
      pdfPages(r.rawPayload).map((p) => [p.width, p.height]);
    for (const cookie of [mine.cookie, staff.cookie]) {
      const thermal = await labels([id], cookie, "&format=thermal");
      expectPdf(thermal, 2);
      expect(boxes(thermal)).toEqual(Array(2).fill([283.46, 425.2]));
      for (const more of ["", "&format=a6"])
        expect(boxes(await labels([id], cookie, more))).toEqual(Array(2).fill([297.64, 419.53]));
    }
    for (const bad of ["&format=a4", "&format=", "&format=a6&format=thermal"]) {
      const r = await labels([id], mine.cookie, bad);
      expect([r.statusCode, r.json().error.code], bad).toEqual([400, "VALIDATION_FAILED"]);
    }
  });

  it("PRO-06: a colleague of the same company prints them too", async () => {
    expectPdf(await labels([await order(mine)], colleague.cookie), 1);
  });

  it("PRO-06: another company's order is a 404 like an unknown id, alone or with one's own", async () => {
    const own = await order(mine);
    const foreign = await order(other);
    const unknown = await labels([randomUUID()], mine.cookie);
    expect(unknown.statusCode).toBe(404);
    for (const ids of [[foreign], [own, foreign]]) {
      const r = await labels(ids, mine.cookie);
      expect(error(r)).toEqual(error(unknown));
    }
  });

  it("PRO-06: a parcel already taken or canceled is left out; all left out is a 409", async () => {
    const mixed = await order(mine, ["taken", "canceled", "to_collect"]);
    expectPdf(await labels([mixed], mine.cookie), 1);
    const none = await order(mine, ["taken", "canceled"]);
    const r = await labels([none], mine.cookie);
    expect([r.statusCode, r.json().error.code, r.json().error.fields]).toEqual([
      409,
      "STATE_CONFLICT",
      [{ name: "order_id", reason: "noParcelToLabel" }],
    ]);
  });

  it("PRO-06 R105: an erased recipient still gives a label with its barcode", async () => {
    const closed = await person("merchant");
    const own = await order(closed);
    await q(
      "update core.recipients set name = null, phone_e164 = null, archived_at = now(), erased_at = now() where id = $1",
      [closed.recipient],
    );
    await q(
      "update core.addresses set line = null, landmark = '', archived_at = now(), erased_at = now() where id = $1",
      [closed.address],
    );
    expectPdf(await labels([own], closed.cookie), 1);
  });

  it("PRO-06: no order_id, 51 ids and a repeated id (in one or two cases) are 400", async () => {
    const own = await order(mine);
    const many = Array.from({ length: 51 }, () => randomUUID());
    for (const ids of [[], many, [own, own], [own, own.toUpperCase()]]) {
      const r = await labels(ids, mine.cookie);
      expect([r.statusCode, r.json().error.code], ids.length.toString()).toEqual([
        400,
        "VALIDATION_FAILED",
      ]);
    }
  });

  it("PRO-06 DR10: no session is 401; only the merchant and the DR10 roles get through", async () => {
    const own = await order(mine);
    expect((await labels([own])).statusCode).toBe(401);
    for (const role of [
      "individual",
      "customer_service",
      "management",
      "accountant",
      "cashier",
      "driver",
    ]) {
      const w = await person(role);
      expect((await labels([own], w.cookie)).statusCode, role).toBe(403);
    }
  });

  const STATES = {
    to_collect: true,
    taken: true,
    at_depot: true,
    in_transit: true,
    delivery_failed: true,
    returning: false,
    handed_over: false,
    returned: false,
    lost: false,
    canceled: false,
  };
  const parcelsOf = async (orderId: string) =>
    (
      await q(
        "select id, barcode, status from core.parcels where order_id = $1 order by position",
        [orderId],
      )
    ).rows as { id: string; barcode: string; status: string }[];
  const nothing = (r: Awaited<ReturnType<typeof get>>) => [r.statusCode, r.json().error.fields];
  const NOTHING = [409, [{ name: "order_id", reason: "noParcelToLabel" }]];

  it.each(["operations", "agent", "logistics", "admin"])(
    "BO-08 DR10: the %s prints the labels of any order, and they scan",
    async (role) => {
      const staff = await person(role);
      const id = await order(mine, ["at_depot", "lost", "to_collect"]);
      const r = await labels([id], staff.cookie);
      expectPdf(r, 2);
      const [first, , third] = await parcelsOf(id);
      expect(await scanPdf(r.rawPayload)).toEqual([[first!.barcode], [third!.barcode]]);
    },
  );

  it("BO-08: every parcel state, for staff and for the merchant", async () => {
    const staff = await person("operations");
    const id = await order(mine, Object.keys(STATES));
    const rows = await parcelsOf(id);
    for (const [i, [status, printable]] of Object.entries(STATES).entries()) {
      const one = `&parcel_id=${rows[i]!.id}`;
      const asStaff = await labels([id], staff.cookie, one);
      if (printable)
        expect(await scanPdf(asStaff.rawPayload), status).toEqual([[rows[i]!.barcode]]);
      else expect(nothing(asStaff), status).toEqual(NOTHING);
      const asOwner = await labels([id], mine.cookie, one);
      if (status === "to_collect") expectPdf(asOwner, 1);
      else expect(nothing(asOwner), status).toEqual(NOTHING);
    }
    expectPdf(await labels([id], staff.cookie), 5);
  });

  it("PRO-06: parcel_id must be of an order sent (404), in any case, and only one of it", async () => {
    const staff = await person("agent");
    const one = await order(mine, ["to_collect", "to_collect"]);
    const two = await order(other);
    const [first] = await parcelsOf(one);
    const [foreign] = await parcelsOf(two);
    for (const cookie of [staff.cookie, mine.cookie]) {
      expectPdf(await labels([one], cookie, `&parcel_id=${first!.id.toUpperCase()}`), 1);
      expect((await labels([one], cookie, `&parcel_id=${foreign!.id}`)).statusCode).toBe(404);
      expect((await labels([one], cookie, `&parcel_id=${randomUUID()}`)).statusCode).toBe(404);
    }
    expect((await labels([two], mine.cookie, `&parcel_id=${foreign!.id}`)).statusCode).toBe(404);
    expect((await labels([randomUUID()], staff.cookie)).statusCode).toBe(404);
    for (const bad of ["&parcel_id=x", `&parcel_id=${first!.id}&parcel_id=${first!.id}`])
      expect((await labels([one], staff.cookie, bad)).statusCode, bad).toBe(400);
  });
});
