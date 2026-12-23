/* eslint-disable @typescript-eslint/no-explicit-any -- the answers are read as plain JSON */
import { randomUUID } from "node:crypto";
import { Logger } from "@nestjs/common";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Db } from "../db/index.ts";
import { MemoryFileStore } from "../files/file-store.ts";
import { SAMPLES } from "../files/samples.ts";
import { runProofFileErasure } from "../orders/proof-erasure.ts";
import { type Env, startDelivery } from "./driver-delivery-setup.ts";

// CLX8 (SUI-05, LIV-07, D9, 0104): the worker erases the photo and signature files of a proof 12 months after it was taken.
// Fake names, fake Tunisian phones.

const GOOD = "4821";
const NEAR = { lat: 36.8066, lng: 10.1816, accuracy_m: 10 };
const PHOTO = SAMPLES["image/jpeg"];
const SIGNATURE = SAMPLES["image/png"];
/** 12 months and one hour ago, and 12 months less one hour ago. */
const OVER = "now() - interval '12 months' - interval '1 hour'";
const UNDER = "now() - interval '12 months' + interval '1 hour'";

const files = new MemoryFileStore();
let env: Env;
let worker: Db;
beforeAll(async () => {
  env = await startDelivery({ files });
  worker = new Db(env.url("fastgo_worker"), 4);
}, 240_000);
afterAll(async () => {
  await worker?.close();
  await env?.stop();
});

const erase = (isStopping?: () => boolean) => runProofFileErasure(worker, files, isStopping);

async function ready() {
  const d = await env.driver();
  const m = await env.arrivedWithCodes(d, 1);
  await env.setCode(m.parcels[0]!, GOOD);
  const row = await env.one("select created_by from core.orders where id = $1", [m.order]);
  return { d, ...m, parcel: m.parcels[0]!, owner: row.created_by as string };
}

async function image(driver: string, mission: string, bytes: Buffer, type: string) {
  const id = await env.photo(driver, mission);
  const file = await env.one(
    `update core.files set mime_type = $2 where id = (select file_id from core.mission_photos where id = $1) returning storage_key`,
    [id, type],
  );
  await files.put(file.storage_key, bytes, type);
  return id;
}

type Proof = { id: string; kind: string; file: string; key: string; photo: string };
const proofRows = async (parcel: string) =>
  (
    await env.q(
      `select p.id, p.kind, p.file_id as file, f.storage_key as key, m.id as photo
         from core.proofs p join core.files f on f.id = p.file_id::uuid join core.mission_photos m on m.file_id = f.id
        where p.parcel_id = $1 order by p.kind`,
      [parcel],
    )
  ).rows as Proof[];

/** An order delivered by signature and photo through the real flow. */
async function delivered() {
  const o = await ready();
  const res = await env.proof(o.d, o.parcel, {
    event_id: randomUUID(),
    occurred_at: env.iso(),
    client_sent_at: env.iso(),
    position: NEAR,
    proof: {
      kind: "signatureAndPhoto",
      signature_photo_id: await image(o.d.id, o.mission, SIGNATURE, "image/png"),
      photo_id: await image(o.d.id, o.mission, PHOTO, "image/jpeg"),
    },
  });
  expect(res.json().proof_status).toBe("verified");
  return { ...o, rows: await proofRows(o.parcel) }; // photo, signature
}

const age = (parcel: string, captured: string, created = captured) =>
  env.q(
    `update core.proofs set captured_at = ${captured}, created_at = ${created} where parcel_id = $1`,
    [parcel],
  );

const count = async (sql: string, values: unknown[]) =>
  (await env.one(`select count(*)::int as n from ${sql}`, values)).n as number;

/** What is left of the files of some proofs: files rows, mission_photos rows, objects. */
async function left(rows: Proof[]) {
  const ids = rows.map((r) => r.file);
  return [
    await count("core.files where id = any($1::uuid[])", [ids]),
    await count("core.mission_photos where file_id = any($1::uuid[])", [ids]),
    rows.filter((r) => files.objects.has(r.key)).length,
  ];
}

const audits = async (parcel: string) =>
  (
    await env.q(
      "select actor_id, actor_role, entity, details from gestion.audit_events where action = 'proof.fileErased' and entity_id = $1",
      [parcel],
    )
  ).rows as { actor_id: unknown; actor_role: unknown; entity: string; details: any }[];

const get = async (owner: string, url: string) => {
  const s = await env.session(owner);
  return env.app.inject({
    method: "GET",
    url,
    remoteAddress: "10.85.0.1",
    headers: { cookie: `session=${s.cookie}` },
  });
};

/** `n` old proofs with a file of their own on a delivered order's parcel, written directly. */
async function oldFiles(n: number) {
  const o = await ready();
  const rows = (
    await env.q(
      `with f as (insert into core.files (storage_key, mime_type, size_bytes, sha256, scanned_at)
          select 'photo/' || gen_random_uuid(), 'image/jpeg', 10, repeat('a', 64), now() from generate_series(1, $2)
          returning id, storage_key),
        p as (insert into core.proofs (parcel_id, kind, file_id, captured_at, created_at)
          select $1, 'photo', f.id::text, ${OVER}, ${OVER} from f returning file_id)
       select f.id as file, f.storage_key as key from f`,
      [o.parcel, n],
    )
  ).rows as { file: string; key: string }[];
  for (const r of rows) await files.put(r.key, PHOTO, "image/jpeg");
  return { parcel: o.parcel, rows };
}

describe("CLX8 SUI-05 LIV-07 D9: the images of a proof are erased after 12 months", () => {
  it("CLX8 SUI-05 LIV-07 D9: just over 12 months loses photo and signature; 1 hour inside keeps everything", async () => {
    const old = await delivered();
    const young = await delivered();
    await age(old.parcel, OVER);
    await age(young.parcel, UNDER);
    const before = (await get(old.owner, `/v1/orders/${old.order}/proofs`)).json().items[0];
    const kept = async () =>
      (
        await env.q(
          "select id, kind, code_verified, captured_at, location::text, created_at from core.proofs where parcel_id = $1 order by kind",
          [old.parcel],
        )
      ).rows;
    const rowsBefore = await kept();

    await erase();

    expect(await left(old.rows)).toEqual([0, 0, 0]);
    expect(await kept()).toEqual(rowsBefore);
    expect(
      await count("core.proofs where parcel_id = $1 and file_id is not null", [old.parcel]),
    ).toBe(0);
    const after = await get(old.owner, `/v1/orders/${old.order}/proofs`);
    expect(after.json().items).toEqual([{ ...before, images: [] }]);
    for (const r of old.rows)
      expect((await get(old.owner, `/v1/proofs/${r.id}/image`)).statusCode).toBe(404);

    expect(await left(young.rows)).toEqual([2, 2, 2]);
    expect(await audits(young.parcel)).toEqual([]);
    for (const r of young.rows)
      expect((await get(young.owner, `/v1/proofs/${r.id}/image`)).statusCode).toBe(200);
  });

  it("CLX8 SUI-05 D9: a proof by code older than 12 months is unchanged", async () => {
    const o = await ready();
    await env.proof(o.d, o.parcel, env.proofBody(GOOD, { position: NEAR }));
    await age(o.parcel, OVER);
    const rows = async () =>
      (await env.q("select * from core.proofs where parcel_id = $1", [o.parcel])).rows;
    const before = await rows();
    await erase();
    expect(await rows()).toEqual(before);
    expect((await get(o.owner, `/v1/orders/${o.order}/proofs`)).json().items).toMatchObject([
      { code_verified: true, images: [] },
    ]);
  });

  it("CLX8 LIV-07 D9: a second pass changes nothing; one audit entry per file, without the key", async () => {
    const o = await delivered();
    await age(o.parcel, OVER);
    await erase();
    await erase();
    const entries = await audits(o.parcel);
    expect(entries).toHaveLength(2);
    for (const e of entries) {
      expect([e.actor_id, e.actor_role, e.entity]).toEqual([null, null, "parcel"]);
      expect(Object.keys(e.details).sort()).toEqual(["captured_at", "kind", "proof_id"]);
      expect(JSON.stringify(e.details)).not.toContain("photo/");
    }
    expect(entries.map((e) => e.details.proof_id).sort()).toEqual(o.rows.map((r) => r.id).sort());
    expect(entries.map((e) => e.details.kind).sort()).toEqual(["photo", "signature"]);
  });

  it("CLX8 D9: with the store down the objects wait in the outbox; the next pass deletes them and audits once", async () => {
    const o = await delivered();
    await age(o.parcel, OVER);
    const outbox = async () =>
      (
        await env.q(
          "select attempts, processed_at, payload from core.outbox where topic = 'file.erase' and (payload ->> 'parcel_id' = $1 or id = any($2::uuid[])) order by id",
          [o.parcel, ids],
        )
      ).rows as { attempts: number; processed_at: Date | null; payload: any }[];
    let ids: string[] = [];
    files.failDelete = true;
    try {
      await erase();
    } finally {
      files.failDelete = false;
    }
    ids = (
      await env.q(
        "select id from core.outbox where topic = 'file.erase' and payload ->> 'parcel_id' = $1",
        [o.parcel],
      )
    ).rows.map((r: { id: string }) => r.id);
    expect(await left(o.rows)).toEqual([0, 0, 2]); // rows detached, objects still there
    expect(await audits(o.parcel)).toEqual([]);
    const waiting = await outbox();
    expect(waiting.map((w) => w.payload.storage_key).sort()).toEqual(
      o.rows.map((r) => r.key).sort(),
    );
    expect(waiting.map((w) => w.attempts).sort()).toEqual([0, 1]); // the pass stopped at the first failure

    await erase();
    await erase();
    expect(await left(o.rows)).toEqual([0, 0, 0]);
    expect(await audits(o.parcel)).toHaveLength(2);
    const done = await outbox();
    expect(done).toHaveLength(2);
    for (const d of done) {
      expect(d.processed_at).not.toBeNull();
      expect(d.payload).toEqual({});
    }
  });

  it("CLX8 D9: an old captured_at with a recent created_at (a wrong phone clock) is kept", async () => {
    const o = await delivered();
    await age(o.parcel, "now() - interval '10 years'", "now()");
    await erase();
    expect(await left(o.rows)).toEqual([2, 2, 2]);
  });

  it("CLX8 D9: the photo of a failure is never touched", async () => {
    const o = await ready();
    const photo = await image(o.d.id, o.mission, PHOTO, "image/jpeg");
    await env.q(
      `insert into core.mission_failures (order_id, mission_id, parcel_id, driver_id, client_event_id, reason_code, photo_id, occurred_at, received_at)
       values ($1, $2, $3, $4, gen_random_uuid(), 'recipientAbsent', $5, ${OVER}, ${OVER})`,
      [o.order, o.mission, o.parcel, o.d.id, photo],
    );
    await env.q(
      `update core.files set created_at = ${OVER} where id in (select file_id from core.mission_photos where id = $1)`,
      [photo],
    );
    const row = await env.one(
      "select f.id as file, f.storage_key as key from core.mission_photos m join core.files f on f.id = m.file_id where m.id = $1",
      [photo],
    );
    await erase();
    expect(await left([row as Proof])).toEqual([1, 1, 1]);
  });

  it.each(["a claim attachment", "a failure", "a younger proof"])(
    "CLX8 D9: an old proof whose file is also pointed at by %s is kept",
    async (other) => {
      const o = await delivered();
      const [photo, signature] = o.rows;
      if (other === "a claim attachment") {
        const ticket = await env.one(
          "insert into core.tickets (order_id, opened_by, category) values ($1, $2, 'damage') returning id",
          [o.order, o.owner],
        );
        await env.q("insert into core.ticket_files (ticket_id, file_id) values ($1, $2)", [
          ticket.id,
          photo!.file,
        ]);
      } else if (other === "a failure") {
        await env.q(
          `insert into core.mission_failures (order_id, mission_id, parcel_id, driver_id, client_event_id, reason_code, photo_id, occurred_at, received_at)
           values ($1, $2, $3, $4, gen_random_uuid(), 'recipientAbsent', $5, now(), now())`,
          [o.order, o.mission, o.parcel, o.d.id, photo!.photo],
        );
      }
      await age(o.parcel, OVER);
      if (other === "a younger proof")
        await env.q("insert into core.proofs (parcel_id, kind, file_id) values ($1, 'photo', $2)", [
          o.parcel,
          photo!.file,
        ]);
      await erase();
      expect(await left([photo!])).toEqual([1, 1, 1]);
      expect(
        await count("core.proofs where id = $1 and file_id = $2", [photo!.id, photo!.file]),
      ).toBe(1);
      // the signature, pointed at by nothing else, goes
      expect(await left([signature!])).toEqual([0, 0, 0]);
    },
  );

  it("CLX8 D9: more files than one batch are all erased in one pass", async () => {
    const o = await oldFiles(120);
    expect(await erase()).toBeGreaterThanOrEqual(120);
    expect(o.rows.filter((r) => files.objects.has(r.key))).toEqual([]);
    expect(await audits(o.parcel)).toHaveLength(120);
  });

  it("CLX8 D9: a stopping worker starts nothing, or ends after the file in progress", async () => {
    const o = await oldFiles(60);
    const there = () => o.rows.filter((r) => files.objects.has(r.key)).length;
    expect(await erase(() => true)).toBe(0);
    expect(await count("core.proofs where parcel_id = $1 and file_id is null", [o.parcel])).toBe(0);
    await erase(() => there() <= 57);
    expect(there()).toBe(57);
    expect(await audits(o.parcel)).toHaveLength(3);
    await erase();
    expect(there()).toBe(0);
  });

  it("CLX8 D9: two passes at once finish and audit each file once", async () => {
    const o = await oldFiles(70);
    const done = await Promise.all([erase(), erase()]);
    expect(done[0] + done[1]).toBe(70);
    const entries = await audits(o.parcel);
    expect(entries).toHaveLength(70);
    expect(new Set(entries.map((e) => e.details.proof_id)).size).toBe(70);
  });

  it("CLX8 D9: the definers are for the worker only, and the worker deletes no file by itself", async () => {
    const rows = (
      await env.q(
        `select p.proname, pg_get_userbyid(p.proowner) as owner, p.prosecdef,
                has_function_privilege('fastgo_worker', p.oid, 'execute') as worker,
                has_function_privilege('fastgo_app', p.oid, 'execute') as app,
                has_function_privilege('fastgo_readonly', p.oid, 'execute') as ro
           from pg_proc p where p.proname in ('expire_proof_files', 'finish_file_erasure', 'proof_file_keep')
            and p.pronamespace = 'core'::regnamespace order by 1`,
      )
    ).rows;
    const want = { owner: "fastgo_account_eraser", worker: true, app: false, ro: false };
    expect(rows).toEqual([
      { proname: "expire_proof_files", ...want, prosecdef: true },
      { proname: "finish_file_erasure", ...want, prosecdef: true },
      { proname: "proof_file_keep", ...want, prosecdef: false },
    ]);
    for (const table of ["core.files", "core.mission_photos", "core.proofs"])
      await expect(
        worker.withWorker((tx) => tx.execute(`delete from ${table}` as never)),
      ).rejects.toMatchObject({ cause: { code: "42501" } });
    for (const bad of ["null", "0"])
      await expect(env.q(`select core.expire_proof_files(${bad})`)).rejects.toThrow();
  });

  it("CLX8 D9: the app login cannot queue a file for erasure, other topics still work", async () => {
    const app = new pg.Client({ connectionString: env.url("fastgo_app") });
    await app.connect();
    try {
      const add = (topic: string) =>
        app.query("insert into core.outbox (topic, payload) values ($1, '{}')", [topic]);
      await app.query("begin");
      await add("test.other");
      await expect(add("file.erase")).rejects.toMatchObject({ code: "42501" });
      await app.query("rollback");
    } finally {
      await app.end();
    }
  });

  it("CLX8 D9: staff on the app login can add a proof, never one with a file", async () => {
    const o = await delivered();
    const staff = new Db(env.url("fastgo_app"), 1);
    const add = (file: string | null) =>
      staff.withActor({ accountId: o.owner, userId: randomUUID(), role: "admin" }, (tx) =>
        tx.execute(
          sql`insert into core.proofs (parcel_id, kind, file_id) values (${o.parcel}::uuid, 'photo', ${file})`,
        ),
      );
    try {
      await add(null);
      for (const file of [o.rows[0]!.file, "abc"])
        await expect(add(file)).rejects.toMatchObject({ cause: { code: "42501" } });
    } finally {
      await staff.close();
    }
  });

  it("CLX8 D9: when the files cannot be detached, the queued objects still go and one line says so", async () => {
    const o = await delivered();
    await age(o.parcel, OVER);
    files.failDelete = true;
    try {
      await erase();
    } finally {
      files.failDelete = false;
    }
    expect(await left(o.rows)).toEqual([0, 0, 2]);
    const bad = await env.one(
      `insert into core.proofs (parcel_id, kind, file_id, captured_at, created_at)
         values ($1, 'photo', 'abc', ${OVER}, ${OVER}) returning id`,
      [o.parcel],
    );
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    try {
      await erase();
      expect(warn.mock.calls).toEqual([
        [JSON.stringify({ event: "proof_file_detach_failed", code: "22P02" })],
      ]);
    } finally {
      warn.mockRestore();
      await env.q("delete from core.proofs where id = $1", [bad.id]);
    }
    expect(await left(o.rows)).toEqual([0, 0, 0]);
    expect(await audits(o.parcel)).toHaveLength(2);
  });
});
