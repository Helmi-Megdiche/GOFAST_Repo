/* eslint-disable @typescript-eslint/no-explicit-any -- the answers are read as plain JSON */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import addFormatsModule from "ajv-formats";
import { Ajv2020 } from "ajv/dist/2020.js";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { multipartForm } from "../contact/multipart-form.ts";
import { Db } from "../db/index.ts";
import { documentsOptions } from "../documents/wiring.ts";
import { driverOptions } from "../driver/wiring.ts";
import { driverApplicationsOptions } from "../driver-applications/wiring.ts";
import { MemoryFileStore } from "../files/file-store.ts";
import { SAMPLES } from "../files/samples.ts";
import { FakeScanner } from "../files/scan.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { bundledSpecPath } from "../http/spec.ts";
import { invoicesOptions } from "../invoices/wiring.ts";
import { merchantsOptions } from "../merchants/wiring.ts";
import { runProofFileErasure } from "../orders/proof-erasure.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { staffFilesOptions } from "../staff-files/wiring.ts";
import { account } from "./cash-seed.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// GES-06 (DR36, screen A26): HR files, leave and clocking over HTTP, on a real database, with the API's clock set here (RV-08).
// Fake names.

const ORIGIN = "https://gofast.example";
/** 00:30 on 11 March 2030 in Tunis, still 10 March in UTC. */
const NOW = Date.parse("2030-03-10T23:30:00Z");

type Json = Record<string, any>;
type Res = { statusCode: number; json: () => any; rawPayload: Buffer };
type Who = { id: string; cookie: string };

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let db: Db;
let workerDb: Db;
let app: NestFastifyApplication;
let hr: Who;
let management: Who;
let admin: Who;
const files = new MemoryFileStore();

const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const one = async (text: string, values: unknown[] = []) => (await q(text, values)).rows[0] as Json;
const count = async (from: string, values: unknown[] = []) =>
  (await one(`select count(*)::int as n from ${from}`, values)).n as number;

const spec = parse(readFileSync(bundledSpecPath(), "utf8")) as Json;
const ajv = new Ajv2020({ strict: false, validateSchema: false });
(addFormatsModule as unknown as (a: Ajv2020) => void)(ajv);
const deref = (node: Json): Json =>
  typeof node.$ref === "string"
    ? deref(
        (node.$ref as string)
          .split("/")
          .slice(1)
          .reduce((n: Json, k: string) => n[k], spec),
      )
    : node;
/** RV-12: the answer against the contract's schema for its status. */
function contract(path: string, method: string, res: Res): void {
  const schema = deref(spec.paths[path][method].responses[String(res.statusCode)]).content[
    "application/json"
  ].schema;
  const validate = ajv.compile({ ...schema, components: spec.components });
  expect(validate(res.json()) ? true : JSON.stringify(validate.errors), `${method} ${path}`).toBe(
    true,
  );
}

let ip = 0;
const call = (
  method: "GET" | "POST" | "PATCH" | "DELETE",
  url: string,
  who?: Who,
  payload?: object,
  extra: Record<string, string> = {},
) =>
  app.inject({
    method,
    url,
    payload,
    remoteAddress: `10.36.${Math.floor(++ip / 250)}.${ip % 250}`,
    headers: { origin: ORIGIN, ...(who ? { cookie: `session=${who.cookie}` } : {}), ...extra },
  }) as unknown as Promise<Res>;

/** The call succeeded with `status`, and its answer is the contract's. */
async function ok(
  status: number,
  path: string,
  method: "get" | "post" | "patch",
  res: Res | Promise<Res>,
): Promise<Json> {
  const r = await res;
  expect(r.statusCode, r.rawPayload.toString()).toBe(status);
  contract(path, method, r);
  return r.json() as Json;
}
const refusal = async (res: Promise<Res>) => {
  const r = await res;
  return [r.statusCode, r.json().error?.code, r.json().error?.fields?.[0]];
};
const field = (status: number, code: string, name: string, reason: string) => [
  status,
  code,
  { name, reason },
];
const invalid = (name: string, reason = "invalid") => field(400, "VALIDATION_FAILED", name, reason);
const refused = (name: string, reason: string) => field(422, "RULE_REFUSED", name, reason);
const conflict = (name: string, reason: string) => field(409, "STATE_CONFLICT", name, reason);

async function signedIn(role: string): Promise<Who> {
  const id = await account(testDb, role as Parameters<typeof account>[1]);
  const { v } = await one(
    "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
    [id],
  );
  return { id, cookie: await new SessionStore(redis).create(id, true, v as string) };
}
/** An account with a name, by the owner. */
async function named(role: string, name: string, status = "active"): Promise<string> {
  const id = await account(
    testDb,
    role as Parameters<typeof account>[1],
    status as Parameters<typeof account>[2],
  );
  await q("update core.accounts set full_name = $2 where id = $1", [id, name]);
  return id;
}

const newFile = (body: object = {}, who = hr) =>
  call("POST", "/v1/staff-files", who, {
    full_name: `Personne ${randomUUID().slice(0, 8)}`,
    status: "employee",
    hired_on: "2029-01-01",
    ...body,
  });
const file = async (body: object = {}) => ok(201, "/v1/staff-files", "post", newFile(body));
const patchFile = (id: string, body: object, who = hr) =>
  call("PATCH", `/v1/staff-files/${id}`, who, body);
const newLeave = (staff: string, first: string, last: string, body: object = {}) =>
  call("POST", "/v1/staff-leaves", hr, {
    staff_file_id: staff,
    kind: "paid",
    first_day: first,
    last_day: last,
    ...body,
  });
const leave = async (staff: string, first: string, last: string, body: object = {}) =>
  ok(201, "/v1/staff-leaves", "post", newLeave(staff, first, last, body));
const decide = (id: string, status: string) =>
  call("PATCH", `/v1/staff-leaves/${id}`, hr, { status });
const newShift = (staff: string, started_at: string, ended_at?: string | null) =>
  call("POST", "/v1/staff-shifts", hr, {
    staff_file_id: staff,
    started_at,
    ...(ended_at === undefined ? {} : { ended_at }),
  });
const shift = async (staff: string, started_at: string, ended_at?: string) =>
  ok(201, "/v1/staff-shifts", "post", newShift(staff, started_at, ended_at));
const endShift = (id: string, ended_at: string) =>
  call("PATCH", `/v1/staff-shifts/${id}`, hr, { ended_at });
const removeShift = (id: string) => call("DELETE", `/v1/staff-shifts/${id}`, hr);
const auditOf = async (entityId: string) =>
  (
    await q(
      "select action, actor_role, entity, details from gestion.audit_events where entity_id = $1 order by at, id",
      [entityId],
    )
  ).rows as Json[];
const clear = async () => {
  await q("delete from core.documents where staff_file_id is not null");
  await q("delete from gestion.staff_shifts");
  await q("delete from gestion.staff_leaves");
  await q("delete from gestion.staff_files");
};

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  db = new Db(testDb.url("fastgo_app"), 6);
  workerDb = new Db(testDb.url("fastgo_worker"), 2);
  const now = () => new Date(NOW);
  const deps = { db, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 7), now };
  const scanner = new FakeScanner();
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(
    auth,
    staffFilesOptions({ db, now }),
    invoicesOptions({ db }),
    driverOptions({ ...deps, photos: { files, scanner } }),
    driverApplicationsOptions({ ...deps, altchaHmacKey: "h".repeat(40), files, scanner }),
    documentsOptions({ db, files, scanner, now }),
    merchantsOptions({ db, redis, now }),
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
  hr = await signedIn("hr");
  management = await signedIn("management");
  admin = await signedIn("admin");
}, 240_000);
afterAll(async () => {
  await app?.close();
  redis?.disconnect();
  await db?.close().catch(() => undefined);
  await workerDb?.close().catch(() => undefined);
  await stopRedis?.();
  await testDb?.stop();
});

describe("GES-06 DR36: the HR files", () => {
  it("GES-06: opened with its name tidied; present by the Tunis day; read and changed; the same values write nothing", async () => {
    await clear();
    const made = await file({ full_name: "  Aymen   Ben  Fictif ", job: " Accueil " });
    expect(made).toMatchObject({
      full_name: "Aymen Ben Fictif",
      job: "Accueil",
      account: null,
      status: "employee",
      hired_on: "2029-01-01",
      left_on: null,
      present: true,
    });
    const url = "/v1/staff-files/{id}";
    // today in Tunis is the 11th; in UTC still the 10th
    const gone = await ok(200, url, "patch", patchFile(made.id, { left_on: "2030-03-10" }));
    expect(gone.present).toBe(false);
    const still = await ok(200, url, "patch", patchFile(made.id, { left_on: "2030-03-11" }));
    expect(still.present).toBe(true);
    const before = (await auditOf(made.id)).length;
    await ok(200, url, "patch", patchFile(made.id, { left_on: "2030-03-11", job: "Accueil" }));
    expect((await auditOf(made.id)).length).toBe(before);
    const changed = await ok(
      200,
      url,
      "patch",
      patchFile(made.id, { job: null, left_on: null, status: "independent" }),
    );
    expect(changed).toMatchObject({ job: null, left_on: null, status: "independent" });
    expect((await auditOf(made.id)).at(-1)).toMatchObject({
      action: "staffFile.changed",
      actor_role: "hr",
      entity: "staffFile",
      details: { fields: ["job", "left_on", "status"] },
    });
    const read = await ok(200, url, "get", call("GET", `/v1/staff-files/${made.id}`, management));
    expect(read).toEqual(changed);
    expect((await auditOf(made.id)).at(-1)).toMatchObject({
      action: "staffFile.read",
      actor_role: "management",
      details: {},
    });
  });

  it("DR36: every refusal of a file", async () => {
    await clear();
    const driver = await named("driver", "Sami Compte Fictif");
    const made = await file({ full_name: "Nour Fictive", account_id: driver });
    expect(made.account).toEqual({ id: driver, name: "Sami Compte Fictif", role: "driver" });
    for (const id of [
      randomUUID(),
      await named("individual", "Client Fictif"),
      await named("agent", "Ferme Fictif", "closed"),
    ])
      expect(await refusal(newFile({ account_id: id }))).toEqual(
        refused("account_id", "accountNotFound"),
      );
    expect(await refusal(newFile({ account_id: driver }))).toEqual(
      conflict("account_id", "accountHasFile"),
    );
    expect(await refusal(newFile({ full_name: " nour   FICTIVE " }))).toEqual(
      conflict("full_name", "sameFile"),
    );
    // another first day is another file
    const other = await file({ full_name: "Nour Fictive", hired_on: "2029-02-01" });
    expect(await refusal(patchFile(other.id, { hired_on: "2029-01-01" }))).toEqual(
      conflict("full_name", "sameFile"),
    );
    expect(await refusal(patchFile(other.id, { account_id: driver }))).toEqual(
      conflict("account_id", "accountHasFile"),
    );
    expect(await refusal(patchFile(other.id, { account_id: randomUUID() }))).toEqual(
      refused("account_id", "accountNotFound"),
    );
    expect(await refusal(patchFile(other.id, { left_on: "2029-01-31" }))).toEqual(
      invalid("left_on"),
    );
    // the start date put after the last day the file already has: said on the field that was sent
    const left = await file();
    await patchFile(left.id, { left_on: "2029-03-31" });
    expect(await refusal(patchFile(left.id, { hired_on: "2029-04-01" }))).toEqual(
      invalid("hired_on"),
    );
    expect(
      await refusal(patchFile(left.id, { hired_on: "2029-04-01", left_on: "2029-03-30" })),
    ).toEqual(invalid("left_on"));
    await q("delete from gestion.staff_files where id = $1", [left.id]);
    expect(await refusal(newFile({ full_name: "   " }))).toEqual(invalid("full_name", "minLength"));
    expect(await refusal(newFile({ full_name: "a\u0000b" }))).toEqual(invalid("full_name"));
    expect(await refusal(newFile({ job: "  " }))).toEqual(invalid("job", "minLength"));
    for (const day of ["2030-02-30", "0000-01-01"])
      expect((await newFile({ hired_on: day })).statusCode, day).toBe(400);
    expect((await patchFile(other.id, { full_name: null })).statusCode).toBe(400);
    expect((await patchFile(other.id, {})).statusCode).toBe(400);
    expect((await newFile({ salary: 1 })).statusCode).toBe(400);
    for (const res of [
      patchFile(randomUUID(), { job: "Poste" }),
      call("GET", `/v1/staff-files/${randomUUID()}`, hr),
    ])
      expect((await res).statusCode).toBe(404);
    expect(await count("gestion.staff_files")).toBe(2);
  });

  it("GES-06: the accounts a file can take: active staff and drivers without one, ids, names and roles only", async () => {
    await clear();
    const free = await named("agent", "Zouhair Libre");
    const taken = await named("driver", "Zouhair Pris");
    await named("agent", "Zouhair Ferme", "closed");
    await named("individual", "Zouhair Client");
    await file({ account_id: taken });
    const find = (text: string) =>
      call("GET", `/v1/staff-file-accounts?q=${encodeURIComponent(text)}`, hr);
    const found = await ok(200, "/v1/staff-file-accounts", "get", find("zouhair"));
    expect(found.items).toEqual([{ id: free, name: "Zouhair Libre", role: "agent" }]);
    expect((await find("   ")).json()).toEqual({ items: [] });
    expect((await find("z")).statusCode).toBe(400);
    expect(await refusal(find("a\u0000b"))).toEqual(invalid("q"));
  });

  it("GES-06: the list by name, its pages, the search, present and the leaves waiting", async () => {
    await clear();
    const a = await file({ full_name: "Amel Fictive" });
    const b1 = await file({ full_name: "Badis Fictif", hired_on: "2029-01-01" });
    const b2 = await file({ full_name: "Badis Fictif", hired_on: "2029-05-01" });
    const c = await file({ full_name: "Chaima Fictive" });
    await patchFile(c.id, { left_on: "2030-01-31" });
    await leave(a.id, "2030-04-01", "2030-04-02");
    const gone = await leave(c.id, "2029-04-01", "2029-04-02");
    await leave(b1.id, "2030-04-01", "2030-04-02");
    await decide(gone.id, "approved");
    const list = (query = "") =>
      ok(200, "/v1/staff-files", "get", call("GET", `/v1/staff-files${query}`, management));
    const ids = async (query: string) => ((await list(query)).items as Json[]).map((f) => f.id);
    const [first, second] = [b1.id, b2.id].sort();
    const all = [a.id, first, second, c.id];
    expect(await ids("")).toEqual(all);
    for (const limit of [1, 2, 3]) {
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page: Json = await list(`?limit=${limit}${cursor ? `&cursor=${cursor}` : ""}`);
        expect(page.leaves_requested).toBe(2);
        seen.push(...(page.items as Json[]).map((f) => f.id));
        cursor = page.next_cursor;
      } while (cursor);
      expect(seen, String(limit)).toEqual(all);
    }
    expect(await ids("?present=true")).toEqual([a.id, first, second]);
    expect(await ids("?present=false")).toEqual([c.id]);
    expect(await ids("?q=%20ADIS%20")).toEqual([first, second]);
    expect(await ids("?q=%20%20")).toEqual(all);
    expect(await ids("?q=%25")).toEqual([]);
    for (const [query, name] of [
      ["cursor=nope", "cursor"],
      [`cursor=${Buffer.from(JSON.stringify(["a\u0000", a.id])).toString("base64url")}`, "cursor"],
      ["q=a%00b", "q"],
    ])
      expect(await refusal(call("GET", `/v1/staff-files?${query}`, hr)), query).toEqual(
        invalid(name!),
      );
  });
});

describe("GES-06 DR36: the name search", () => {
  const rows = async (q_: string) =>
    (
      (await ok(
        200,
        "/v1/staff-files",
        "get",
        call("GET", `/v1/staff-files?q=${encodeURIComponent(q_)}`, management),
      )) as Json
    ).items.map((f: Json) => f.full_name) as string[];
  const accounts = async (q_: string) =>
    (
      (await ok(
        200,
        "/v1/staff-file-accounts",
        "get",
        call("GET", `/v1/staff-file-accounts?q=${encodeURIComponent(q_)}`, hr),
      )) as Json
    ).items.map((a: Json) => a.name) as string[];

  it("GES-06: accents, Arabic vowel marks and hamza on alef count for nothing, both ways", async () => {
    await clear();
    const names = ["Hélène Fictive", "Helene Essai", "Élève Fictif", "أَحْمَد تجريبي", "احمد وهمي"];
    for (const full_name of names) {
      await file({ full_name });
      await named("agent", full_name);
    }
    const [helene, plain, eleve, marked, bare] = names;
    for (const find of [rows, accounts]) {
      for (const text of ["Helene", "Hélène", "HÉLÈNE"])
        expect((await find(text)).sort(), text).toEqual([helene, plain].sort());
      expect(await find("ELEVE")).toEqual([eleve]);
      for (const text of ["احمد", "أحمد", "إحمد", "أَحْمَد"])
        expect((await find(text)).sort(), text).toEqual([marked, bare].sort());
      // marks only: not an empty key that matches everyone
      expect(await find("\u064E\u064E")).toEqual([]);
      expect(await find("\u0301\u0301")).toEqual([]);
    }
    // two characters at least, counted without the marks
    expect(await accounts("é\u0301")).toEqual([]);
  });
});

describe("GES-06 DR36: leave", () => {
  it("GES-06: the refusals; adjacent days are free, a shared day is not; a refused or canceled leave frees its days", async () => {
    await clear();
    const f = await file({ hired_on: "2029-01-10" });
    await patchFile(f.id, { left_on: "2030-12-31" });
    const made = await leave(f.id, "2030-05-10", "2030-05-12", { note: "  Deux lignes\nici  " });
    expect(made).toMatchObject({
      staff: { id: f.id, name: f.full_name },
      days: 3,
      note: "Deux lignes\nici",
      status: "requested",
      created_at: new Date(NOW).toISOString(),
      decided_at: null,
      decided_by: null,
    });
    for (const [first, last] of [
      ["2030-05-10", "2030-05-10"],
      ["2030-05-12", "2030-05-20"],
      ["2030-05-01", "2030-05-10"],
      ["2030-05-01", "2030-05-31"],
    ])
      expect(await refusal(newLeave(f.id, first!, last!))).toEqual(
        conflict("first_day", "leaveOverlap"),
      );
    await leave(f.id, "2030-05-09", "2030-05-09");
    await leave(f.id, "2030-05-13", "2030-05-13");
    expect(await refusal(newLeave(f.id, "2029-01-09", "2029-01-10"))).toEqual(
      refused("first_day", "outsideEmployment"),
    );
    expect(await refusal(newLeave(f.id, "2030-12-31", "2031-01-01"))).toEqual(
      refused("last_day", "outsideEmployment"),
    );
    await leave(f.id, "2029-01-10", "2029-01-10");
    await leave(f.id, "2030-12-31", "2030-12-31");
    expect(await refusal(newLeave(randomUUID(), "2030-06-01", "2030-06-01"))).toEqual(
      refused("staff_file_id", "staffNotFound"),
    );
    expect(await refusal(newLeave(f.id, "2030-06-02", "2030-06-01"))).toEqual(invalid("last_day"));
    // 366 days both ends counted, and no more
    const long = await file();
    expect(await refusal(newLeave(long.id, "2029-01-01", "2030-01-02"))).toEqual(
      invalid("last_day"),
    );
    expect((await leave(long.id, "2029-01-01", "2030-01-01")).days).toBe(366);
    expect(await refusal(newLeave(f.id, "2030-06-01", "2030-06-01", { note: "  " }))).toEqual(
      invalid("note", "minLength"),
    );
    expect(await refusal(newLeave(f.id, "2030-06-01", "2030-06-01", { note: "a\u0000" }))).toEqual(
      invalid("note"),
    );
    for (const body of [{ kind: "maternity" }, { first_day: "2030-02-30" }, { days: 2 }])
      expect((await newLeave(f.id, "2030-06-01", "2030-06-01", body)).statusCode).toBe(400);
    for (const status of ["refused", "canceled"]) {
      const one_ = await leave(f.id, "2030-07-01", "2030-07-02");
      expect((await decide(one_.id, status)).statusCode).toBe(200);
      const again = await leave(f.id, "2030-07-01", "2030-07-02");
      await decide(again.id, "canceled");
    }
  });

  it("GES-06: the moves, the replay by state, and the list", async () => {
    await clear();
    const f = await file();
    const other = await file();
    const a = await leave(f.id, "2030-04-01", "2030-04-02");
    const url = "/v1/staff-leaves/{id}";
    const approved = await ok(200, url, "patch", decide(a.id, "approved"));
    expect(approved).toMatchObject({
      status: "approved",
      decided_at: new Date(NOW).toISOString(),
      decided_by: { id: hr.id },
    });
    const before = (await auditOf(f.id)).length;
    expect(await ok(200, url, "patch", decide(a.id, "approved"))).toEqual(approved);
    expect((await auditOf(f.id)).length).toBe(before);
    expect(await refusal(decide(a.id, "refused"))).toEqual(conflict("status", "alreadyDecided"));
    await ok(200, url, "patch", decide(a.id, "canceled"));
    await ok(200, url, "patch", decide(a.id, "canceled"));
    for (const status of ["approved", "refused"])
      expect(await refusal(decide(a.id, status))).toEqual(conflict("status", "alreadyDecided"));
    const b = await leave(f.id, "2030-05-01", "2030-05-02");
    await decide(b.id, "refused");
    for (const status of ["approved", "canceled"])
      expect(await refusal(decide(b.id, status))).toEqual(conflict("status", "alreadyDecided"));
    expect((await decide(randomUUID(), "approved")).statusCode).toBe(404);
    expect((await decide(b.id, "requested")).statusCode).toBe(400);

    const c = await leave(other.id, "2030-05-01", "2030-05-02");
    const d = await leave(f.id, "2030-06-01", "2030-06-02");
    const list = (query = "") =>
      ok(200, "/v1/staff-leaves", "get", call("GET", `/v1/staff-leaves${query}`, management));
    const ids = async (query: string) => ((await list(query)).items as Json[]).map((l) => l.id);
    const all = [d.id, ...[b.id, c.id].sort(), a.id];
    expect(await ids("")).toEqual(all);
    for (const limit of [1, 2, 3]) {
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page: Json = await list(`?limit=${limit}${cursor ? `&cursor=${cursor}` : ""}`);
        seen.push(...(page.items as Json[]).map((l) => l.id));
        cursor = page.next_cursor;
      } while (cursor);
      expect(seen, String(limit)).toEqual(all);
    }
    expect(await ids("?status=requested")).toEqual([d.id, c.id]);
    expect(await ids("?status=refused&status=canceled")).toEqual([b.id, a.id]);
    expect(await ids(`?staff_file_id=${other.id}`)).toEqual([c.id]);
    expect(await ids(`?staff_file_id=${randomUUID()}`)).toEqual([]);
    expect(await refusal(call("GET", "/v1/staff-leaves?cursor=nope", management))).toEqual(
      invalid("cursor"),
    );
  });
});

describe("GES-06 DR36: clocking and hours", () => {
  it("GES-06: the refusals of a shift; adjacent minutes are free; an open shift runs with no end", async () => {
    await clear();
    const f = await file({ hired_on: "2030-02-01" });
    await patchFile(f.id, { left_on: "2030-03-09" });
    const s = await shift(f.id, "2030-02-05T08:00:00Z", "2030-02-05T12:00:00Z");
    expect(s).toMatchObject({
      work_day: "2030-02-05",
      started_at: "2030-02-05T08:00:00.000Z",
      ended_at: "2030-02-05T12:00:00.000Z",
      minutes: 240,
    });
    for (const [start, end] of [
      ["2030-02-05T08:00:00Z", "2030-02-05T12:00:00Z"],
      ["2030-02-05T11:59:00Z", "2030-02-05T13:00:00Z"],
      ["2030-02-05T07:00:00Z", "2030-02-05T08:01:00Z"],
    ])
      expect(await refusal(newShift(f.id, start!, end))).toEqual(
        conflict("started_at", "shiftOverlap"),
      );
    await shift(f.id, "2030-02-05T12:00:00Z", "2030-02-05T13:00:00Z");
    // an offset is the same instant
    const before = await shift(f.id, "2030-02-05T08:00:00+01:00", "2030-02-05T09:00:00+01:00");
    expect(before.started_at).toBe("2030-02-05T07:00:00.000Z");
    for (const [start, end, name] of [
      ["2030-02-06T08:00:30Z", "2030-02-06T12:00:00Z", "started_at"],
      ["2030-02-06T08:00:00.001Z", "2030-02-06T12:00:00Z", "started_at"],
      ["2030-02-06T08:00:00Z", "2030-02-06T12:00:01Z", "ended_at"],
      ["2030-02-06T08:00:00Z", "2030-02-06T08:00:00Z", "ended_at"],
      ["2030-02-06T08:00:00Z", "2030-02-06T07:00:00Z", "ended_at"],
      ["0000-01-01T08:00:00Z", "2030-02-06T07:00:00Z", "started_at"],
      ["9999-12-31T23:00:00-05:00", "2030-02-06T07:00:00Z", "started_at"],
    ])
      expect(await refusal(newShift(f.id, start!, end)), start).toEqual(invalid(name!));
    // the API's clock is 2030-03-10T23:30Z; `now` is a file with no last day
    const now = await file();
    expect(await refusal(newShift(now.id, "2030-03-10T23:31:00Z"))).toEqual(
      refused("started_at", "future"),
    );
    expect(await refusal(newShift(now.id, "2030-03-09T22:00:00Z", "2030-03-10T23:31:00Z"))).toEqual(
      refused("ended_at", "future"),
    );
    expect(await refusal(newShift(f.id, "2030-02-07T08:00:00Z", "2030-02-08T08:01:00Z"))).toEqual(
      refused("ended_at", "tooLong"),
    );
    await shift(f.id, "2030-02-07T08:00:00Z", "2030-02-08T08:00:00Z");
    // 00:00 in Tunis on 10 March, the day after the last day; 23:59 on 31 January, the day before the first
    for (const start of ["2030-03-09T23:00:00Z", "2030-01-31T22:59:00Z"])
      expect(await refusal(newShift(f.id, start))).toEqual(
        refused("started_at", "outsideEmployment"),
      );
    expect(await refusal(newShift(randomUUID(), "2030-02-09T08:00:00Z"))).toEqual(
      refused("staff_file_id", "staffNotFound"),
    );
    const open = await shift(f.id, "2030-03-01T08:00:00Z");
    expect(open).toMatchObject({ ended_at: null, minutes: null });
    for (const [start, end] of [
      ["2030-03-02T08:00:00Z", "2030-03-02T09:00:00Z"],
      ["2030-03-01T07:00:00Z", "2030-03-01T08:01:00Z"],
    ])
      expect(await refusal(newShift(f.id, start!, end))).toEqual(
        conflict("started_at", "shiftOverlap"),
      );
    await shift(f.id, "2030-03-01T07:00:00Z", "2030-03-01T08:00:00Z");
  });

  it("GES-06: only the end of an open shift is set; removing is soft and sent twice writes once", async () => {
    await clear();
    const f = await file();
    const open = await shift(f.id, "2030-02-05T08:00:00Z");
    const url = "/v1/staff-shifts/{id}";
    expect(await refusal(endShift(open.id, "2030-02-05T08:00:00Z"))).toEqual(invalid("ended_at"));
    expect(await refusal(endShift(open.id, "2030-02-05T10:00:30Z"))).toEqual(invalid("ended_at"));
    expect(await refusal(endShift(open.id, "2030-02-06T08:01:00Z"))).toEqual(
      refused("ended_at", "tooLong"),
    );
    const lateFile = await file();
    const late = await shift(lateFile.id, "2030-03-10T23:00:00Z");
    expect(await refusal(endShift(late.id, "2030-03-10T23:31:00Z"))).toEqual(
      refused("ended_at", "future"),
    );
    await removeShift(late.id);
    const ended = await ok(200, url, "patch", endShift(open.id, "2030-02-05T12:00:00Z"));
    expect(ended.minutes).toBe(240);
    const before = (await auditOf(f.id)).length;
    expect(await ok(200, url, "patch", endShift(open.id, "2030-02-05T12:00:00Z"))).toEqual(ended);
    expect((await auditOf(f.id)).length).toBe(before);
    expect(await refusal(endShift(open.id, "2030-02-05T13:00:00Z"))).toEqual(
      conflict("ended_at", "alreadyEnded"),
    );
    // an open shift put before another: ending it past the other's start overlaps
    await shift(f.id, "2030-02-10T08:00:00Z", "2030-02-10T09:00:00Z");
    const earlier = (
      await one(
        `insert into gestion.staff_shifts (staff_file_id, started_at, created_at, created_by)
         values ($1, '2030-02-10T06:00:00Z', now(), $2) returning id`,
        [f.id, hr.id],
      )
    ).id as string;
    expect(await refusal(endShift(earlier, "2030-02-10T08:01:00Z"))).toEqual(
      conflict("ended_at", "shiftOverlap"),
    );
    expect((await endShift(earlier, "2030-02-10T08:00:00Z")).statusCode).toBe(200);

    expect((await removeShift(ended.id)).statusCode).toBe(204);
    const once = (await auditOf(f.id)).length;
    expect((await removeShift(ended.id)).statusCode).toBe(204);
    expect((await auditOf(f.id)).length).toBe(once);
    expect((await removeShift(randomUUID())).statusCode).toBe(404);
    expect((await endShift(ended.id, "2030-02-05T12:00:00Z")).statusCode).toBe(404);
    expect((await endShift(randomUUID(), "2030-02-05T12:00:00Z")).statusCode).toBe(404);
    // the row stays, so that pay can be explained; its time is free again
    expect(
      await count("gestion.staff_shifts where id = $1 and removed_at is not null", [ended.id]),
    ).toBe(1);
    await shift(f.id, "2030-02-05T08:00:00Z", "2030-02-05T12:00:00Z");
  });

  it("GES-06: a night shift counts on the Tunis day it starts; the hours are the sum of the shifts", async () => {
    await clear();
    const f = await file({ full_name: "Amel Heures" });
    const g = await file({ full_name: "Badis Heures" });
    // 23:00 on 31 January in Tunis to 05:00 on 1 February
    const night = await shift(f.id, "2030-01-31T22:00:00Z", "2030-02-01T04:00:00Z");
    expect(night.work_day).toBe("2030-01-31");
    // 00:30 on 1 February in Tunis, still January in UTC
    const early = await shift(g.id, "2030-01-31T23:30:00Z", "2030-02-01T00:30:00Z");
    expect(early.work_day).toBe("2030-02-01");
    const morning = await shift(f.id, "2030-01-15T08:00:00Z", "2030-01-15T12:00:00Z");
    const noon = await shift(f.id, "2030-01-15T13:00:00Z", "2030-01-15T17:07:00Z");
    await shift(f.id, "2030-02-02T08:00:00Z");
    const removed = await shift(f.id, "2030-01-10T08:00:00Z", "2030-01-10T09:00:00Z");
    await removeShift(removed.id);
    const hours = (from: string, to: string) =>
      ok(
        200,
        "/v1/staff-hours",
        "get",
        call("GET", `/v1/staff-hours?from=${from}&to=${to}`, management),
      );
    const january = await hours("2030-01-01", "2030-01-31");
    expect(january.items).toEqual([
      {
        staff: { id: f.id, name: "Amel Heures" },
        minutes: night.minutes + morning.minutes + noon.minutes,
        days: 2,
        open: 0,
      },
    ]);
    // the open shift is counted apart, in neither minutes nor days
    expect((await hours("2030-02-02", "2030-02-02")).items).toEqual([
      { staff: { id: f.id, name: "Amel Heures" }, minutes: 0, days: 0, open: 1 },
    ]);
    expect((await hours("2030-02-01", "2030-02-01")).items).toEqual([
      { staff: { id: g.id, name: "Badis Heures" }, minutes: 60, days: 1, open: 0 },
    ]);
    const list = (query: string) =>
      ok(200, "/v1/staff-shifts", "get", call("GET", `/v1/staff-shifts?${query}`, management));
    const period = "from=2030-01-01&to=2030-02-02";
    const all = (await list(period)).items as Json[];
    expect(all).toHaveLength(5);
    expect(all.map((s) => s.started_at)).toEqual(
      all
        .map((s) => s.started_at)
        .sort()
        .reverse(),
    );
    for (const limit of [1, 2]) {
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page: Json = await list(
          `${period}&limit=${limit}${cursor ? `&cursor=${cursor}` : ""}`,
        );
        seen.push(...(page.items as Json[]).map((s) => s.id));
        cursor = page.next_cursor;
      } while (cursor);
      expect(seen).toEqual(all.map((s) => s.id));
    }
    expect((await list(`${period}&staff_file_id=${g.id}`)).items).toHaveLength(1);
    expect((await list(`${period}&staff_file_id=${randomUUID()}`)).items).toEqual([]);
    for (const path of ["staff-hours", "staff-shifts"]) {
      for (const [query, name] of [
        ["from=2030-02-01&to=2030-01-31", "to"],
        ["from=2029-01-01&to=2030-01-02", "to"],
        ["from=0000-01-01&to=0000-01-02", "from"],
      ])
        expect(await refusal(call("GET", `/v1/${path}?${query}`, hr)), query).toEqual(
          invalid(name!),
        );
      expect((await call("GET", `/v1/${path}?from=2029-01-01&to=2030-01-01`, hr)).statusCode).toBe(
        200,
      );
      expect((await call("GET", `/v1/${path}?from=2029-01-01`, hr)).statusCode).toBe(400);
    }
    const bad = Buffer.from(JSON.stringify(["2030-02-30T00:00:00Z", f.id])).toString("base64url");
    expect(await refusal(call("GET", `/v1/staff-shifts?${period}&cursor=${bad}`, hr))).toEqual(
      invalid("cursor"),
    );
  });

  it("GES-06: `open` keeps the clockings with no end, false those ended; absent, all of them", async () => {
    await clear();
    const f = await file();
    const g = await file();
    const done = await shift(f.id, "2029-06-03T08:00:00Z", "2029-06-03T12:00:00Z");
    const forgotten = await shift(f.id, "2029-06-10T08:00:00Z");
    const other = await shift(g.id, "2029-06-11T08:00:00Z");
    const removed = await shift((await file()).id, "2029-06-12T08:00:00Z");
    await removeShift(removed.id);
    const ids = async (query: string) =>
      (
        (
          await ok(
            200,
            "/v1/staff-shifts",
            "get",
            call("GET", `/v1/staff-shifts?from=2029-06-01&to=2029-06-30${query}`, management),
          )
        ).items as Json[]
      ).map((s) => s.id);
    expect(await ids("&open=true")).toEqual([other.id, forgotten.id]);
    expect(await ids("&open=false")).toEqual([done.id]);
    expect(await ids("")).toEqual([other.id, forgotten.id, done.id]);
    expect(await ids(`&open=true&staff_file_id=${f.id}`)).toEqual([forgotten.id]);
    expect(await ids("&open=true&limit=1")).toEqual([other.id]);
    expect(
      (await call("GET", "/v1/staff-shifts?from=2029-06-01&to=2029-06-30&open=1x", hr)).statusCode,
    ).toBe(400);
  });

  it("GES-06: the employment dates cannot leave out a live leave or shift; canceled, refused and removed ones do not count", async () => {
    await clear();
    const f = await file();
    const early = await leave(f.id, "2029-02-01", "2029-02-02");
    const worked = await shift(f.id, "2029-06-03T08:00:00Z", "2029-06-03T12:00:00Z");
    const late = await leave(f.id, "2029-09-01", "2029-09-05");
    await decide(late.id, "approved");
    expect(await refusal(patchFile(f.id, { hired_on: "2029-02-02" }))).toEqual(
      conflict("hired_on", "entriesOutside"),
    );
    expect(await refusal(patchFile(f.id, { left_on: "2029-09-04" }))).toEqual(
      conflict("left_on", "entriesOutside"),
    );
    await patchFile(f.id, { hired_on: "2029-02-01", left_on: "2029-09-05" });
    await decide(early.id, "refused");
    await decide(late.id, "canceled");
    expect(await refusal(patchFile(f.id, { hired_on: "2029-06-04" }))).toEqual(
      conflict("hired_on", "entriesOutside"),
    );
    expect(await refusal(patchFile(f.id, { left_on: "2029-06-02" }))).toEqual(
      conflict("left_on", "entriesOutside"),
    );
    await removeShift(worked.id);
    const moved = await patchFile(f.id, { hired_on: "2029-10-01", left_on: "2029-10-01" });
    expect(moved.statusCode).toBe(200);
  });

  it("GES-06: of two overlapping adds sent at once, one wins", async () => {
    await clear();
    const f = await file();
    for (let i = 1; i <= 5; i += 1) {
      const day = `2030-01-0${i}`;
      const shifts = await Promise.all([
        newShift(f.id, `${day}T08:00:00Z`, `${day}T12:00:00Z`),
        newShift(f.id, `${day}T09:00:00Z`, `${day}T13:00:00Z`),
      ]);
      expect(shifts.map((r) => r.statusCode).sort(), day).toEqual([201, 409]);
      const leaves = await Promise.all([newLeave(f.id, day, day), newLeave(f.id, day, day)]);
      expect(leaves.map((r) => r.statusCode).sort(), day).toEqual([201, 409]);
    }
  });
});

describe("GES-06 DR36: the cursors", () => {
  it("GES-06: only the exact form the API writes is taken; anything else is 400 on cursor", async () => {
    await clear();
    const f = await file({ full_name: "Amel Curseur" });
    const enc = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const shifts = "/v1/staff-shifts?from=2030-01-01&to=2030-01-31";
    for (const [url, keys] of [
      [
        shifts,
        [
          "2030-01-05T08:00:00+20:00",
          "2030-01-05T08:00:00+01:00",
          "2030-01-05T08:00:00Z",
          "2030-01-05 08:00:00.000Z",
          "2030-02-30T08:00:00.000Z",
          "0000-01-05T08:00:00.000Z",
        ],
      ],
      ["/v1/staff-leaves?", ["0000-01-01", "2030-02-30", "2030-1-05", " 2030-01-05"]],
      ["/v1/staff-files?", ["", " Amel", "Amel  Curseur", "Amel\tCurseur", "a".repeat(121)]],
    ] as const) {
      for (const key of keys)
        expect(await refusal(call("GET", `${url}&cursor=${enc([key, f.id])}`, hr)), key).toEqual(
          invalid("cursor"),
        );
    }
    // the same pair written another way is not the API's cursor either
    const at = "2030-01-05T08:00:00.000Z";
    for (const cursor of [
      enc([at, f.id.toUpperCase()]),
      Buffer.from(`[ "${at}", "${f.id}" ]`).toString("base64url"),
      `${enc([at, f.id])}==`,
    ])
      expect(await refusal(call("GET", `${shifts}&cursor=${cursor}`, hr)), cursor).toEqual(
        invalid("cursor"),
      );
    expect((await call("GET", `${shifts}&cursor=${enc([at, f.id])}`, hr)).statusCode).toBe(200);
  });
});

describe("GES-06 DR36: who, and what is written down", () => {
  it("DR36: the app login cannot read the tables, and the definers read the stored role", async () => {
    for (const table of ["staff_files", "staff_leaves", "staff_shifts"])
      await expect(
        db.withActor({ userId: hr.id, accountId: hr.id, role: "hr" }, (tx) =>
          tx.execute(sql.raw(`select 1 from gestion.${table}`)),
        ),
      ).rejects.toThrow();
    // a session that claims hr for an account stored as admin
    for (const call_ of [
      sql`select * from gestion.staff_file_rows(null, null, null, null, null, 10, now())`,
      sql`select * from gestion.staff_hours('2030-01-01', '2030-01-31')`,
      sql`select gestion.staff_leaves_requested()`,
    ])
      await expect(
        db.withActor({ userId: admin.id, accountId: admin.id, role: "hr" }, (tx) =>
          tx.execute(call_),
        ),
      ).rejects.toThrow();
  });

  it("DR36: the audit log holds ids and field names only, never a name, a job, a note, a kind or a day", async () => {
    await clear();
    const made = await file({
      full_name: "Secretine Introuvable",
      job: "Poste Confidentiel",
      hired_on: "2028-11-17",
    });
    await patchFile(made.id, { full_name: "Secretine Changee", left_on: "2030-12-19" });
    const l = await leave(made.id, "2029-07-13", "2029-07-14", {
      kind: "sick",
      note: "Motif tres prive",
    });
    await decide(l.id, "approved");
    const s = await shift(made.id, "2029-08-21T06:47:00Z");
    await endShift(s.id, "2029-08-21T11:13:00Z");
    await removeShift(s.id);
    await call("GET", `/v1/staff-files/${made.id}`, hr);
    await call("GET", "/v1/staff-leaves", hr);
    await call("GET", `/v1/staff-leaves?cursor=${"x"}`, hr);
    await call("GET", "/v1/staff-shifts?from=2029-08-01&to=2029-08-31", hr);
    await call("GET", "/v1/staff-hours?from=2029-08-01&to=2029-08-31", hr);
    expect(await auditOf(made.id)).toMatchObject([
      { action: "staffFile.created", details: {} },
      { action: "staffFile.changed", details: { fields: ["full_name", "left_on"] } },
      { action: "staffLeave.added", details: { leave_id: l.id } },
      { action: "staffLeave.decided", details: { leave_id: l.id } },
      { action: "staffShift.added", details: { shift_id: s.id } },
      { action: "staffShift.ended", details: { shift_id: s.id } },
      { action: "staffShift.removed", details: { shift_id: s.id } },
      { action: "staffFile.read", details: {} },
    ]);
    const lists = (
      await q(
        `select action, entity, entity_id, details from gestion.audit_events
          where action in ('staffLeaves.read', 'staffShifts.read', 'staffHours.read') and actor_id = $1 order by at desc limit 3`,
        [hr.id],
      )
    ).rows.reverse();
    const period = { from: "2029-08-01", to: "2029-08-31" };
    expect(lists).toEqual([
      {
        action: "staffLeaves.read",
        entity: "staffFile",
        entity_id: "all",
        details: { staff_file_id: null },
      },
      {
        action: "staffShifts.read",
        entity: "staffFile",
        entity_id: "all",
        details: { staff_file_id: null, ...period },
      },
      { action: "staffHours.read", entity: "staffFile", entity_id: "all", details: period },
    ]);
    const log = (
      await q(
        "select concat_ws(' ', action, entity, entity_id, details::text) as t from gestion.audit_events",
      )
    ).rows
      .map((r) => r.t as string)
      .join("\n");
    for (const value of [
      "Secretine",
      "Poste Confidentiel",
      "Motif tres prive",
      '"sick"',
      '"approved"',
      "2028-11-17",
      "2030-12-19",
      "2029-07-13",
      "2029-07-14",
      "2029-08-21",
    ])
      expect(log, value).not.toContain(value);
  });

  it("DR36: the first page of the files is written down, never the search or whether there was one", async () => {
    await clear();
    await file({ full_name: "Amel Recherchee" });
    await file({ full_name: "Badis Autre" });
    const rows = async () =>
      (
        await q(
          "select actor_id, actor_role, entity, entity_id, details from gestion.audit_events where action = 'staffFiles.read' order by at",
        )
      ).rows as Json[];
    const before = (await rows()).length;
    const first = await ok(
      200,
      "/v1/staff-files",
      "get",
      call("GET", "/v1/staff-files?q=recherchee&limit=1&present=true", management),
    );
    const all = await ok(200, "/v1/staff-files", "get", call("GET", "/v1/staff-files?limit=1", hr));
    await ok(
      200,
      "/v1/staff-files",
      "get",
      call("GET", `/v1/staff-files?limit=1&cursor=${all.next_cursor}`, hr),
    );
    expect(first.items).toHaveLength(1);
    const written = (await rows()).slice(before);
    const row = { entity: "staffFile", entity_id: "all", details: {} };
    expect(written).toEqual([
      { actor_id: management.id, actor_role: "management", ...row },
      { actor_id: hr.id, actor_role: "hr", ...row },
    ]);
  });

  it("DR36: admin, operations and logistics get 403 and see no staff document; hr adds, reads and removes; management only reads", async () => {
    await clear();
    const f = await file({ full_name: "Dossier Fictif" });
    const upload = (who: Who, extra: Record<string, string> = {}) => {
      const form = multipartForm({ kind: "staff_document", link_id: f.id, ...extra }, [
        { filename: "piece.pdf", type: "application/pdf", bytes: SAMPLES["application/pdf"] },
      ]);
      return app.inject({
        method: "POST",
        url: "/v1/documents",
        payload: form.payload,
        remoteAddress: "10.36.200.1",
        headers: {
          origin: ORIGIN,
          cookie: `session=${who.cookie}`,
          "idempotency-key": randomUUID(),
          ...form.headers,
        },
      }) as unknown as Promise<Res>;
    };
    const links = (who: Who) =>
      call("GET", "/v1/document-links?kind=staff_document&q=dossier", who);
    const doc = await ok(201, "/v1/documents", "post", upload(hr, { expires_on: "2031-01-01" }));
    expect(doc.link).toEqual({ type: "staff", id: f.id, label: "Dossier Fictif" });
    expect((await links(hr)).json()).toEqual({ items: [{ id: f.id, label: "Dossier Fictif" }] });
    const listOf = async (who: Who) =>
      (await ok(
        200,
        "/v1/documents",
        "get",
        call("GET", `/v1/documents?link_type=staff&link_id=${f.id}`, who),
      )) as Json;
    for (const who of [hr, management])
      expect(((await listOf(who)).items as Json[]).map((d) => d.id)).toEqual([doc.id]);
    const fileUrl = `/v1/documents/upload/${doc.id}/file`;
    expect((await call("GET", fileUrl, management)).statusCode).toBe(200);
    for (const res of [upload(management), links(management)])
      expect((await res).statusCode).toBe(403);
    expect((await call("DELETE", `/v1/documents/${doc.id}`, management)).statusCode).toBe(403);
    for (const role of ["admin", "operations", "logistics"]) {
      const who = await signedIn(role);
      for (const url of [
        "/v1/staff-files",
        `/v1/staff-files/${f.id}`,
        "/v1/staff-leaves",
        "/v1/staff-shifts?from=2030-01-01&to=2030-01-31",
        "/v1/staff-hours?from=2030-01-01&to=2030-01-31",
        "/v1/staff-file-accounts?q=dossier",
      ])
        expect((await call("GET", url, who)).statusCode, `${role} ${url}`).toBe(403);
      expect((await newFile({}, who)).statusCode, role).toBe(403);
      expect((await listOf(who)).items, role).toEqual([]);
      expect((await call("GET", fileUrl, who)).statusCode, role).toBe(404);
      expect((await upload(who)).statusCode, role).toBe(403);
      expect((await links(who)).statusCode, role).toBe(403);
    }
    expect((await call("DELETE", `/v1/documents/${doc.id}`, admin)).statusCode).toBe(404);
    expect((await call("DELETE", `/v1/documents/${doc.id}`, hr)).statusCode).toBe(204);
    expect((await listOf(hr)).items).toEqual([]);
  });

  it("DR36: a staff document is erased by its own period, asked and approved, and not while it is null", async () => {
    await clear();
    const f = await file();
    const id = (
      await one(
        `with f as (
           insert into core.files (storage_key, mime_type, size_bytes, sha256, scanned_at, file_name)
           values ('document/' || gen_random_uuid(), 'application/pdf', 10, repeat('a', 64), now(), 'piece.pdf') returning id)
         insert into core.documents (kind, staff_file_id, file_id, created_by, created_at)
         select 'staff_document', $1, f.id, $2, now() - interval '3 years' from f returning id`,
        [f.id, hr.id],
      )
    ).id as string;
    const kept = () => count("core.documents where id = $1", [id]);
    await q(
      "update core.pricing_settings set document_driver_months = 1, document_staff_months = null",
    );
    await runProofFileErasure(workerDb, files);
    expect(await kept()).toBe(1);
    await q("update core.pricing_settings set document_driver_months = null");
    const asked = await call(
      "POST",
      "/v1/setting-changes",
      admin,
      { setting: "document_staff_months", value: 12 },
      { "idempotency-key": randomUUID() },
    );
    expect(asked.statusCode, asked.rawPayload.toString()).toBe(201);
    const approved = await call(
      "POST",
      `/v1/setting-changes/${asked.json().id}/approve`,
      management,
      undefined,
      { "idempotency-key": randomUUID() },
    );
    expect(approved.statusCode, approved.rawPayload.toString()).toBe(200);
    await runProofFileErasure(workerDb, files);
    expect(await kept()).toBe(0);
  });
});
