/* eslint-disable @typescript-eslint/no-explicit-any -- the answers are read as plain JSON */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FileStoreUnavailable, MemoryFileStore } from "../files/file-store.ts";
import { SAMPLES } from "../files/samples.ts";
import { type Env, startDelivery } from "./driver-delivery-setup.ts";

// SUI-05 (LIV-07, 0085): GET /v1/orders/{id}/proofs and GET /v1/proofs/{id}/image, for the sender only. Fake names, fake Tunisian phones.

const GOOD = "4821";
const NEAR = { lat: 36.8066, lng: 10.1816, accuracy_m: 10 };
const PHOTO = SAMPLES["image/jpeg"];
const SIGNATURE = SAMPLES["image/png"];
const files = new MemoryFileStore();
let env: Env;
beforeAll(async () => {
  env = await startDelivery({ files });
}, 240_000);
afterAll(async () => {
  await env?.stop();
});

type D = { id: string; bearer: string };
type S = { cookie: string };

async function ready(n = 1, o: { merchant?: boolean } = {}) {
  const d: D = await env.driver();
  const m = await env.arrivedWithCodes(d, n, o);
  for (const p of m.parcels) await env.setCode(p, GOOD);
  const row = await env.one(
    "select owner_account_id, owner_company_id, created_by from core.orders where id = $1",
    [m.order],
  );
  return { d, ...m, owner: row.created_by as string, company: row.owner_company_id as string };
}

/** A scanned photo of the mission whose object holds `bytes`. */
async function image(d: D, mission: string, bytes: Buffer, type: string) {
  const id = await env.photo(d.id, mission);
  const file = await env.one(
    `update core.files set mime_type = $2 where id = (select file_id from core.mission_photos where id = $1) returning storage_key`,
    [id, type],
  );
  await files.put(file.storage_key, bytes, type);
  return id;
}

const body = (proof: object, o: object = {}) => ({
  event_id: randomUUID(),
  occurred_at: env.iso(),
  client_sent_at: env.iso(),
  position: NEAR,
  proof,
  ...o,
});
const sigProof = async (d: D, mission: string) => ({
  kind: "signatureAndPhoto",
  signature_photo_id: await image(d, mission, SIGNATURE, "image/png"),
  photo_id: await image(d, mission, PHOTO, "image/jpeg"),
});

const get = (s: S | null, url: string) =>
  env.app.inject({
    method: "GET",
    url,
    remoteAddress: "10.85.0.1",
    headers: s ? { cookie: `session=${s.cookie}` } : {},
  });
const proofsOf = (s: S | null, order: string) => get(s, `/v1/orders/${order}/proofs`);
const imageOf = (s: S | null, id: string) => get(s, `/v1/proofs/${id}/image`);
const rowsOf = async (parcel: string) =>
  (await env.q("select id, kind from core.proofs where parcel_id = $1 order by kind", [parcel]))
    .rows as { id: string; kind: string }[];

/** A customer account, with its company when it is a merchant. */
async function account(role: "individual" | "merchant", company?: string) {
  const id = (
    await env.one(
      "insert into core.accounts (kind, role, full_name) values ('customer', $1, 'Client Test') returning id",
      [role],
    )
  ).id as string;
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

/** The error of an answer without its trace id. */
const refusal = (res: { statusCode: number; json: () => any }) => {
  const error = { ...res.json().error };
  delete error.trace_id;
  return [res.statusCode, error];
};

describe("SUI-05 the sender reads the proofs of delivery", () => {
  it("SUI-05 by code: one item per parcel in parcel order, no image; nothing of the code, the position or the driver", async () => {
    const o = await ready(2);
    const sender = await env.session(o.owner);
    // the second parcel is handed over first: the answer is in parcel order all the same
    for (const p of [o.parcels[1]!, o.parcels[0]!]) {
      const res = await env.proof(o.d, p, env.proofBody(GOOD, { position: NEAR }));
      expect(res.json().proof_status).toBe("verified");
    }
    const res = await proofsOf(sender, o.order);
    expect(res.statusCode).toBe(200);
    const captured = async (p: string) =>
      (
        (await env.one("select captured_at from core.proofs where parcel_id = $1", [p]))
          .captured_at as Date
      ).toISOString();
    expect(res.json()).toEqual({
      items: [
        {
          parcel_id: o.parcels[0],
          captured_at: await captured(o.parcels[0]!),
          code_verified: true,
          images: [],
        },
        {
          parcel_id: o.parcels[1],
          captured_at: await captured(o.parcels[1]!),
          code_verified: true,
          images: [],
        },
      ],
    });
    // a code proof has no image
    const [code] = await rowsOf(o.parcels[0]!);
    expect((await imageOf(sender, code!.id)).statusCode).toBe(404);
  });

  it("SUI-05 by signature and photo: photo then signature, the bytes and the headers of both", async () => {
    const o = await ready(1);
    const sender = await env.session(o.owner);
    const sent = await env.proof(o.d, o.parcels[0]!, body(await sigProof(o.d, o.mission)));
    expect(sent.json().proof_status).toBe("verified");
    const rows = await rowsOf(o.parcels[0]!); // photo, signature
    const res = await proofsOf(sender, o.order);
    expect(res.json().items).toEqual([
      {
        parcel_id: o.parcels[0],
        captured_at: expect.any(String),
        code_verified: false,
        images: [
          { id: rows[0]!.id, kind: "photo" },
          { id: rows[1]!.id, kind: "signature" },
        ],
      },
    ]);
    for (const [row, bytes, type] of [
      [rows[0]!, PHOTO, "image/jpeg"],
      [rows[1]!, SIGNATURE, "image/png"],
    ] as const) {
      const got = await imageOf(sender, row.id);
      expect([got.statusCode, got.headers["content-type"], got.headers["cache-control"]]).toEqual([
        200,
        type,
        "private, no-store",
      ]);
      expect(got.rawPayload.equals(bytes)).toBe(true);
    }
  });

  it("SUI-05 an image that is not scanned, or whose file is gone, is not shown and is 404; the item stays", async () => {
    const o = await ready(1);
    const sender = await env.session(o.owner);
    await env.proof(o.d, o.parcels[0]!, body(await sigProof(o.d, o.mission)));
    const rows = await rowsOf(o.parcels[0]!);
    await env.q(
      "update core.files set scanned_at = null where id in (select file_id::uuid from core.proofs where parcel_id = $1)",
      [o.parcels[0]],
    );
    expect((await proofsOf(sender, o.order)).json().items).toMatchObject([
      { parcel_id: o.parcels[0], images: [] },
    ]);
    for (const r of rows) expect((await imageOf(sender, r.id)).statusCode).toBe(404);
  });

  it("SUI-05 an order with no parcel handed over is an empty list", async () => {
    const o = await ready(1);
    const res = await proofsOf(await env.session(o.owner), o.order);
    expect([res.statusCode, res.json()]).toEqual([200, { items: [] }]);
  });

  it("SUI-05 a rejected photo proof (timeOutOfWindow) is not in the list and its image is 404, before and after an accepted one", async () => {
    const o = await ready(1);
    const sender = await env.session(o.owner);
    // captured before the arrival: rejected, stored unverified with its file
    const bad = await env.proof(
      o.d,
      o.parcels[0]!,
      body(await sigProof(o.d, o.mission), { occurred_at: env.iso(-60_000) }),
    );
    expect(bad.json()).toMatchObject({ proof_status: "rejected", reason: "timeOutOfWindow" });
    const rejected = await rowsOf(o.parcels[0]!);
    expect(rejected).toHaveLength(2);
    expect((await proofsOf(sender, o.order)).json()).toEqual({ items: [] });
    for (const r of rejected) expect((await imageOf(sender, r.id)).statusCode).toBe(404);
    env.clock.now += 60_000;
    const good = await env.proof(o.d, o.parcels[0]!, body(await sigProof(o.d, o.mission)));
    expect(good.json().proof_status).toBe("verified");
    const ids = (await proofsOf(sender, o.order))
      .json()
      .items.flatMap((i: any) => i.images.map((x: any) => x.id));
    expect(ids).toHaveLength(2);
    for (const r of rejected) {
      expect(ids).not.toContain(r.id);
      expect((await imageOf(sender, r.id)).statusCode).toBe(404);
    }
  });

  it("SUI-05 a rejected photo proof (stateChanged) is not in the list and its image is 404", async () => {
    const o = await ready(1);
    const sender = await env.session(o.owner);
    env.clock.now += 60_000;
    const proof = body(
      { kind: "photo", photo_id: await image(o.d, o.mission, PHOTO, "image/jpeg") },
      { occurred_at: env.iso(-1000) },
    );
    await env.q("update core.orders set status = 'canceled' where id = $1", [o.order]);
    await env.q("update core.orders set ended_at = $2 where id = $1", [o.order, env.iso(-500)]);
    const res = await env.proof(o.d, o.parcels[0]!, proof);
    expect(res.json()).toMatchObject({ proof_status: "rejected", reason: "stateChanged" });
    const [row] = await rowsOf(o.parcels[0]!);
    expect((await proofsOf(sender, o.order)).json()).toEqual({ items: [] });
    expect((await imageOf(sender, row!.id)).statusCode).toBe(404);
  });

  it("SUI-05 another account gets 404 like unknown ids, staff 403, no session 401; a company colleague reads, another company 404", async () => {
    const own = await ready(1);
    const firm = await ready(1, { merchant: true });
    for (const o of [own, firm])
      await env.proof(o.d, o.parcels[0]!, body(await sigProof(o.d, o.mission)));
    const [mine] = await rowsOf(own.parcels[0]!);
    const [theirs] = await rowsOf(firm.parcels[0]!);
    const stranger = await account("individual");
    const unknownOrder = refusal(await proofsOf(stranger, randomUUID()));
    const unknownImage = refusal(await imageOf(stranger, randomUUID()));
    expect([unknownOrder[0], unknownImage[0]]).toEqual([404, 404]);
    const otherCompany = await account("merchant");
    for (const [s, order, img] of [
      [stranger, own.order, mine!.id],
      [stranger, firm.order, theirs!.id],
      [otherCompany, own.order, mine!.id],
      [otherCompany, firm.order, theirs!.id],
    ] as const) {
      expect(refusal(await proofsOf(s, order))).toEqual(unknownOrder);
      expect(refusal(await imageOf(s, img))).toEqual(unknownImage);
    }
    const colleague = await account("merchant", firm.company);
    expect((await proofsOf(colleague, firm.order)).json().items).toHaveLength(1);
    expect((await imageOf(colleague, theirs!.id)).statusCode).toBe(200);
    for (const role of ["agent", "operations", "admin"]) {
      const staff = await env.staff(role);
      expect((await proofsOf(staff, own.order)).statusCode).toBe(403);
      expect((await imageOf(staff, mine!.id)).statusCode).toBe(403);
    }
    expect((await proofsOf(null, own.order)).statusCode).toBe(401);
    expect((await imageOf(null, mine!.id)).statusCode).toBe(401);
  });

  it("BOR3 A16 DR21: the staff who handle a claim read the proof of its order, through the claim only", async () => {
    const o = await ready(1);
    const other = await ready(1);
    for (const x of [o, other])
      await env.proof(x.d, x.parcels[0]!, body(await sigProof(x.d, x.mission)));
    const claim = async (order: string | null, category = "damage") =>
      (
        await env.one(
          "insert into core.tickets (order_id, opened_by, category) values ($1, $2, $3) returning ref",
          [order, order ? o.owner : null, category],
        )
      ).ref as string;
    const ref = await claim(o.order);
    const contact = await claim(null, "contact");
    const [photo, signature] = await rowsOf(o.parcels[0]!);
    const [foreign] = await rowsOf(other.parcels[0]!);
    const list = (s: S | null, r: string) => get(s, `/v1/tickets/${r}/proofs`);
    const img = (s: S | null, r: string, id: string) =>
      get(s, `/v1/tickets/${r}/proofs/${id}/image`);

    const sent = (await proofsOf(await env.session(o.owner), o.order)).json();
    for (const role of ["agent", "operations", "customer_service", "admin"]) {
      const staff = await env.staff(role);
      const res = await list(staff, ref);
      expect([res.statusCode, res.json()], role).toEqual([200, sent]);
      const got = await img(staff, ref, signature!.id);
      expect([got.statusCode, got.headers["cache-control"]], role).toEqual([
        200,
        "private, no-store",
      ]);
      expect(got.rawPayload.equals(SIGNATURE)).toBe(true);
    }
    const agent = await env.staff("agent");
    expect((await list(agent, contact)).json()).toEqual({ items: [] });
    expect(refusal(await list(agent, "T-999999"))[0]).toBe(404);
    for (const [r, id] of [
      [ref, foreign!.id],
      [contact, photo!.id],
      ["T-999999", photo!.id],
      [ref, randomUUID()],
    ] as const)
      expect((await img(agent, r, id)).statusCode, `${r} ${id}`).toBe(404);
    for (const role of ["management", "logistics", "accountant"]) {
      const staff = await env.staff(role);
      expect((await list(staff, ref)).statusCode, role).toBe(403);
      expect((await img(staff, ref, photo!.id)).statusCode, role).toBe(403);
    }
    const sender = await env.session(o.owner);
    expect((await list(sender, ref)).statusCode).toBe(403);
    expect((await list(null, ref)).statusCode).toBe(401);
    expect((await img(null, ref, photo!.id)).statusCode).toBe(401);
  });
  it("SUI-05 a store outage on the image is 500 INTERNAL_ERROR", async () => {
    const o = await ready(1);
    const sender = await env.session(o.owner);
    await env.proof(o.d, o.parcels[0]!, body(await sigProof(o.d, o.mission)));
    const [photo] = await rowsOf(o.parcels[0]!);
    const real = files.get.bind(files);
    files.get = async () => {
      throw new FileStoreUnavailable("down");
    };
    try {
      const res = await imageOf(sender, photo!.id);
      expect([res.statusCode, res.json().error.code]).toEqual([500, "INTERNAL_ERROR"]);
    } finally {
      files.get = real;
    }
  });

  it("SUI-05 neither read scans the files or the proofs of the platform, however many there are", async () => {
    const o = await ready(1);
    await env.proof(o.d, o.parcels[0]!, body(await sigProof(o.d, o.mission)));
    const [photo] = await rowsOf(o.parcels[0]!);
    const scans = async () =>
      (
        await env.q(
          `select relname, seq_scan::int as n from pg_stat_xact_user_tables
            where schemaname = 'core' and relname in ('files', 'proofs') order by relname`,
        )
      ).rows;
    await env.q("begin");
    try {
      await env.q(
        `with f as (insert into core.files (storage_key, mime_type, size_bytes, sha256, scanned_at)
                      select 'photo/' || gen_random_uuid(), 'image/png', 10, repeat('a', 64), now() from generate_series(1, 20000) returning id)
         insert into core.proofs (parcel_id, kind, file_id) select p.id, 'photo', f.id::text
           from f cross join lateral (select id from core.parcels where id <> $1 limit 1) p`,
        [o.parcels[0]!],
      );
      await env.q("analyze core.files");
      await env.q("analyze core.proofs");
      await env.q("select set_config('app.user_id', $1, true)", [o.owner]);
      const before = await scans();
      expect((await env.q("select * from core.order_proofs($1)", [o.order])).rows).toHaveLength(2);
      expect((await env.q("select * from core.proof_file($1)", [photo!.id])).rows).toHaveLength(1);
      expect(await scans()).toEqual(before);
    } finally {
      await env.q("rollback");
    }
  });

  it("SUI-05 BOR3 the definers belong to fastgo_order_writer, for the app only, and check the owner themselves", async () => {
    const rows = (
      await env.q(
        `select p.proname, pg_get_userbyid(p.proowner) as owner, p.prosecdef, p.provolatile,
                has_function_privilege('fastgo_app', p.oid, 'execute') as app,
                has_function_privilege('fastgo_worker', p.oid, 'execute') as worker,
                has_function_privilege('fastgo_readonly', p.oid, 'execute') as ro
           from pg_proc p where p.proname in ('claim_proof_file', 'claim_proofs', 'order_proofs', 'proof_file') and p.pronamespace = 'core'::regnamespace order by 1`,
      )
    ).rows;
    const want = {
      owner: "fastgo_order_writer",
      prosecdef: true,
      provolatile: "s",
      app: true,
      worker: false,
      ro: false,
    };
    expect(rows).toEqual([
      { proname: "claim_proof_file", ...want },
      { proname: "claim_proofs", ...want },
      { proname: "order_proofs", ...want },
      { proname: "proof_file", ...want },
    ]);
  });
});
