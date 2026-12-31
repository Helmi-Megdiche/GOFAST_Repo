import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { runAuditSeal } from "../audit/seal.ts";
import { auditOptions } from "../audit/wiring.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { account } from "./cash-seed.ts";
import { codMerchant } from "./cod-seed.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// ADM1 (R805, T49, DR35): the audit log, its fingerprints and its chain, against a real database and Redis. Fake data.

const ORIGIN = "https://gofast.example";

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let workerDb: Db;
let app: NestFastifyApplication;
let adminCookie: string;
let adminId: string;
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);

async function signIn(id: string, role: string): Promise<string> {
  const validFrom = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0].v as string;
  return new SessionStore(redis).create(id, role !== "merchant", validFrom);
}

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 8);
  workerDb = new Db(testDb.url("fastgo_worker"), 4);
  const deps = { db: appDb, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(auth, auditOptions({ db: appDb }));
  app = await createApp(
    { trustProxy: false },
    {
      ...auth,
      controllers: merged.controllers,
      providers: merged.providers,
      idempotency: new DbIdempotencyStore(appDb),
    },
  );
  adminId = await account(testDb, "admin");
  adminCookie = await signIn(adminId, "admin");
}, 240_000);
afterAll(async () => {
  await app?.close();
  await appDb?.close();
  await workerDb?.close();
  redis?.disconnect();
  await stopRedis?.();
});

type Entry = {
  at?: string;
  actorId?: string | null;
  actorRole?: string | null;
  action?: string;
  entity?: string;
  entityId?: string | null;
  details?: object;
  requestId?: string | null;
};
const insert = async (e: Entry = {}, client: pg.Client = testDb.superClient): Promise<string> =>
  (
    await client.query(
      `insert into gestion.audit_events (at, actor_id, actor_role, action, entity, entity_id, details, request_id)
       values (coalesce($1::timestamptz, now()), $2, $3, $4, $5, $6, $7, $8) returning id`,
      [
        e.at ?? null,
        e.actorId ?? null,
        e.actorRole ?? null,
        e.action ?? "test.action",
        e.entity ?? "test",
        e.entityId === undefined ? "1" : e.entityId,
        JSON.stringify(e.details ?? {}),
        e.requestId ?? null,
      ],
    )
  ).rows[0].id as string;

const connect = async (login: "postgres" | "fastgo_app" | "fastgo_worker") => {
  const c = new pg.Client({ connectionString: testDb.url(login) });
  await c.connect();
  return c;
};

const seals = async () =>
  (
    await q(
      "select seq::int as seq, event_id, fingerprint, chain from gestion.audit_seals order by seq",
    )
  ).rows as { seq: number; event_id: string; fingerprint: string; chain: string }[];

type Integrity = {
  events: number;
  sealed: number;
  waiting: number;
  altered: number;
  missing: number;
  broken_links: number;
  first_kind: string | null;
  first_event_id: string | null;
  first_link: number | null;
};
const integrity = async (client: pg.Client = testDb.superClient): Promise<Integrity> => {
  const r = (await client.query("select * from gestion.audit_integrity()")).rows[0];
  return {
    events: Number(r.events),
    sealed: Number(r.sealed),
    waiting: Number(r.waiting),
    altered: Number(r.altered),
    missing: Number(r.missing),
    broken_links: Number(r.broken_links),
    first_kind: r.first_kind,
    first_event_id: r.first_event_id,
    first_link: r.first_link === null ? null : Number(r.first_link),
  };
};

/**
 * What a person with the superuser can do to the database, then what the check says; rolled back. `replica` also skips the triggers
 * and the foreign keys.
 */
async function tampered(change: () => Promise<unknown>): Promise<Integrity> {
  await q("begin");
  try {
    await q("set local session_replication_role = replica");
    await change();
    return await integrity();
  } finally {
    await q("rollback");
  }
}
const problems = (i: Integrity) => ({
  altered: i.altered,
  missing: i.missing,
  broken_links: i.broken_links,
});
const CLEAN = { altered: 0, missing: 0, broken_links: 0 };

describe("T49 the fingerprint", () => {
  it("T49 R805 RV-23: a NULL and an empty text give different fingerprints, for every nullable column", async () => {
    const fp = async (role: string | null, entityId: string | null, requestId: string | null) =>
      (
        await q(
          `select gestion.audit_fingerprint('00000000-0000-4000-8000-000000000001', '2026-01-01T00:00:00Z', null, $1, 'a', 'e', $2, '{}', $3) as f`,
          [role, entityId, requestId],
        )
      ).rows[0].f as string;
    const base = await fp(null, null, null);
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    const others = [await fp("", null, null), await fp(null, "", null), await fp(null, null, "")];
    expect(new Set([base, ...others]).size).toBe(4);
  });

  it("T49 R805: it does not depend on the time zone or the date style of the session", async () => {
    const id = await insert({ at: "2026-02-01T10:00:00.123456Z" });
    const read = async () =>
      (
        await q(
          `select gestion.audit_fingerprint(id, at, actor_id, actor_role, action, entity, entity_id, details, request_id) as f
             from gestion.audit_events where id = $1`,
          [id],
        )
      ).rows[0].f;
    const before = await read();
    await q("set timezone = 'Asia/Tokyo'");
    await q("set datestyle = 'SQL, DMY'");
    try {
      expect(await read()).toBe(before);
    } finally {
      await q("reset timezone");
      await q("reset datestyle");
    }
  });

  it("T49 R805: what the caller sends as fingerprint is overwritten, for the app and the worker", async () => {
    for (const login of ["fastgo_app", "fastgo_worker"] as const) {
      const c = await connect(login);
      try {
        await c.query(
          `insert into gestion.audit_events (action, entity, entity_id, fingerprint) values ('forged', 'fp', $1, 'mine')`,
          [login],
        );
      } finally {
        await c.end();
      }
    }
    const r = await q(
      `select fingerprint = gestion.audit_fingerprint(id, at, actor_id, actor_role, action, entity, entity_id, details, request_id) as ok
         from gestion.audit_events where entity = 'fp'`,
    );
    expect(r.rows).toEqual([{ ok: true }, { ok: true }]);
  });
});

describe("T49 the chain", () => {
  it("T49 R805: two sealers at the same time give no gap and no duplicate: the second waits for the first", async () => {
    for (let i = 0; i < 5; i++) await insert({ entity: "race" });
    const a = await connect("fastgo_worker");
    const b = await connect("fastgo_worker");
    try {
      await a.query("begin");
      expect((await a.query("select * from gestion.seal_audit_events(3)")).rows).toHaveLength(1);
      const second = b.query("select * from gestion.seal_audit_events(1000)");
      let done = false;
      void second.then(() => (done = true));
      await new Promise((r) => setTimeout(r, 300));
      expect(done).toBe(false);
      await a.query("commit");
      expect((await second).rows).toHaveLength(1);
    } finally {
      await a.end();
      await b.end();
    }
    const all = await seals();
    const events = (await q("select count(*)::int as n from gestion.audit_events")).rows[0].n;
    expect(all.map((s) => s.seq)).toEqual(Array.from({ length: events }, (_, i) => i + 1));
    expect(new Set(all.map((s) => s.event_id)).size).toBe(events);
  });

  it("T49 R805: each link is the SHA-256 of the one before, its number and the fingerprint; nothing to seal returns nothing", async () => {
    const all = await seals();
    let previous = "";
    for (const s of all) {
      const want = await q("select encode(sha256(convert_to($1, 'UTF8')), 'hex') as h", [
        `${previous}:${s.seq}:${s.fingerprint}`,
      ]);
      expect(s.chain, `link ${s.seq}`).toBe(want.rows[0].h);
      previous = s.chain;
    }
    const w = await connect("fastgo_worker");
    try {
      expect((await w.query("select * from gestion.seal_audit_events(1000)")).rows).toEqual([]);
    } finally {
      await w.end();
    }
    expect(problems(await integrity())).toEqual(CLEAN);
  });

  it("T49 R805: an older entry committed after a newer one was sealed is sealed by the next pass", async () => {
    const late = await connect("postgres");
    let lateId: string;
    try {
      await late.query("begin");
      lateId = await insert({ entity: "late" }, late);
      await insert({ entity: "soon" });
      await runAuditSeal(workerDb);
      await late.query("commit");
    } finally {
      await late.end();
    }
    expect((await integrity()).waiting).toBe(1);
    await runAuditSeal(workerDb);
    const all = await seals();
    expect(all.at(-1)!.event_id).toBe(lateId);
    expect((await integrity()).waiting).toBe(0);
    expect(problems(await integrity())).toEqual(CLEAN);
  });

  it("T49 R805: an entry dated in the future does not keep the next ones from being sealed", async () => {
    const future = await insert({ at: "2099-01-01T00:00:00Z", entity: "future" });
    await runAuditSeal(workerDb);
    expect((await seals()).at(-1)!.event_id).toBe(future);
    const next = await insert({ entity: "next" });
    await runAuditSeal(workerDb);
    expect((await seals()).at(-1)!.event_id).toBe(next);
    expect((await integrity()).waiting).toBe(0);
    expect(problems(await integrity())).toEqual(CLEAN);
  });

  it("T49 R805: an entry dated more than a day before the last sealed one is not linked, and shows as waiting", async () => {
    await q("begin");
    try {
      await insert({ at: "2020-01-01T00:00:00Z" });
      await q("select * from gestion.seal_audit_events(1000)");
      expect((await integrity()).waiting).toBe(1);
    } finally {
      await q("rollback");
    }
  });
});

describe("#397 R805: a link is checked where it is written", () => {
  it("R805: the worker login can write the next link of the chain only", async () => {
    await insert({ entity: "guard" });
    await q("select * from gestion.seal_audit_events(1000)");
    const event = await insert({ entity: "guard" });
    const head = (await seals()).at(-1)!;
    const fingerprint = (
      await q("select fingerprint from gestion.audit_events where id = $1", [event])
    ).rows[0].fingerprint as string;
    const chainOf = async (seq: number) =>
      (
        await q("select encode(sha256(convert_to($1, 'UTF8')), 'hex') as h", [
          `${head.chain}:${seq}:${fingerprint}`,
        ])
      ).rows[0].h as string;
    const w = await connect("fastgo_worker");
    const link = (seq: string | number, fp: string, chain: string) =>
      w.query(
        `insert into gestion.audit_seals (seq, event_id, fingerprint, chain, sealed_at)
         values ($1, $2, $3, $4, '2000-01-01T00:00:00Z') returning sealed_at`,
        [seq, event, fp, chain],
      );
    try {
      const next = head.seq + 1;
      const jump = "9223372036854775807";
      for (const [name, seq, fp, chain] of [
        ["the highest number", jump, fingerprint, await chainOf(next)],
        ["a jump", next + 1, fingerprint, await chainOf(next + 1)],
        ["a wrong chain", next, fingerprint, "0".repeat(64)],
        ["a wrong fingerprint", next, "0".repeat(64), await chainOf(next)],
      ] as const)
        await expect(link(seq, fp, chain), name).rejects.toThrow(/not the next link/);
      // the control: the right one passes, and its time is the database's
      await w.query("begin");
      const done = await link(next, fingerprint, await chainOf(next));
      expect((done.rows[0].sealed_at as Date).getUTCFullYear()).not.toBe(2000);
      await w.query("rollback");
    } finally {
      await w.end();
    }
  });

  it("R805: two writers of the same next link: one passes, the other is refused", async () => {
    await insert({ entity: "guard" });
    await q("select * from gestion.seal_audit_events(1000)");
    const events = [await insert({ entity: "guard" }), await insert({ entity: "guard" })];
    const head = (await seals()).at(-1)!;
    const [a, b] = [await connect("fastgo_worker"), await connect("fastgo_worker")];
    const link = (c: pg.Client, event: string) =>
      c.query(
        `insert into gestion.audit_seals (seq, event_id, fingerprint, chain)
         select $1::bigint, e.id, e.fingerprint, encode(sha256(convert_to($2::text || ':' || $1::bigint || ':' || e.fingerprint, 'UTF8')), 'hex')
           from gestion.audit_events e where e.id = $3`,
        [head.seq + 1, head.chain, event],
      );
    try {
      await a.query("begin");
      await link(a, events[0]!);
      const second = link(b, events[1]!).then(
        () => "ok",
        (e: { code?: string }) => e.code,
      );
      await new Promise((r) => setTimeout(r, 300));
      await a.query("commit");
      expect(await second).toBe("23505");
    } finally {
      await a.end();
      await b.end();
    }
    expect(problems(await integrity())).toEqual(CLEAN);
  });
});

describe("T49 what a direct change in the database shows", () => {
  // Every column of the log with a value that differs from the one seeded. A new column must be added here.
  const CHANGES: Record<string, string> = {
    id: "gen_random_uuid()",
    at: "at + interval '1 microsecond'",
    actor_id: "gen_random_uuid()",
    actor_role: "''",
    action: "'test.changed'",
    entity: "'changed'",
    entity_id: "null",
    details: `'{"amount": 2}'`,
    request_id: "''",
    fingerprint: "repeat('0', 64)",
  };
  let target: string;
  let link: number;
  beforeAll(async () => {
    target = await insert({ entity: "tamper", details: { amount: 1 } });
    await insert({ entity: "tamper" });
    await insert({ entity: "tamper" });
    await runAuditSeal(workerDb);
    link = (await seals()).find((s) => s.event_id === target)!.seq;
  });
  const set = (column: string) => () =>
    q(`update gestion.audit_events set ${column} = ${CHANGES[column]} where id = $1`, [target]);
  const refingerprint = (where: string, values: unknown[]) =>
    q(
      `update gestion.audit_events set fingerprint =
         gestion.audit_fingerprint(id, at, actor_id, actor_role, action, entity, entity_id, details, request_id) where ${where}`,
      values,
    );

  it("T49 R805: the changes below name every column of the log", async () => {
    const r = await q(
      "select attname from pg_attribute where attrelid = 'gestion.audit_events'::regclass and attnum > 0 and not attisdropped",
    );
    expect(r.rows.map((c) => c.attname).sort()).toEqual(Object.keys(CHANGES).sort());
  });

  it.each(Object.keys(CHANGES).filter((c) => c !== "id"))(
    "T49 R805: a superuser who edits `%s` is shown altered",
    async (column) => {
      const got = await tampered(set(column));
      expect(problems(got)).toEqual({ ...CLEAN, altered: 1 });
      expect([got.first_kind, got.first_event_id, got.first_link]).toEqual([
        "altered",
        target,
        link,
      ]);
    },
  );

  it.each(Object.keys(CHANGES).filter((c) => c !== "id" && c !== "fingerprint"))(
    "T49 R805: editing `%s` and recomputing the fingerprint still shows, against the chain's copy",
    async (column) => {
      const got = await tampered(async () => {
        await set(column)();
        await refingerprint("id = $1", [target]);
      });
      expect(problems(got)).toEqual({ ...CLEAN, altered: 1 });
    },
  );

  it("T49 R805: a changed `id` shows as a missing entry and one not linked, fingerprint recomputed or not", async () => {
    const plain = await tampered(set("id"));
    expect([plain.altered, plain.missing, plain.waiting]).toEqual([1, 1, 1]);
    const redone = await tampered(async () => {
      await set("id")();
      await refingerprint("entity = $1", ["tamper"]);
    });
    expect([redone.altered, redone.missing, redone.waiting]).toEqual([0, 1, 1]);
    expect([redone.first_kind, redone.first_event_id, redone.first_link]).toEqual([
      "missing",
      target,
      link,
    ]);
  });

  it("T49 R805: a removed entry shows as missing", async () => {
    const got = await tampered(() => q("delete from gestion.audit_events where id = $1", [target]));
    expect(problems(got)).toEqual({ ...CLEAN, missing: 1 });
    expect([got.first_kind, got.first_event_id, got.first_link]).toEqual(["missing", target, link]);
  });

  it("T49 R805: a removed seal shows as a broken link", async () => {
    const got = await tampered(() => q("delete from gestion.audit_seals where seq = $1", [link]));
    expect(problems(got)).toEqual({ ...CLEAN, broken_links: 1 });
    expect([got.waiting, got.first_kind, got.first_link]).toEqual([1, "brokenLink", link + 1]);
  });

  it("T49 R805: an edited seal shows as a broken link", async () => {
    for (const column of ["chain", "fingerprint"]) {
      const got = await tampered(() =>
        q(`update gestion.audit_seals set ${column} = repeat('0', 64) where seq = $1`, [link]),
      );
      expect(got.broken_links, column).toBeGreaterThan(0);
    }
  });

  it("T49 R805: two swapped seals show as broken links", async () => {
    const got = await tampered(async () => {
      await q("update gestion.audit_seals set seq = 1000000 where seq = $1", [link]);
      await q("update gestion.audit_seals set seq = $1 where seq = $1 + 1", [link]);
      await q("update gestion.audit_seals set seq = $1 + 1 where seq = 1000000", [link]);
    });
    expect(got.broken_links).toBeGreaterThan(0);
    expect([got.first_kind, got.first_link]).toEqual(["brokenLink", link]);
  });

  it("T49 R805: a text too long for JSON shows as altered instead of stopping the check", async () => {
    const got = await tampered(() =>
      q("update gestion.audit_events set action = repeat('a', 280000000) where id = $1", [target]),
    );
    expect(problems(got)).toEqual({ ...CLEAN, altered: 1 });
  });

  it("T49 R805 RV-23: a link emptied after its NOT NULL was dropped shows, also the last one", async () => {
    const got = await tampered(async () => {
      await q("alter table gestion.audit_seals alter column chain drop not null");
      await q(
        "update gestion.audit_seals set chain = null where seq = (select max(seq) from gestion.audit_seals)",
      );
    });
    expect(got.broken_links).toBe(1);
  });

  it("T49 R805: the oldest problem is the one reported, sealed ones before entries not linked yet", async () => {
    // An entry written the normal way inside a tampering transaction: the triggers back on for it.
    const written = async (e: Entry) => {
      await q("set local session_replication_role = origin");
      const id = await insert(e);
      await q("set local session_replication_role = replica");
      return id;
    };
    const got = await tampered(async () => {
      const unsealed = await written({ entity: "unsealed", at: "2000-01-01T00:00:00Z" });
      await q("update gestion.audit_events set action = 'x' where id = $1", [unsealed]);
      await set("action")();
    });
    expect([got.altered, got.first_event_id]).toEqual([2, target]);
    let older = "";
    const alone = await tampered(async () => {
      older = await written({ entity: "unsealed", at: "2000-01-01T00:00:00Z" });
      await written({ entity: "unsealed", at: "2001-01-01T00:00:00Z" });
      await q("update gestion.audit_events set action = 'x' where entity = 'unsealed'");
    });
    expect([alone.first_kind, alone.first_event_id, alone.first_link]).toEqual([
      "altered",
      older,
      null,
    ]);
  });
});

describe("T49 rights", () => {
  it("T49 R805: the app and the worker cannot change or remove an entry or a seal", async () => {
    for (const login of ["fastgo_app", "fastgo_worker"] as const) {
      const c = await connect(login);
      try {
        for (const table of ["gestion.audit_events", "gestion.audit_seals"])
          for (const statement of [
            `update ${table} set fingerprint = 'x'`,
            `delete from ${table}`,
            `truncate ${table}`,
          ])
            await expect(c.query(statement), `${login}: ${statement}`).rejects.toThrow(
              /permission denied/,
            );
      } finally {
        await c.end();
      }
    }
  });

  it("T49 R805: the seals are append-only, even for a superuser", async () => {
    await expect(q("update gestion.audit_seals set chain = 'x'")).rejects.toThrow(/append-only/);
    await expect(q("delete from gestion.audit_seals")).rejects.toThrow(/append-only/);
    await expect(q("truncate gestion.audit_seals")).rejects.toThrow(/append-only/);
  });

  it("T49 R805: the worker reads the id, the time and the fingerprint of an entry, never its details", async () => {
    const w = await connect("fastgo_worker");
    try {
      expect(
        (await w.query("select id, at, fingerprint from gestion.audit_events")).rows.length,
      ).toBeGreaterThan(0);
      for (const column of ["details", "actor_id", "action", "*"])
        await expect(w.query(`select ${column} from gestion.audit_events`), column).rejects.toThrow(
          /permission denied/,
        );
    } finally {
      await w.end();
    }
  });

  it("T49 R805: only the worker seals and only the app checks", async () => {
    const r = await q(
      `select p.proname, p.prosecdef as definer,
              has_function_privilege('fastgo_app', p.oid, 'execute') as app,
              has_function_privilege('fastgo_worker', p.oid, 'execute') as worker,
              has_function_privilege('fastgo_readonly', p.oid, 'execute') as ro
         from pg_proc p where p.pronamespace = 'gestion'::regnamespace
          and p.proname in ('seal_audit_events', 'audit_integrity') order by 1`,
    );
    expect(r.rows).toEqual([
      { proname: "audit_integrity", definer: false, app: true, worker: false, ro: false },
      { proname: "seal_audit_events", definer: false, app: false, worker: true, ro: false },
    ]);
  });
});

const get = (url: string, cookie: string | undefined = adminCookie) =>
  app.inject({
    method: "GET",
    url,
    remoteAddress: "10.44.0.1",
    headers: cookie ? { cookie: `session=${cookie}` } : {},
  });
type Item = {
  id: string;
  at: string;
  actor_id: string | null;
  actor_name: string | null;
  intact: boolean;
};
const page = async (query: string) => {
  const r = await get(`/v1/audit-events?${query}`);
  expect(r.statusCode, r.body).toBe(200);
  return r.json() as { items: Item[]; next_cursor: string | null };
};
const ids = async (query: string) => (await page(query)).items.map((i) => i.id);

describe("DR35 who reads the audit log", () => {
  // A merchant session needs a company, so it is seeded with one. The driver (a device session) is in the rights matrix.
  let member: string | undefined;
  const who = async (role: string) =>
    role === "merchant"
      ? (member ??= (await codMerchant(testDb, { name: "Audit Boutique" })).member)
      : account(testDb, role);
  it("DR35: management and admin read it and check it; every other role is 403, no session 401", async () => {
    for (const url of [
      "/v1/audit-events",
      "/v1/audit-events/integrity",
      "/v1/audit-events/filters?from=2026-04-01&to=2026-04-30",
    ]) {
      for (const role of ["management", "admin"])
        expect(
          (await get(url, await signIn(await account(testDb, role), role))).statusCode,
          role,
        ).toBe(200);
      for (const role of [
        "operations",
        "agent",
        "logistics",
        "customer_service",
        "accountant",
        "cashier",
        "individual",
        "merchant",
      ])
        expect(
          (await get(url, await signIn(await who(role), role))).statusCode,
          `${role} ${url}`,
        ).toBe(403);
      expect((await get(url, "")).statusCode, url).toBe(401);
    }
  });
});

describe("R805 reading the log", () => {
  it("R805: a change that points to a driver or a staff member gives their names today, never a customer's", async () => {
    const [driver, agent, client] = [
      await account(testDb, "driver"),
      await account(testDb, "agent"),
      await account(testDb, "individual"),
    ];
    const line = (entityId: string, details: object) =>
      insert({ at: "2026-04-01T08:00:00Z", entity: "people", entityId, details });
    await line("change", {
      before: { driver_id: null, assignee_id: client },
      after: { driver_id: driver, assignee_id: agent },
    });
    await line("nobody", { after: { driver_id: client, km: 5 }, driver_id: "not-an-id" });
    const nameOf = async (id: string) =>
      (await q("select full_name from core.accounts where id = $1", [id])).rows[0].full_name;
    const items = (await page("entity=people")).items as (Item & {
      entity_id: string;
      names?: object;
    })[];
    const names = new Map(items.map((i) => [i.entity_id, i.names]));
    expect(names.get("change")).toEqual({
      [driver]: await nameOf(driver),
      [agent]: await nameOf(agent),
    });
    expect(names.get("nobody")).toBeUndefined();
  });

  it("R805: an entry is given whole, with the name of the account today, and no name for a closed one", async () => {
    const staff = await account(testDb, "agent");
    const gone = await account(testDb, "individual", "closed");
    const first = await insert({
      at: "2026-04-01T08:00:00.123456Z",
      actorId: staff,
      actorRole: "agent",
      action: "order.cancel",
      entity: "shape",
      entityId: "o-1",
      details: { reason: "client", amount_millimes: 48500 },
      requestId: "trace-1",
    });
    const second = await insert({
      at: "2026-04-01T07:00:00Z",
      actorId: gone,
      entity: "shape",
      entityId: null,
    });
    const got = await page("entity=shape");
    const name = (await q("select full_name from core.accounts where id = $1", [staff])).rows[0]
      .full_name;
    expect(got.next_cursor).toBeNull();
    expect(got.items).toEqual([
      {
        id: first,
        at: "2026-04-01T08:00:00.123Z",
        actor_id: staff,
        actor_name: name,
        actor_role: "agent",
        action: "order.cancel",
        entity: "shape",
        entity_id: "o-1",
        details: { reason: "client", amount_millimes: 48500 },
        request_id: "trace-1",
        intact: true,
      },
      expect.objectContaining({ id: second, actor_id: gone, actor_name: null, entity_id: null }),
    ]);
  });

  it("R805: pages keep the microseconds, with no loss or repeat over entries of the same time", async () => {
    const times = [
      "2026-05-01T10:00:00.000001Z",
      "2026-05-01T10:00:00.000002Z",
      "2026-05-01T10:00:00.000002Z",
      "2026-05-01T10:00:00.000002Z",
      "2026-05-01T10:00:00.000002Z",
      "2026-05-01T10:00:00.000003Z",
    ];
    for (const at of times) await insert({ at, entity: "paging" });
    const want = (
      await q(
        "select id from gestion.audit_events where entity = 'paging' order by at desc, id desc",
      )
    ).rows.map((r) => r.id);
    for (const limit of [1, 2, 3]) {
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const got: Awaited<ReturnType<typeof page>> = await page(
          `entity=paging&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
        );
        seen.push(...got.items.map((i) => i.id));
        cursor = got.next_cursor;
      } while (cursor && seen.length <= times.length);
      expect(seen, `limit ${limit}`).toEqual(want);
    }
  });

  it("R805: each filter keeps its own entries", async () => {
    const actor = await account(testDb, "operations");
    const a = await insert({ actorId: actor, action: "f.one", entity: "filter", entityId: "x" });
    const b = await insert({ action: "f.one", entity: "filter", entityId: "y" });
    const c = await insert({ action: "f.two", entity: "filter", entityId: "x" });
    const other = await insert({ action: "f.two", entity: "filter2", entityId: "x" });
    const same = async (query: string, want: string[]) =>
      expect((await ids(query)).sort(), query).toEqual([...want].sort());
    await same("entity=filter", [a, b, c]);
    await same(`actor_id=${actor}`, [a]);
    await same("action=f.one", [a, b]);
    await same("action=f.two", [c, other]);
    await same("entity=filter&entity_id=x", [a, c]);
    await same("entity=filter&entity_id=x&action=f.two", [c]);
    await same("entity=fil", []);
  });

  it("T49 R805: an entry forged with a time no date can carry shows as altered, and neither the list nor its paging stops", async () => {
    const forge = async (id: string, at: string) => {
      await q("begin");
      await q("set local session_replication_role = replica");
      await q("update gestion.audit_events set at = $2 where id = $1", [id, at]);
      await q("commit");
    };
    const written = "2026-06-01T10:00:00.000001Z";
    const honest = await insert({ at: written, entity: "forged" });
    for (const [at, shown, first] of [
      ["infinity", "9999-12-31T23:59:59.999Z", true],
      ["12026-01-01T00:00:00Z", "9999-12-31T23:59:59.999Z", true],
      // The last day a timestamp holds: its microseconds do not fit a bigint.
      ["294276-12-31T23:59:59.999999Z", "9999-12-31T23:59:59.999Z", true],
      ["0044-03-15T00:00:00Z", "0044-03-15T00:00:00.000Z", false],
      ["-infinity", "0001-01-01T00:00:00.000Z", false],
      ["0044-03-15 00:00:00+00 BC", "0001-01-01T00:00:00.000Z", false],
    ] as const) {
      const id = await insert({ at: written, entity: "forged" });
      await runAuditSeal(workerDb);
      await forge(id, at);
      try {
        const one = await page("entity=forged&limit=1");
        const two = await page(
          `entity=forged&limit=1&cursor=${encodeURIComponent(one.next_cursor!)}`,
        );
        const seen = [...one.items, ...two.items];
        expect(
          seen.map((x) => x.id),
          at,
        ).toEqual(first ? [id, honest] : [honest, id]);
        const bad = seen.find((x) => x.id === id)!;
        expect([bad.at, bad.intact], at).toEqual([shown, false]);
        expect(two.next_cursor, at).toBeNull();
        const check = await get("/v1/audit-events/integrity");
        expect(check.json(), at).toMatchObject({ status: "broken", altered: 1 });
      } finally {
        await forge(id, written);
        await q("begin");
        await q("set local session_replication_role = replica");
        await q("update gestion.audit_events set entity = 'forged-done' where id = $1", [id]);
        await q(
          `update gestion.audit_events set fingerprint =
             gestion.audit_fingerprint(id, at, actor_id, actor_role, action, entity, entity_id, details, request_id) where id = $1`,
          [id],
        );
        await q("delete from gestion.audit_seals");
        await q("commit");
        await runAuditSeal(workerDb);
      }
    }
    expect((await get("/v1/audit-events/integrity")).json()).toMatchObject({ status: "intact" });
  });

  it("DR35: the role of the reader is checked once per statement, not once per entry (a check of 100,000 entries has to end)", async () => {
    const quals = (
      await q(
        `select polname, pg_get_expr(polqual, polrelid) as qual from pg_policy
          where polname in ('audit_select_app', 'audit_seals_select_app') order by polname`,
      )
    ).rows;
    expect(quals).toHaveLength(2);
    for (const r of quals)
      expect(r.qual, r.polname).toMatch(/^\( ?SELECT core\.staff_reads_audit\(\)/);
  });

  it("R805: from and to are days in Africa/Tunis, both included", async () => {
    const at = async (time: string) => insert({ at: time, entity: "days" });
    const before = await at("2026-03-09T22:59:59.999999Z");
    const start = await at("2026-03-09T23:00:00.000000Z");
    const end = await at("2026-03-10T22:59:59.999999Z");
    const after = await at("2026-03-10T23:00:00.000000Z");
    expect(await ids("entity=days&from=2026-03-10&to=2026-03-10")).toEqual([end, start]);
    expect(await ids("entity=days&from=2026-03-10")).toEqual([after, end, start]);
    expect(await ids("entity=days&to=2026-03-09")).toEqual([before]);
  });

  it("R805: an input the list cannot use is 400 on its field", async () => {
    const cursorOf = (text: string) => Buffer.from(text).toString("base64url");
    const cases: [string, string][] = [
      ["from=2026-03-10&to=2026-03-09", "to"],
      ["from=0000-01-01", "from"],
      ["to=0000-01-01", "to"],
      ["entity_id=1", "entity_id"],
      ["action=a%00", "action"],
      ["entity=a%00", "entity"],
      ["entity=a&entity_id=%00", "entity_id"],
      ["cursor=nonsense", "cursor"],
      // An id no entry has, and one that is not an id.
      [`cursor=${cursorOf("00000000-0000-4000-8000-000000000000")}`, "cursor"],
      [`cursor=${cursorOf("-".repeat(36))}`, "cursor"],
    ];
    for (const [query, field] of cases) {
      const r = await get(`/v1/audit-events?${query}`);
      expect([r.statusCode, r.body], query).toEqual([400, expect.stringContaining(`"${field}"`)]);
    }
  });

  it("T49 R805: the list marks an edited entry, and the check says broken with the head", async () => {
    const id = await insert({ entity: "shown" });
    await runAuditSeal(workerDb);
    const head = (await seals()).at(-1)!;
    const intact = (await get("/v1/audit-events/integrity")).json();
    expect(intact).toMatchObject({
      status: "intact",
      altered: 0,
      missing: 0,
      broken_links: 0,
      first_problem: null,
      head: { link: head.seq, fingerprint: head.chain },
    });
    expect(intact.events).toBe(intact.sealed + intact.waiting);
    const edit = async (action: string, redo: boolean) => {
      await q("alter table gestion.audit_events disable trigger audit_events_no_change");
      await q("update gestion.audit_events set action = $2 where id = $1", [id, action]);
      if (redo)
        await q(
          `update gestion.audit_events set fingerprint =
             gestion.audit_fingerprint(id, at, actor_id, actor_role, action, entity, entity_id, details, request_id) where id = $1`,
          [id],
        );
      await q("alter table gestion.audit_events enable trigger audit_events_no_change");
    };
    try {
      for (const redo of [false, true]) {
        await edit("edited", redo);
        expect((await page("entity=shown")).items[0]!.intact, `redo ${redo}`).toBe(false);
        const broken = (await get("/v1/audit-events/integrity")).json();
        expect(broken).toMatchObject({
          status: "broken",
          altered: 1,
          first_problem: { kind: "altered", event_id: id, link: head.seq },
        });
      }
    } finally {
      await edit("test.action", true);
    }
    expect((await page("entity=shown")).items[0]!.intact).toBe(true);
  });
});

describe("DR35 ADM7 the choices of the filters", () => {
  const filters = async (query: string) => {
    const r = await get(`/v1/audit-events/filters?${query}`);
    expect(r.statusCode, r.body).toBe(200);
    return r.json() as {
      actors: { id: string; name: string | null }[];
      actions: string[];
      entities: string[];
    };
  };
  // A disabled or erased account is `closed`; taking the access away keeps the name, the erasure (R105) removes it.
  const named = async (role: string, name: string | null, closed = false) => {
    const id = await account(testDb, role);
    await q(
      "update core.accounts set full_name = $2, status = $3, closed_at = case when $3 = 'closed' then now() end where id = $1",
      [id, name, closed ? "closed" : "active"],
    );
    return id;
  };

  it("DR35: only the staff, actions and kinds of the period, each once and sorted", async () => {
    const zed = await named("agent", "Zed Fictif");
    const amel = await named("driver", "Amel Fictive");
    const gone = await named("accountant", "Mouna Fictive", true);
    const erased = await named("agent", null, true);
    const customer = await named("individual", "Client Fictif");
    const merchant = (await codMerchant(testDb, { name: "Filtres Boutique" })).member;
    const outsider = await named("admin", "Hors Periode");
    // 10 to 11 March 2025 in Tunis.
    const inside = "2025-03-10T12:00:00Z";
    for (const [actorId, action, entity] of [
      [zed, "b.two", "zeta"],
      [zed, "b.two", "zeta"],
      [amel, "a_one", "Order"],
      [gone, "B.one", "alpha"],
      [erased, "a.one", "alpha"],
      [customer, "c.customer", "order"],
      [merchant, "c.merchant", "order"],
      [null, "d.system", "system"],
    ] as const)
      await insert({ at: inside, actorId, action, entity });
    await insert({ at: "2025-03-09T23:00:00Z", actorId: zed, action: "e.first", entity: "alpha" });
    await insert({ at: "2025-03-11T22:59:59Z", actorId: zed, action: "e.last", entity: "alpha" });
    for (const at of ["2025-03-09T22:59:59Z", "2025-03-11T23:00:00Z"])
      await insert({ at, actorId: outsider, action: "f.outside", entity: "outside" });

    expect(await filters("from=2025-03-10&to=2025-03-11")).toEqual({
      actors: [
        { id: amel, name: "Amel Fictive" },
        { id: gone, name: "Mouna Fictive" },
        { id: zed, name: "Zed Fictif" },
        { id: erased, name: null },
      ],
      // Code point order, whatever the collation of the database.
      actions: [
        "B.one",
        "a.one",
        "a_one",
        "b.two",
        "c.customer",
        "c.merchant",
        "d.system",
        "e.first",
        "e.last",
      ],
      entities: ["Order", "alpha", "order", "system", "zeta"],
    });
    expect(await filters("from=2025-05-01&to=2025-05-01")).toEqual({
      actors: [],
      actions: [],
      entities: [],
    });
  });

  it("DR35: a period the route cannot use is 400 on its field", async () => {
    const cases: [string, string, string?][] = [
      ["to=2025-03-10", "from"],
      ["from=2025-03-10", "to"],
      ["from=0000-01-01&to=2025-03-10", "from"],
      ["from=2025-03-10&to=2025-02-30", "to"],
      ["from=2025-03-10&to=2025-03-09", "to", "invalid"],
      ["from=2025-01-01&to=2026-01-02", "to", "tooLong"],
    ];
    for (const [query, field, reason] of cases) {
      const r = await get(`/v1/audit-events/filters?${query}`);
      expect(r.statusCode, `${query} ${r.body}`).toBe(400);
      const found = r.json().error.fields[0];
      expect(found.name, query).toBe(field);
      if (reason) expect(found.reason, query).toBe(reason);
    }
    await filters("from=2025-01-01&to=2026-01-01");
  });
});
