import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import addFormatsModule from "ajv-formats";
import { Ajv2020 } from "ajv/dist/2020.js";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { claimsOptions } from "../claims/wiring.ts";
import { Db } from "../db/index.ts";
import { MemoryFileStore } from "../files/file-store.ts";
import { FakeScanner } from "../files/scan.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { bundledSpecPath } from "../http/spec.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// T48 R801: a damage or a loss states when it was found, and is taken until 48 hours after the latest of that finding, the last delivery
// and (loss) GOFAST's validation of the loss. Over HTTP on a real database. Fake names and phones.

const ORIGIN = "https://gofast.example";
const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** The API clock of this file (RV-08): 20 January 2027, 13 h 00 in Tunis (UTC+1, no summer time). */
const NOW = Date.UTC(2027, 0, 20, 12, 0);
const clock = { now: NOW };

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let db: Db;
let app: NestFastifyApplication;

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const one = async (text: string, values: unknown[] = []) => (await q(text, values)).rows[0] as Json;

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  db = new Db(testDb.url("fastgo_app"), 6);
  const deps = { db, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 7) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(
    auth,
    claimsOptions({
      db,
      redis,
      now: () => new Date(clock.now),
      attachments: { files: new MemoryFileStore(), scanner: new FakeScanner() },
    }),
  );
  app = await createApp(
    { trustProxy: false },
    {
      ...auth,
      controllers: merged.controllers,
      providers: merged.providers,
      idempotency: new DbIdempotencyStore(db),
    },
  );
}, 240_000);
afterAll(async () => {
  await app?.close();
  redis?.disconnect();
  await db?.close().catch(() => undefined);
  await stopRedis?.();
  await testDb?.stop();
});

type Res = { statusCode: number; json: () => any }; // eslint-disable-line @typescript-eslint/no-explicit-any
type Who = { id: string; cookie: string; company: string | null };
const call = (method: "GET" | "POST" | "PATCH", url: string, who: Who, body?: object) =>
  app.inject({
    method,
    url,
    remoteAddress: "127.0.0.1",
    payload: body,
    headers: {
      origin: ORIGIN,
      cookie: `session=${who.cookie}`,
      ...(method === "POST" ? { "idempotency-key": randomUUID() } : {}),
    },
  }) as unknown as Promise<Res>;
const errorOf = (r: Res) => [r.statusCode, r.json().error?.code, r.json().error?.fields];
const bad = (name: string, reason: string) => [400, "VALIDATION_FAILED", [{ name, reason }]];
const refusedRule = (name: string, reason: string) => [422, "RULE_REFUSED", [{ name, reason }]];
const reportedLate = refusedRule("found_on", "reportedLate");

let seq = 0;
async function account(role: string): Promise<Who> {
  seq += 1;
  const kind = role === "individual" ? "customer" : role === "merchant" ? "merchant" : "staff";
  const { id } = await one(
    "insert into core.accounts (kind, role, full_name, phone_e164) values ($1, $2, 'Personne Test', $3) returning id",
    [kind, role, `+2162080${String(1000 + seq)}`],
  );
  let company: string | null = null;
  if (role === "merchant") {
    company = (
      await one("insert into core.companies (legal_name) values ('Société Test') returning id")
    ).id as string;
    await q(
      "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
      [company, id],
    );
  }
  const { v } = await one(
    "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
    [id],
  );
  const cookie = await new SessionStore(redis).create(id as string, kind === "staff", v as string);
  return { id: id as string, cookie, company };
}

type Order = { id: string; code: string; parcel: string };
/** An order of `who` made 30 days before the clock (or `createdMs`), with one parcel and no history. */
async function order(who: Who, createdMs = NOW - 30 * DAY): Promise<Order> {
  seq += 1;
  const code = `FG-F${String(seq).padStart(3, "0")}-0000`;
  const owner = who.company ? [null, who.company] : [who.id, null];
  const addr = async () =>
    (
      await one(
        "insert into core.addresses (owner_account_id, owner_company_id, line, archived_at) values ($1, $2, 'Rue Test', now()) returning id",
        owner,
      )
    ).id as string;
  const pickup = await addr();
  const rec = (
    await one(
      `insert into core.recipients (owner_account_id, owner_company_id, name, phone_e164, address_id, archived_at)
       values ($1, $2, 'Destinataire Test', '+21620000077', $3, now()) returning id`,
      [...owner, await addr()],
    )
  ).id as string;
  const { id } = await one(
    `insert into core.orders (tracking_number, owner_account_id, owner_company_id, created_by, service, payment_mode, freight_payer,
                              total_millimes, pickup_address_id, recipient_id, status, created_at)
     values ($1, $2, $3, $4, 'standard', 'cashPickup', 'sender', 5000, $5, $6, 'received', $7) returning id`,
    [code, ...owner, who.id, pickup, rec, new Date(createdMs).toISOString()],
  );
  const parcel = (
    await one(
      `insert into core.parcels (order_id, size, weight_declared_g, proof_level)
       values ($1, 'small', 500, 'codeOrPhotoWithPosition') returning id`,
      [id],
    )
  ).id as string;
  return { id: id as string, code, parcel };
}
const event = (o: Order, subject: "order" | "parcel", to: string, ms: number) =>
  q(
    `insert into core.status_events (order_id, subject_type, subject_id, to_status, occurred_at) values ($1, $2, $3, $4, $5)`,
    [o.id, subject, subject === "order" ? o.id : o.parcel, to, new Date(ms).toISOString()],
  );
const delivered = (o: Order, ms: number) => event(o, "parcel", "delivered", ms);
async function lossDeclared(o: Order, validatedMs: number | null) {
  const by = await account("operations");
  const other = await account("admin");
  await q(
    `insert into core.loss_declarations (parcel_id, order_id, declared_by, declared_at, reason_note, validated_by, validated_at)
     values ($1, $2, $3, $4, 'Introuvable', $5, $6)`,
    [
      o.parcel,
      o.id,
      by.id,
      new Date(NOW - 20 * DAY).toISOString(),
      validatedMs === null ? null : other.id,
      validatedMs === null ? null : new Date(validatedMs).toISOString(),
    ],
  );
}

/** The Tunis day and hour of an instant (UTC+1). */
const dayOf = (ms: number) => new Date(ms + HOUR).toISOString().slice(0, 10);
const timeOf = (ms: number) => new Date(ms + HOUR).toISOString().slice(11, 16);
const found = (ms: number) => ({ found_on: dayOf(ms), found_time: timeOf(ms) });

const CATEGORIES = ["damage", "loss"] as const;
const ACTORS = ["individual", "merchant", "staff"] as const;
type ActorKind = (typeof ACTORS)[number];
/** The person who owns the order, and the one who opens the claim (staff: for that owner, on the phone). */
async function parties(kind: ActorKind): Promise<{ owner: Who; writer: Who }> {
  const owner = await account(kind === "merchant" ? "merchant" : "individual");
  return { owner, writer: kind === "staff" ? await account("operations") : owner };
}
const open = (who: Who, code: string, category: string, over: object = {}) =>
  call("POST", "/v1/tickets", who, {
    order_code: code,
    category,
    message: "Le colis est concerné.",
    ...over,
  });
const written = async () =>
  one(`select (select count(*) from core.tickets)::int as t, (select count(*) from core.ticket_messages)::int as m,
              (select count(*) from core.ticket_files)::int as f, (select count(*) from core.claim_uploads)::int as u`);
/** 201, or the given refusal with nothing written. */
async function expectAnswer(res: () => Promise<Res>, expected: "taken" | unknown[]) {
  const before = await written();
  const r = await res();
  if (expected === "taken") {
    expect(r.statusCode, JSON.stringify(r.json())).toBe(201);
    return r.json().ref as string;
  }
  expect(errorOf(r)).toEqual(expected);
  expect(await written()).toEqual(before);
  return "";
}

const spec = parse(readFileSync(bundledSpecPath(), "utf8")) as Json;
const ajv = new Ajv2020({ strict: false, validateSchema: false });
(addFormatsModule as unknown as (a: Ajv2020) => void)(ajv);
/** The body against the contract's schema (RV-12): it can fail. */
async function read(who: Who, url: string, path: string): Promise<Json> {
  const res = await call("GET", url, who);
  expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
  const { schema } = spec.paths[path].get.responses[200].content["application/json"];
  const validate = ajv.compile({ ...schema, components: spec.components });
  expect(validate(res.json()) ? true : JSON.stringify(validate.errors)).toBe(true);
  return res.json();
}
const detail = (who: Who, ref: string) => read(who, `/v1/tickets/${ref}`, "/v1/tickets/{id}");
const staffView = (who: Who, ref: string) =>
  read(who, `/v1/tickets/${ref}/staff-view`, "/v1/tickets/{id}/staff-view");

describe.each(CATEGORIES)("T48 R801: a %s claim", (category) => {
  describe.each(ACTORS)("opened by %s", (kind) => {
    const AGES = [
      [47 * HOUR, "taken"],
      [48 * HOUR, "taken"],
      [49 * HOUR, reportedLate],
    ] as const;

    it("T48 R801: 47 h and exactly 48 h after the finding it is taken, 49 h is refused", async () => {
      clock.now = NOW;
      const { owner, writer } = await parties(kind);
      const o = await order(owner);
      for (const [age, expected] of AGES)
        await expectAnswer(() => open(writer, o.code, category, found(NOW - age)), expected);
    });

    it("T48 R801: a delivery later than the finding counts", async () => {
      clock.now = NOW;
      const { owner, writer } = await parties(kind);
      for (const [age, expected] of AGES) {
        const o = await order(owner);
        await delivered(o, NOW - age);
        await expectAnswer(() => open(writer, o.code, category, found(NOW - 100 * HOUR)), expected);
      }
    });

    it("T48 R801: a finding later than the delivery counts", async () => {
      clock.now = NOW;
      const { owner, writer } = await parties(kind);
      const o = await order(owner);
      await delivered(o, NOW - 200 * HOUR);
      for (const [age, expected] of AGES)
        await expectAnswer(() => open(writer, o.code, category, found(NOW - age)), expected);
    });
  });

  it("T48 R801: a day with no hour counts to the end of the Tunis day", async () => {
    const { owner, writer } = await parties("individual");
    const o = await order(owner);
    // 10 January ends at 00 h 00 on the 11th in Tunis, 23 h 00 UTC on the 10th; 48 h later.
    const end = Date.UTC(2027, 0, 12, 23, 0);
    const day = { found_on: "2027-01-10" };
    clock.now = end + 1;
    await expectAnswer(() => open(writer, o.code, category, day), reportedLate);
    clock.now = end;
    await expectAnswer(() => open(writer, o.code, category, day), "taken");
    clock.now = NOW;
  });

  it("T48 R801: a finding in the future is refused, with an hour or a day only, for staff with a reason too", async () => {
    clock.now = NOW;
    const { owner, writer } = await parties("individual");
    const staff = await account("operations");
    const o = await order(owner);
    const inFuture = refusedRule("found_on", "inFuture");
    for (const finding of [found(NOW + MINUTE), { found_on: dayOf(NOW + DAY) }]) {
      await expectAnswer(() => open(writer, o.code, category, finding), inFuture);
      await expectAnswer(
        () => open(staff, o.code, category, { ...finding, late_reason: "Appel" }),
        inFuture,
      );
    }
    await expectAnswer(() => open(writer, o.code, category, { found_on: dayOf(NOW) }), "taken");
  });

  it("T48 R801: a finding before the pickup is refused, with an hour or a day only; the pickup's day is in range", async () => {
    clock.now = NOW;
    const { owner, writer } = await parties("individual");
    const staff = await account("operations");
    const o = await order(owner);
    await event(o, "order", "picked_up", NOW - 10 * HOUR);
    const beforePickup = refusedRule("found_on", "beforePickup");
    for (const finding of [found(NOW - 11 * HOUR), { found_on: dayOf(NOW - DAY) }]) {
      await expectAnswer(() => open(writer, o.code, category, finding), beforePickup);
      await expectAnswer(
        () => open(staff, o.code, category, { ...finding, late_reason: "Appel" }),
        beforePickup,
      );
    }
    for (const finding of [found(NOW - 10 * HOUR), { found_on: dayOf(NOW - 10 * HOUR) }])
      await expectAnswer(() => open(writer, o.code, category, finding), "taken");
  });

  it("T48 R801: with no pickup recorded, a finding before the order was made is refused", async () => {
    clock.now = NOW;
    const { owner, writer } = await parties("individual");
    const o = await order(owner, NOW - 10 * HOUR);
    await expectAnswer(
      () => open(writer, o.code, category, found(NOW - 11 * HOUR)),
      refusedRule("found_on", "beforePickup"),
    );
    await expectAnswer(() => open(writer, o.code, category, found(NOW - 10 * HOUR)), "taken");
  });

  it("T48 R801: a parcel taken while the order never reached picked_up is the pickup; the earliest of the two counts", async () => {
    clock.now = NOW;
    const { owner, writer } = await parties("individual");
    const o = await order(owner, NOW - 30 * HOUR);
    await event(o, "parcel", "taken", NOW - 10 * HOUR);
    const beforePickup = refusedRule("found_on", "beforePickup");
    await expectAnswer(() => open(writer, o.code, category, found(NOW - 11 * HOUR)), beforePickup);
    await event(o, "order", "picked_up", NOW - 5 * HOUR);
    await expectAnswer(() => open(writer, o.code, category, found(NOW - 9 * HOUR)), "taken");
    await expectAnswer(() => open(writer, o.code, category, found(NOW - 11 * HOUR)), beforePickup);
  });
});

describe("T48 R801: a loss GOFAST validated", () => {
  it("T48 R801: the LAST delivery and the LAST validated loss of an order count, and staff read the same deadline", async () => {
    clock.now = NOW;
    const { owner, writer } = await parties("individual");
    const staff = await account("customer_service");
    const old = found(NOW - 100 * HOUR);
    const last = NOW - 10 * HOUR;
    const twice = await order(owner);
    for (const ms of [NOW - 99 * HOUR, last]) await delivered(twice, ms);
    const lost = await order(owner);
    for (const ms of [NOW - 99 * HOUR, last]) await lossDeclared(lost, ms);
    for (const [o, category] of [
      [twice, "damage"],
      [lost, "loss"],
    ] as const) {
      const ref = await expectAnswer(() => open(writer, o.code, category, old), "taken");
      expect((await staffView(staff, ref)).report_due_at).toBe(
        new Date(last + 48 * HOUR).toISOString(),
      );
    }
  });

  it("T48 R801: validated later than the finding it counts for a loss, not for a damage", async () => {
    clock.now = NOW;
    for (const kind of ACTORS) {
      const { owner, writer } = await parties(kind);
      const o = await order(owner);
      await lossDeclared(o, NOW - 47 * HOUR);
      await expectAnswer(
        () => open(writer, o.code, "damage", found(NOW - 100 * HOUR)),
        reportedLate,
      );
      await expectAnswer(() => open(writer, o.code, "loss", found(NOW - 100 * HOUR)), "taken");
      const late = await order(owner);
      await lossDeclared(late, NOW - 49 * HOUR);
      await expectAnswer(
        () => open(writer, late.code, "loss", found(NOW - 100 * HOUR)),
        reportedLate,
      );
    }
  });

  it("T48 R801: a declared but not validated loss does not count", async () => {
    clock.now = NOW;
    const { owner, writer } = await parties("individual");
    const o = await order(owner);
    await lossDeclared(o, null);
    for (const category of CATEGORIES)
      await expectAnswer(
        () => open(writer, o.code, category, found(NOW - 100 * HOUR)),
        reportedLate,
      );
  });
});

describe("T48 R801: what is stated, and by whom", () => {
  it("T48 R801: found_on is required for a damage and a loss, not allowed for another category", async () => {
    clock.now = NOW;
    for (const kind of ACTORS) {
      const { owner, writer } = await parties(kind);
      const o = await order(owner);
      for (const category of CATEGORIES) {
        await expectAnswer(() => open(writer, o.code, category), bad("found_on", "required"));
        await expectAnswer(
          () => open(writer, o.code, category, { found_time: "10:00" }),
          bad("found_on", "required"),
        );
      }
      for (const category of ["delay", "billing", "other"]) {
        await expectAnswer(
          () => open(writer, o.code, category, { found_on: dayOf(NOW) }),
          bad("found_on", "notAllowed"),
        );
        await expectAnswer(
          () => open(writer, o.code, category, { found_time: "10:00" }),
          bad("found_time", "notAllowed"),
        );
        await expectAnswer(() => open(writer, o.code, category), "taken");
      }
    }
  });

  it("T48 R801: a day that does not exist, or an hour that is none, is 400 on its field with nothing written", async () => {
    clock.now = NOW;
    const { owner, writer } = await parties("individual");
    const staff = await account("operations");
    const o = await order(owner);
    for (const who of [writer, staff])
      for (const [over, name] of [
        [{ found_on: "2027-02-30" }, "found_on"],
        [{ found_on: "20/01/2027" }, "found_on"],
        [{ found_on: "0000-01-01" }, "found_on"],
        [{ found_on: dayOf(NOW), found_time: "24:00" }, "found_time"],
        [{ found_on: dayOf(NOW), found_time: "9h" }, "found_time"],
      ] as const) {
        const before = await written();
        const r = await open(who, o.code, "damage", over);
        expect(
          [r.statusCode, r.json().error.code, r.json().error.fields.map((f: Json) => f.name)],
          JSON.stringify(over),
        ).toEqual([400, "VALIDATION_FAILED", [name]]);
        expect(await written()).toEqual(before);
      }
  });

  it("T48 R801: a customer or merchant never states a late_reason (400 staffOnly, whatever the value)", async () => {
    clock.now = NOW;
    for (const kind of ["individual", "merchant"] as const) {
      const { owner, writer } = await parties(kind);
      const o = await order(owner);
      for (const late_reason of ["Appel tardif", "   "])
        for (const category of ["damage", "other"]) {
          const finding = category === "damage" ? found(NOW - HOUR) : {};
          await expectAnswer(
            () => open(writer, o.code, category, { ...finding, late_reason }),
            bad("late_reason", "staffOnly"),
          );
        }
    }
  });
});

describe("T48 R801: a refusal keeps the upload", () => {
  it("T48 R801: a claim refused as late or unstated writes nothing, and its upload is still sendable", async () => {
    clock.now = NOW;
    const { owner } = await parties("individual");
    const o = await order(owner);
    const [upload] = await asApp(
      { id: owner.id, role: "individual" },
      "select o_file from core.create_claim_upload($1, 'image/png', 3, $2, 'photo.png', $3)",
      [`claim/${randomUUID()}`, "a".repeat(64), new Date(NOW).toISOString()],
    );
    const attachment_ids = [upload!.o_file as string];
    await expectAnswer(
      () => open(owner, o.code, "damage", { ...found(NOW - 49 * HOUR), attachment_ids }),
      reportedLate,
    );
    await expectAnswer(
      () => open(owner, o.code, "damage", { attachment_ids }),
      bad("found_on", "required"),
    );
    const before = await written();
    await expectAnswer(
      () => open(owner, o.code, "damage", { ...found(NOW - HOUR), attachment_ids }),
      "taken",
    );
    expect(await written()).toEqual({
      t: before.t + 1,
      m: before.m + 1,
      f: before.f + 1,
      u: before.u - 1,
    });
  });
});

describe("T48 R801: a late claim taken by staff", () => {
  it.each(CATEGORIES)(
    "T48 R801: %s without a reason is refused; with one it is taken, stored and shown to staff only",
    async (category) => {
      clock.now = NOW;
      const { owner } = await parties("individual");
      const staff = await account("operations");
      const o = await order(owner);
      const late = found(NOW - 49 * HOUR);
      await expectAnswer(() => open(staff, o.code, category, late), reportedLate);
      for (const [late_reason, reason] of [
        ["  \n ", "minLength"],
        ["a\u0000", "invalid"],
      ] as const)
        await expectAnswer(
          () => open(staff, o.code, category, { ...late, late_reason }),
          bad("late_reason", reason),
        );
      const REASON = "MOTIF INTERNE: client hospitalisé";
      const ref = await expectAnswer(
        () => open(staff, o.code, category, { ...late, late_reason: `  ${REASON} ` }),
        "taken",
      );
      expect(await staffView(staff, ref)).toMatchObject({
        found_on: late.found_on,
        found_time: late.found_time,
        report_due_at: new Date(NOW - HOUR).toISOString(),
        late_reason: REASON,
      });
      const mine = await detail(owner, ref);
      expect(mine).toMatchObject({ found_on: late.found_on, found_time: late.found_time });
      const listed = (await call("GET", "/v1/tickets", owner)).json();
      expect(JSON.stringify([mine, listed])).not.toContain("MOTIF");
      expect(JSON.stringify([mine, listed])).not.toContain("late_reason");
    },
  );

  it("T48 R801: a reason on a claim that is in time is not stored", async () => {
    clock.now = NOW;
    const { owner } = await parties("individual");
    const staff = await account("operations");
    const o = await order(owner);
    const ref = await expectAnswer(
      () => open(staff, o.code, "damage", { ...found(NOW - HOUR), late_reason: "Inutile" }),
      "taken",
    );
    expect(await one("select late_reason from core.tickets where ref = $1", [ref])).toEqual({
      late_reason: null,
    });
    expect((await staffView(staff, ref)).late_reason).toBeNull();
  });
});

describe("T48 R801: reading", () => {
  it("T48 R801: the finding is read back without an hour; the deadline counts to the end of the day, and follows the delivery", async () => {
    clock.now = NOW;
    const { owner, writer } = await parties("merchant");
    const staff = await account("customer_service");
    const o = await order(owner);
    const ref = await expectAnswer(
      () => open(writer, o.code, "damage", { found_on: "2027-01-19" }),
      "taken",
    );
    expect(await detail(owner, ref)).toMatchObject({ found_on: "2027-01-19", found_time: null });
    expect(await staffView(staff, ref)).toMatchObject({
      found_on: "2027-01-19",
      found_time: null,
      report_due_at: "2027-01-21T23:00:00.000Z",
      late_reason: null,
    });
    await delivered(o, NOW);
    expect((await staffView(staff, ref)).report_due_at).toBe(
      new Date(NOW + 48 * HOUR).toISOString(),
    );
  });

  it("T48 R801: another category, and an older claim with no finding, read on both sides", async () => {
    clock.now = NOW;
    const { owner, writer } = await parties("individual");
    const staff = await account("operations");
    const o = await order(owner);
    const other = await expectAnswer(() => open(writer, o.code, "other"), "taken");
    const old = await expectAnswer(
      () => open(writer, o.code, "damage", found(NOW - HOUR)),
      "taken",
    );
    await q("update core.tickets set found_on = null, found_time = null where ref = $1", [old]);
    for (const ref of [other, old]) {
      expect(await detail(owner, ref)).toMatchObject({ found_on: null, found_time: null });
      expect(await staffView(staff, ref)).toMatchObject({
        found_on: null,
        found_time: null,
        report_due_at: null,
        late_reason: null,
      });
    }
    await delivered(o, NOW - HOUR);
    expect((await staffView(staff, old)).report_due_at).toBe(
      new Date(NOW + 47 * HOUR).toISOString(),
    );
    expect((await staffView(staff, other)).report_due_at).toBeNull();
  });
});

/** One statement as the app login with the identity of one request. */
async function asApp(
  who: { id: string; company?: string | null; role: string },
  text: string,
  values: unknown[] = [],
): Promise<Json[]> {
  const c = new pg.Client({ connectionString: testDb.url("fastgo_app") });
  await c.connect();
  try {
    await c.query("begin");
    await c.query(
      "select set_config('app.user_id', $1, true), set_config('app.company_id', $2, true), set_config('app.role', $3, true)",
      [who.id, who.company ?? "", who.role],
    );
    const { rows } = await c.query(text, values);
    await c.query("commit");
    return rows as Json[];
  } finally {
    await c.end();
  }
}
const pgCodeOf = (work: Promise<unknown>) =>
  work.then(
    () => "ok",
    (e: { code?: string }) => e.code,
  );

describe("T48 R801: another person's order", () => {
  it("T48 R801: the same orderNotFound as an unknown order, whatever the finding says", async () => {
    clock.now = NOW;
    const me = await account("individual");
    const theirs = await order(await account("individual"));
    const unknown = refusedRule("order_code", "orderNotFound");
    for (const code of [theirs.code, "FG-ZZZZ-ZZZZ"])
      for (const finding of [found(NOW - HOUR), found(NOW - 900 * HOUR), found(NOW + HOUR)])
        await expectAnswer(() => open(me, code, "damage", finding), unknown);
    const staff = await account("operations");
    await expectAnswer(() => open(staff, "FG-ZZZZ-ZZZZ", "loss", found(NOW - HOUR)), unknown);
  });

  it("T48 R801 RV-19: claim_report_facts reads the stored account: the owner, a member and a handler; nothing for anyone else", async () => {
    const facts = (who: { id: string; company?: string | null; role: string }, code: string) =>
      asApp(who, "select * from core.claim_report_facts($1)", [code]);
    const me = await account("individual");
    const mine = await order(me, NOW - 30 * DAY);
    await event(mine, "order", "picked_up", NOW - 20 * DAY);
    await delivered(mine, NOW - 10 * DAY);
    await lossDeclared(mine, NOW - 5 * DAY);
    const row = {
      o_ordered_at: new Date(NOW - 30 * DAY),
      o_picked_up_at: new Date(NOW - 20 * DAY),
      o_delivered_at: new Date(NOW - 10 * DAY),
      o_loss_validated_at: new Date(NOW - 5 * DAY),
      o_report_delay_hours: 48,
    };
    expect(await facts({ id: me.id, role: "individual" }, mine.code)).toEqual([row]);
    for (const role of ["operations", "agent", "customer_service", "admin"]) {
      const s = await account(role);
      expect(await facts({ id: s.id, role }, mine.code), role).toEqual([row]);
    }
    for (const role of ["individual", "driver", "management", "logistics", "accountant"]) {
      // The session says `admin` for each: the stored role decides (RV-19).
      const s = await account(role);
      expect(await facts({ id: s.id, role: "admin" }, mine.code), role).toEqual([]);
    }

    const a = await account("merchant");
    const b = await account("merchant");
    const theirs = await order(a);
    expect(
      await facts({ id: a.id, company: a.company, role: "merchant" }, theirs.code),
    ).toHaveLength(1);
    expect(await facts({ id: b.id, company: b.company, role: "merchant" }, theirs.code)).toEqual(
      [],
    );
    await q("update core.company_members set removed_at = now() where account_id = $1", [a.id]);
    expect(await facts({ id: a.id, company: a.company, role: "merchant" }, theirs.code)).toEqual(
      [],
    );

    await q(
      "update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null where id = $1",
      [me.id],
    );
    expect(await pgCodeOf(facts({ id: me.id, role: "individual" }, mine.code))).toBe("42501");
  });
});

describe("T48 R801: the database", () => {
  async function ticket(): Promise<string> {
    const me = await account("individual");
    const o = await order(me);
    return (
      await one(
        "insert into core.tickets (order_id, opened_by, category) values ($1, $2, 'damage') returning id",
        [o.id, me.id],
      )
    ).id as string;
  }

  it("T48 R801 RV-23: an hour needs its day; a late reason is NULL or 1 to 500 characters, not blank", async () => {
    const id = await ticket();
    const set = (found_on: string | null, found_time: string | null, late_reason: string | null) =>
      pgCodeOf(
        q(
          "update core.tickets set found_on = $2, found_time = $3, late_reason = $4 where id = $1",
          [id, found_on, found_time, late_reason],
        ),
      );
    expect(await set(null, null, null)).toBe("ok");
    expect(await set("2027-01-10", null, null)).toBe("ok");
    expect(await set("2027-01-10", "10:00", "é".repeat(500))).toBe("ok");
    expect(await set(null, "10:00", null)).toBe("23514");
    for (const reason of ["", "   ", " \n\t ", "x".repeat(501)])
      expect(await set(null, null, reason), JSON.stringify(reason)).toBe("23514");
  });

  it("T48 R801 RV-21: the app login never reads late_reason, not the owner's either; the other columns are still read", async () => {
    clock.now = NOW;
    const { owner } = await parties("individual");
    const staff = await account("operations");
    const o = await order(owner);
    const ref = await expectAnswer(
      () => open(staff, o.code, "damage", { ...found(NOW - 49 * HOUR), late_reason: "Motif" }),
      "taken",
    );
    for (const who of [
      { id: owner.id, role: "individual" },
      { id: staff.id, role: "operations" },
    ]) {
      expect(
        await asApp(who, "select found_on::text from core.tickets where ref = $1", [ref]),
        who.role,
      ).toEqual([{ found_on: dayOf(NOW - 49 * HOUR) }]);
      for (const sql of [
        "select late_reason from core.tickets where ref = $1",
        "select * from core.tickets where ref = $1",
        "select t from core.tickets t where ref = $1",
        "select ref from core.tickets where ref = $1 and late_reason is not null",
      ])
        expect(await pgCodeOf(asApp(who, sql, [ref])), sql).toBe("42501");
    }
  });
});

// BO-12: a claim moved to damage or loss states its finding (0199).
describe("T48 R801 BO-12: a claim moved to damage or loss", () => {
  const patch = (who: Who, ref: string, body: object) =>
    call("PATCH", `/v1/tickets/${ref}`, who, body);
  const row = (ref: string) => one("select * from core.tickets where ref = $1", [ref]);
  const audits = async (ref: string) =>
    (await q("select details from gestion.audit_events where entity_id = $1 order by at", [ref]))
      .rows as Json[];
  /** 200, or the given refusal with the claim and the audit log as they were. */
  async function expectPatch(who: Who, ref: string, body: object, expected: "saved" | unknown[]) {
    const before = [await row(ref), await audits(ref)];
    const r = await patch(who, ref, body);
    if (expected === "saved") expect(r.statusCode, JSON.stringify(r.json())).toBe(200);
    else {
      expect(errorOf(r), JSON.stringify(body)).toEqual(expected);
      expect([await row(ref), await audits(ref)]).toEqual(before);
    }
    return r;
  }
  /** A claim on another subject, opened at NOW. */
  async function claim(category = "other") {
    clock.now = NOW;
    const { owner } = await parties("individual");
    const staff = await account("customer_service");
    const o = await order(owner);
    const ref = await expectAnswer(() => open(owner, o.code, category), "taken");
    return { owner, staff, o, ref };
  }

  it.each(CATEGORIES)(
    "T48 R801 BO-12: %s with no date is refused, nothing written",
    async (category) => {
      const { staff, ref } = await claim();
      await expectPatch(staff, ref, { category }, bad("found_on", "required"));
      await expectPatch(staff, ref, { category, priority: "high" }, bad("found_on", "required"));
    },
  );

  it("T48 R801 BO-12: with a date it is stored, read on both sides, and audited without the reason", async () => {
    const { owner, staff, ref } = await claim();
    clock.now = NOW + HOUR;
    const finding = found(NOW - HOUR);
    const r = await expectPatch(staff, ref, { category: "damage", ...finding }, "saved");
    expect(r.json()).toMatchObject({ category: "damage", ...finding, late_reason: null });
    expect(await staffView(staff, ref)).toMatchObject({ category: "damage", ...finding });
    expect(await detail(owner, ref)).toMatchObject({
      ...finding,
      updated_at: new Date(NOW + HOUR).toISOString(),
    });
    expect((await audits(ref)).map((a) => a.details)).toEqual([
      {
        before: { category: "other", found_on: null, found_time: null },
        after: { category: "damage", ...finding },
      },
    ]);
  });

  it("T48 R801 BO-12: late at the opening it needs a reason, which the customer never reads", async () => {
    const { owner, staff, ref } = await claim();
    const late = { category: "loss", ...found(NOW - 49 * HOUR) };
    await expectPatch(staff, ref, late, reportedLate);
    for (const [late_reason, reason] of [
      ["  ", "minLength"],
      ["x".repeat(501), "maxLength"],
    ] as const)
      await expectPatch(staff, ref, { ...late, late_reason }, bad("late_reason", reason));
    await expectPatch(staff, ref, { ...late, late_reason: " MOTIF INTERNE " }, "saved");
    expect((await staffView(staff, ref)).late_reason).toBe("MOTIF INTERNE");
    expect(JSON.stringify(await audits(ref))).not.toContain("MOTIF");
    expect(JSON.stringify(await audits(ref))).not.toContain("late_reason");
    const mine = JSON.stringify(await detail(owner, ref));
    expect(mine).not.toContain("MOTIF");
    expect(mine).not.toContain("late_reason");
  });

  it("T48 R801 BO-12: opened in time and moved days later it is in time, and a reason is not kept", async () => {
    const { staff, ref } = await claim();
    clock.now = NOW + 10 * DAY;
    await expectPatch(
      staff,
      ref,
      { category: "damage", ...found(NOW - 48 * HOUR), late_reason: "Inutile" },
      "saved",
    );
    expect((await row(ref)).late_reason).toBeNull();
  });

  it("T48 R801 BO-12: a finding in the future (judged against now) or before the pickup is refused", async () => {
    const { staff, o, ref } = await claim();
    await event(o, "order", "picked_up", NOW - 10 * HOUR);
    clock.now = NOW + DAY;
    const move = (finding: object) => ({ category: "damage", ...finding, late_reason: "Appel" });
    await expectPatch(
      staff,
      ref,
      move(found(NOW + DAY + MINUTE)),
      refusedRule("found_on", "inFuture"),
    );
    await expectPatch(
      staff,
      ref,
      move(found(NOW - 11 * HOUR)),
      refusedRule("found_on", "beforePickup"),
    );
    // After the opening, before now.
    await expectPatch(staff, ref, move(found(NOW + HOUR)), "saved");
  });

  it("T48 R801 BO-12: damage to loss keeps the date; a second date is refused", async () => {
    const { staff, ref } = await claim();
    const finding = found(NOW - HOUR);
    await expectPatch(staff, ref, { category: "damage", ...finding }, "saved");
    clock.now = NOW + 30 * DAY;
    await expectPatch(staff, ref, { category: "loss" }, "saved");
    expect(await staffView(staff, ref)).toMatchObject({ category: "loss", ...finding });
    for (const category of CATEGORIES)
      await expectPatch(
        staff,
        ref,
        { category, ...found(NOW - 2 * HOUR) },
        refusedRule("found_on", "alreadyStated"),
      );
  });

  it("T48 R801 R202 BO-12: the same change sent again after a lost answer is saved and writes nothing", async () => {
    for (const change of [
      { category: "damage", ...found(NOW - HOUR) },
      { category: "loss", found_on: found(NOW - HOUR).found_on },
    ]) {
      const { staff, ref } = await claim();
      await expectPatch(staff, ref, change, "saved");
      const before = await row(ref);
      const audits = () =>
        one("select count(*)::int as n from gestion.audit_events where entity_id = $1", [ref]);
      const n = await audits();
      clock.now += MINUTE;
      await expectPatch(staff, ref, { ...change, late_reason: "Autre motif" }, "saved");
      expect(await row(ref)).toEqual(before);
      expect(await audits()).toEqual(n);
      // The same day with another hour is another finding.
      await expectPatch(
        staff,
        ref,
        { ...change, found_time: "00:01" },
        refusedRule("found_on", "alreadyStated"),
      );
    }
  });

  it("T48 R801 BO-12: an old damage claim with no date still changes, and takes its date with the same subject", async () => {
    const { staff, ref } = await claim();
    await q("update core.tickets set category = 'damage' where ref = $1", [ref]);
    await expectPatch(staff, ref, { priority: "high", assignee_id: staff.id }, "saved");
    await expectPatch(staff, ref, { category: "damage" }, "saved");
    await expectPatch(staff, ref, { category: "loss" }, bad("found_on", "required"));
    clock.now = NOW + HOUR;
    await expectPatch(staff, ref, { category: "damage", ...found(NOW - HOUR) }, "saved");
    expect((await row(ref)).updated_at).toEqual(new Date(NOW + HOUR));
  });

  it("T48 R801 BO-12: the fields go only with damage or loss, and are checked", async () => {
    const { staff, ref } = await claim();
    const day = dayOf(NOW);
    for (const category of ["delay", undefined])
      await expectPatch(
        staff,
        ref,
        { category, found_on: day, found_time: "10:00", late_reason: "a" },
        [
          400,
          "VALIDATION_FAILED",
          ["found_on", "found_time", "late_reason"].map((name) => ({ name, reason: "notAllowed" })),
        ],
      );
    for (const over of [{ found_time: "10:00" }, { late_reason: "a" }])
      await expectPatch(staff, ref, { category: "damage", ...over }, bad("found_on", "required"));
    for (const [over, name] of [
      [{ found_on: "2027-02-30" }, "found_on"],
      [{ found_on: day, found_time: "24:00" }, "found_time"],
    ] as const) {
      const r = await patch(staff, ref, { category: "damage", ...over });
      expect([r.statusCode, r.json().error.fields.map((f: Json) => f.name)]).toEqual([400, [name]]);
    }
  });

  it("T48 R801 BO-12: a contact request, a colleague's claim and an archived claim answer as before", async () => {
    const { staff, ref } = await claim();
    const finding = { category: "damage", ...found(NOW - 900 * HOUR) };
    const contact = await one(
      "insert into core.tickets (category, created_at, updated_at) values ('contact', $1, $1) returning id, ref",
      [new Date(NOW).toISOString()],
    );
    await q(
      `insert into core.ticket_contacts (ticket_id, request_type, name, phone_e164, email)
       values ($1, 'question', 'Visiteur Test', '+21620000088', 'visiteur@example.tn')`,
      [contact.id],
    );
    await expectPatch(staff, contact.ref, finding, refusedRule("category", "contactCategory"));

    await expectPatch(staff, ref, { assignee_id: staff.id }, "saved");
    const r = await patch(await account("agent"), ref, finding);
    expect([r.statusCode, r.json().error.code]).toEqual([403, "ACCESS_DENIED"]);
    expect((await row(ref)).found_on).toBeNull();

    await expectPatch(staff, ref, { state: "resolved" }, "saved");
    clock.now = NOW + 31 * DAY;
    await expectPatch(staff, ref, finding, [
      409,
      "STATE_CONFLICT",
      [{ name: "status", reason: "archived" }],
    ]);
    clock.now = NOW;
  });
});
