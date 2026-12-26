/* eslint-disable @typescript-eslint/no-explicit-any */
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Db } from "../db/index.ts";
import { FakeTtn } from "../invoices/ttn/fake-ttn.ts";
import { TtnRejectedError, TtnUnavailableError, type TtnClient } from "../invoices/ttn/client.ts";
import type { TeifSigner } from "../invoices/ttn/signer.ts";
import { runTtnOutbox, type TtnRun } from "../invoices/ttn/run-ttn.ts";
import { UnsignedSigner } from "../invoices/ttn/signer.ts";
import { InvoicesRepo } from "../invoices/invoices.repo.ts";
import { CreditNotesRepo } from "../invoices/credit-notes.repo.ts";
import { account, asApp, codeOf, individual, seedOrder, type OrderSeed } from "./cash-seed.ts";
import { seedMerchants, startTestDb, type TestDb } from "./harness.ts";

// INV8 (FIN-03, R604, R602): the invoices go to TTN (a FAKE one) through the outbox of migration 0066, as the `fastgo_worker` login.
// Scenario IDs: T23 (a send, then TTN down: nothing lost, nothing sent twice), R604 (the alert), R602 (what TTN answered never changes).

let db: TestDb;
let worker: Db;
let appDb: Db;
let merchants: Awaited<ReturnType<typeof seedMerchants>>;
let priv: Awaited<ReturnType<typeof individual>>;
const rows = async (text: string, values: unknown[] = []) =>
  (await db.superClient.query(text, values)).rows as Record<string, any>[];
const SELLER = "0000000AAA000";
const EPOCH = new Date("2020-01-01T00:00:00Z");

beforeAll(async () => {
  db = await startTestDb();
  worker = new Db(db.url("fastgo_worker"), 2);
  appDb = new Db(db.url("fastgo_app"), 2);
  merchants = await seedMerchants(db);
  priv = await individual(db);
}, 240_000);
afterAll(async () => {
  await worker?.close();
  await appDb?.close();
  await db?.stop();
});

/** A delivered order of the private customer: its invoice is made by the trigger at COMMIT. */
async function invoice(
  o: OrderSeed = {},
  who = priv,
): Promise<{ id: string; number: string; order: string }> {
  const seeded = await seedOrder(db, merchants, who, { segment: "b2c", ...o });
  await db.superClient.query(
    `update core.orders set lines = $2::jsonb, null_lines = array['vat', 'stamp'], total_millimes = 48500 where id = $1`,
    [
      seeded.id,
      JSON.stringify([
        { kind: "base", millimes: 48500 },
        { kind: "vat", millimes: null },
        { kind: "stamp", millimes: null },
      ]),
    ],
  );
  await db.superClient.query("update core.orders set status = 'delivered' where id = $1", [
    seeded.id,
  ]);
  const r = (
    await rows("select id, number from gestion.invoices where source_order_id = $1", [seeded.id])
  )[0]!;
  return { id: r.id, number: r.number, order: seeded.id };
}
const submission = async (id: string) =>
  (await rows("select * from gestion.ttn_submissions where invoice_id = $1", [id]))[0]!;
/** A clock one minute ahead of the database now, then `plusMs` further. */
const at = (plusMs = 0) => {
  const t = Date.now() + 60_000 + plusMs;
  return () => new Date(t);
};
const run = (
  ttn: TtnClient,
  now: () => Date,
  extra: {
    sendFrom?: Date;
    callTimeoutMs?: number;
    log?: (l: string) => void;
    timer?: (ms: number, cut: () => void) => () => void;
  } = {},
  signer: TeifSigner = new UnsignedSigner(),
) =>
  runTtnOutbox(worker, ttn, signer, {
    sendFrom: EPOCH,
    sellerTaxId: SELLER,
    now,
    ...extra,
  });
const tally = (p: Partial<TtnRun>): TtnRun => ({
  claimed: 0,
  accepted: 0,
  rejected: 0,
  unavailable: 0,
  local: 0,
  duplicate: 0,
  lookupRefused: 0,
  stale: 0,
  ...p,
});
const once = (list: string[], n: string) => list.filter((x) => x === n).length;

describe("T23 R604: an invoice goes to TTN", () => {
  it("T23 R604 a new invoice is queued in its own transaction, then sent: TTN id and QR stored, the detail shows accepted", async () => {
    const inv = await invoice();
    const queued = await submission(inv.id);
    expect(queued.status).toBe("queued");
    expect(queued.attempts).toBe(0);
    // the reader sees queued before the send
    const actor = { accountId: priv.owner, userId: priv.owner, role: "individual" as const };
    expect(
      (await new InvoicesRepo(appDb).get(actor, inv.id, new Date().toISOString()))?.el_fatoora,
    ).toEqual({
      status: "queued",
      ttn_reference: null,
      qr_payload: null,
      accepted_at: null,
    });
    const ttn = new FakeTtn();
    const now = at();
    expect(await run(ttn, now)).toEqual(
      tally({ claimed: 1, accepted: 1, rejected: 0, unavailable: 0 }),
    );
    const done = await submission(inv.id);
    expect(done.status).toBe("accepted");
    expect(done.ttn_reference).toBe("TTN-FAKE-00000001");
    expect(done.qr_payload).toBe(`TTN-FAKE-00000001|${inv.number}|48.500`);
    expect(done.teif).toContain(`<DocumentIdentifier>${inv.number}</DocumentIdentifier>`);
    expect(done.teif).toContain(
      `<MessageSenderIdentifier type="I-01">${SELLER}</MessageSenderIdentifier>`,
    );
    expect(done.teif).not.toContain("I-181");
    const detail = await new InvoicesRepo(appDb).get(actor, inv.id, new Date().toISOString());
    expect(detail?.el_fatoora).toEqual({
      status: "accepted",
      ttn_reference: "TTN-FAKE-00000001",
      qr_payload: `TTN-FAKE-00000001|${inv.number}|48.500`,
      accepted_at: now().toISOString(),
    });
    expect(ttn.received).toEqual([inv.number]);
  });

  it("T23 R604 TTN down: two invoices stay queued with a retry time, ONE ttnDown alert for the accountant, then both are sent once each", async () => {
    const a = await invoice();
    const b = await invoice();
    const ttn = new FakeTtn();
    ttn.down = true;
    const t0 = at();
    expect(await run(ttn, t0)).toEqual(
      tally({ claimed: 2, accepted: 0, rejected: 0, unavailable: 2 }),
    );
    for (const inv of [a, b]) {
      const s = await submission(inv.id);
      expect(s.status).toBe("queued");
      expect(s.last_error).toBe("TtnUnavailableError");
      expect(new Date(s.next_attempt_at).getTime()).toBe(t0().getTime() + 60_000);
    }
    const alerts = await rows("select * from gestion.staff_alerts where kind = 'ttnDown'");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ rule: "R604", recipient_role: "accountant", entity: "ttn" });
    const live = await rows(
      "select payload from core.outbox where topic = 'live' and payload -> 'data' ->> 'kind' = 'ttnDown'",
    );
    expect(live).toHaveLength(1);
    expect(live[0]!.payload.name).toBe("alert.created");
    expect(live[0]!.payload.audience).toEqual({ roles: ["accountant"] });
    // only the accountant reads it
    const acc = await account(db, "accountant");
    const other = await account(db, "operations");
    expect(
      (
        await asApp(
          db,
          { user: acc, role: "accountant" },
          "select kind from gestion.staff_alerts where kind = 'ttnDown'",
        )
      ).length,
    ).toBe(1);
    expect(
      await asApp(
        db,
        { user: other, role: "operations" },
        "select kind from gestion.staff_alerts where kind = 'ttnDown'",
      ),
    ).toEqual([]);
    // TTN is back, but the retry time has not come
    ttn.down = false;
    expect(await run(ttn, at(30_000))).toMatchObject({ claimed: 0 });
    expect(ttn.received).toEqual([]);
    // the retry time passes: both are sent, each exactly once
    expect(await run(ttn, at(61_000))).toEqual(
      tally({ claimed: 2, accepted: 2, rejected: 0, unavailable: 0 }),
    );
    expect(ttn.received.sort()).toEqual([a.number, b.number].sort());
    expect(once(ttn.received, a.number)).toBe(1);
    expect(once(ttn.received, b.number)).toBe(1);
    expect((await submission(a.id)).status).toBe("accepted");
    expect((await submission(b.id)).status).toBe("accepted");
    expect(await run(ttn, at(3_600_000))).toMatchObject({ claimed: 0 });
  });

  it("T23 a lost answer: the next pass finds the invoice with find and does not send it again", async () => {
    const inv = await invoice();
    const ttn = new FakeTtn();
    ttn.loseNextAnswer = true;
    expect(await run(ttn, at())).toMatchObject({ claimed: 1, unavailable: 1 });
    expect(ttn.received).toEqual([inv.number]);
    expect((await submission(inv.id)).status).toBe("queued");
    expect(await run(ttn, at(61_000))).toEqual(
      tally({ claimed: 1, accepted: 1, rejected: 0, unavailable: 0 }),
    );
    expect(ttn.received).toEqual([inv.number]);
    const s = await submission(inv.id);
    expect(s).toMatchObject({
      status: "accepted",
      ttn_reference: "TTN-FAKE-00000001",
      attempts: 2,
    });
  });

  it("T23 a worker that dies after its claim: nobody takes the row before the lease ends, then it is sent once", async () => {
    const inv = await invoice();
    const t = at()().toISOString();
    // the claim of a worker that then dies (nothing is recorded)
    const claimed = await asApp(
      db,
      null,
      "select document_id, attempts from gestion.ttn_claim($1::timestamptz, $2::timestamptz, 20, 300)",
      [t, EPOCH.toISOString()],
      "fastgo_worker",
    );
    expect(claimed.map((r) => r.document_id)).toEqual([inv.id]);
    expect((await submission(inv.id)).status).toBe("sending");
    const ttn = new FakeTtn();
    expect(await run(ttn, at(10_000))).toMatchObject({ claimed: 0 });
    expect(await run(ttn, at(301_000))).toEqual(
      tally({ claimed: 1, accepted: 1, rejected: 0, unavailable: 0 }),
    );
    expect(ttn.received).toEqual([inv.number]);
    expect((await submission(inv.id)).attempts).toBe(2);
  });

  it("T23 a dead worker that had already sent: the next claim finds it and records it, no second send", async () => {
    const inv = await invoice();
    const ttn = new FakeTtn();
    await ttn.submit('<Moa amountTypeCode="I-180"><Amount>48.500</Amount></Moa>', {
      number: inv.number,
      sellerTaxId: SELLER,
    });
    await asApp(
      db,
      null,
      "select document_id from gestion.ttn_claim($1::timestamptz, $2::timestamptz, 20, 300)",
      [at()().toISOString(), EPOCH.toISOString()],
      "fastgo_worker",
    );
    expect(await run(ttn, at(301_000))).toEqual(
      tally({ claimed: 1, accepted: 1, rejected: 0, unavailable: 0 }),
    );
    expect(ttn.received).toEqual([inv.number]);
    expect((await submission(inv.id)).status).toBe("accepted");
  });

  it("T23 R604 a rejection: status rejected, one ttnRejected alert naming the order, never retried", async () => {
    const inv = await invoice();
    const ttn = new FakeTtn();
    ttn.rejectNext("bad-schema");
    expect(await run(ttn, at())).toEqual(
      tally({ claimed: 1, accepted: 0, rejected: 1, unavailable: 0 }),
    );
    const s = await submission(inv.id);
    expect(s).toMatchObject({ status: "rejected", reject_code: "bad-schema" });
    expect(s.teif).toContain(inv.number);
    const alerts = await rows("select * from gestion.staff_alerts where kind = 'ttnRejected'");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      rule: "R604",
      recipient_role: "accountant",
      entity: "order",
      entity_id: inv.order,
    });
    expect(alerts[0]!.details).toEqual({
      invoice_id: inv.id,
      number: inv.number,
      code: "bad-schema",
    });
    const live = await rows(
      "select payload from core.outbox where payload -> 'data' ->> 'kind' = 'ttnRejected'",
    );
    expect(live[0]!.payload.data.order_id).toBe(inv.order);
    expect(await run(ttn, at(7_200_000))).toMatchObject({ claimed: 0 });
    expect(ttn.received).toEqual([]);
    const actor = { accountId: priv.owner, userId: priv.owner, role: "individual" as const };
    expect(
      (await new InvoicesRepo(appDb).get(actor, inv.id, new Date().toISOString()))?.el_fatoora
        ?.status,
    ).toBe("rejected");
  });
});

describe("R602: what TTN answered never changes", () => {
  it("R602 an accepted row cannot be updated, deleted or truncated, even by the owner", async () => {
    const inv = await invoice();
    await run(new FakeTtn(), at());
    expect((await submission(inv.id)).status).toBe("accepted");
    const c = db.superClient;
    for (const text of [
      "update gestion.ttn_submissions set ttn_reference = 'X' where invoice_id = $1",
      "update gestion.ttn_submissions set status = 'queued' where invoice_id = $1",
      "update gestion.ttn_submissions set teif = 'x' where invoice_id = $1",
      "delete from gestion.ttn_submissions where invoice_id = $1",
    ])
      expect(await codeOf(c.query(text, [inv.id]))).toBe("23001");
    expect(await codeOf(c.query("truncate gestion.ttn_submissions"))).toBe("23001");
    // a queued row cannot be made accepted (the guard), nor a sending one without the three TTN values (the check)
    const open = await invoice();
    const set = (to: string) =>
      c.query("update gestion.ttn_submissions set status = $2 where invoice_id = $1", [
        open.id,
        to,
      ]);
    expect(await codeOf(set("accepted"))).toBe("23001");
    await set("sending");
    expect(await codeOf(set("accepted"))).toBe("23514");
  });
});

describe("RV-21: who may touch the table", () => {
  it("R604 the worker login has no right on the table itself, only on its four definers; a client reads el_fatoora of their own invoice only", async () => {
    const inv = await invoice();
    expect(
      await codeOf(asApp(db, null, "select * from gestion.ttn_submissions", [], "fastgo_worker")),
    ).toBe("42501");
    expect(
      await codeOf(
        asApp(db, null, "update gestion.ttn_submissions set attempts = 9", [], "fastgo_worker"),
      ),
    ).toBe("42501");
    expect(
      await codeOf(
        asApp(
          db,
          { user: priv.owner, role: "individual" },
          "update gestion.ttn_submissions set attempts = 9",
        ),
      ),
    ).toBe("42501");
    // the owner of the invoice reads the row, another customer does not
    const own = { user: priv.owner, role: "individual" };
    expect(
      (
        await asApp(db, own, "select status from gestion.ttn_submissions where invoice_id = $1", [
          inv.id,
        ])
      ).length,
    ).toBe(1);
    const stranger = await individual(db);
    expect(
      await asApp(
        db,
        { user: stranger.owner, role: "individual" },
        "select status from gestion.ttn_submissions where invoice_id = $1",
        [inv.id],
      ),
    ).toEqual([]);
    const repo = new InvoicesRepo(appDb);
    expect(
      await repo.get(
        { accountId: stranger.owner, userId: stranger.owner, role: "individual" },
        inv.id,
        new Date().toISOString(),
      ),
    ).toBeNull();
    // the app may not insert or call the worker's definers
    expect(await codeOf(asApp(db, own, "select gestion.ttn_claim(now(), now(), 1, 1)"))).toBe(
      "42501",
    );
  });
});

describe("FIN-03: sending starts when the TTN membership opens", () => {
  it("FIN-03 an invoice issued before TTN_SEND_FROM becomes notSent and is not sent; correcting TTN_SEND_FROM brings it back and it is sent", async () => {
    const inv = await invoice();
    const ttn = new FakeTtn();
    const future = new Date(Date.now() + 3_600_000);
    expect(await run(ttn, at(), { sendFrom: future })).toMatchObject({ claimed: 0 });
    expect((await submission(inv.id)).status).toBe("notSent");
    expect(await run(ttn, at(86_400_000), { sendFrom: future })).toMatchObject({ claimed: 0 });
    expect(ttn.received).toEqual([]);
    const actor = { accountId: priv.owner, userId: priv.owner, role: "individual" as const };
    expect(
      (await new InvoicesRepo(appDb).get(actor, inv.id, new Date().toISOString()))?.el_fatoora
        ?.status,
    ).toBe("notSent");
    // the date was a mistake: corrected, the row is queued again and is sent
    await run(ttn, at(86_400_000));
    expect((await submission(inv.id)).status).toBe("accepted");
    expect(once(ttn.received, inv.number)).toBe(1);
  });
});

/** The worker's SQL, as the `fastgo_worker` login. */
const w = (text: string, params: unknown[] = []) => asApp(db, null, text, params, "fastgo_worker");
const claimSql =
  "select document_id, attempts, teif from gestion.ttn_claim($1::timestamptz, $2::timestamptz, 20, $3::int)";

describe("T23 R604: one worker owns a claim", () => {
  // Rows left queued by other tests are sent to a throwaway fake first, so the passes below see only their own invoice.
  beforeEach(async () => {
    await run(new FakeTtn(), at(100_000_000));
  });

  it("T23 R604 two workers: A's send outlives the lease, B claims again and sends; A's duplicate answer is not a rejection and is dropped", async () => {
    const inv = await invoice();
    const real = new FakeTtn();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const inFlight = new Promise<void>((r) => (entered = r));
    // worker A's client: its request is held back on the network
    const slow: TtnClient = {
      find: (n) => real.find(n),
      submit: async (xml, meta) => {
        entered();
        await gate;
        return real.submit(xml, meta);
      },
    };
    const a = run(slow, at());
    await inFlight;
    expect((await submission(inv.id)).attempts).toBe(1);
    // the lease (computed from the batch) is over: B claims the row again, find is null, B submits and TTN accepts
    expect(await run(real, at(600_000))).toEqual(tally({ claimed: 1, accepted: 1 }));
    expect((await submission(inv.id)).attempts).toBe(2);
    // A's request now lands: TTN answers duplicate
    release();
    expect(await a).toEqual(tally({ claimed: 1, stale: 1 }));
    const done = await submission(inv.id);
    expect(done).toMatchObject({
      status: "accepted",
      attempts: 2,
      ttn_reference: "TTN-FAKE-00000001",
    });
    expect(once(real.received, inv.number)).toBe(1);
    expect(
      await rows(
        "select 1 from gestion.staff_alerts where kind = 'ttnRejected' and entity_id = $1",
        [inv.order],
      ),
    ).toEqual([]);
  });

  it("T23 R604 a duplicate answer is resolved with find (accepted), or the row stays queued when find does not know it; never rejected", async () => {
    const known = await invoice();
    const ttn = new FakeTtn();
    // TTN has it already (a send whose answer we never saw), and the worker is on its first attempt
    await ttn.submit("<x/>", { number: known.number, sellerTaxId: SELLER });
    const noFind: TtnClient = { find: async () => null, submit: (x, m) => ttn.submit(x, m) };
    expect(await run(noFind, at())).toEqual(tally({ claimed: 1, duplicate: 1 }));
    expect(await submission(known.id)).toMatchObject({ status: "queued", last_error: "duplicate" });
    expect(await run(ttn, at(61_000))).toEqual(tally({ claimed: 1, accepted: 1 }));
    expect((await submission(known.id)).status).toBe("accepted");
    expect(
      await rows(
        "select 1 from gestion.staff_alerts where kind = 'ttnRejected' and entity_id = $1",
        [known.order],
      ),
    ).toEqual([]);
    // duplicate on the first attempt, find knows it: accepted at once
    const second = await invoice();
    await ttn.submit("<x/>", { number: second.number, sellerTaxId: SELLER });
    const late: TtnClient = { find: (n) => ttn.find(n), submit: (x, m) => ttn.submit(x, m) };
    // attempts = 1 does not call find first; the duplicate branch does
    expect(await run(late, at(200_000))).toEqual(tally({ claimed: 1, accepted: 1 }));
  });

  it("T23 R604 a stale answer is dropped: wrong attempt, expired lease or a second answer change nothing", async () => {
    const inv = await invoice();
    const t = at()();
    const first = await w(claimSql, [t.toISOString(), EPOCH.toISOString(), 300]);
    expect(first.map((r) => [r.document_id, r.attempts])).toEqual([[inv.id, 1]]);
    const t2 = new Date(t.getTime() + 301_000);
    const second = await w(claimSql, [t2.toISOString(), EPOCH.toISOString(), 300]);
    expect(second.map((r) => [r.document_id, r.attempts])).toEqual([[inv.id, 2]]);
    const call = async (text: string, params: unknown[]) =>
      Object.values((await w(text, params))[0]!)[0];
    const prep = "select gestion.ttn_prepared($1::uuid, $2::int, $3)";
    const acc = "select gestion.ttn_accepted($1::uuid, $2::int, 'R', 'Q', $3::timestamptz)";
    const fl = "select gestion.ttn_failed($1::uuid, $2::int, $3, 'bad', $4::timestamptz)";
    // worker A (attempt 1) is refused everywhere
    expect(await call(prep, [inv.id, 1, "<old/>"])).toBe(false);
    expect(await call(acc, [inv.id, 1, t2.toISOString()])).toBe(false);
    expect(await call(fl, [inv.id, 1, "rejected", t2.toISOString()])).toBe(false);
    expect(await call(fl, [inv.id, 1, "unavailable", t2.toISOString()])).toBe(false);
    expect(await submission(inv.id)).toMatchObject({ status: "sending", attempts: 2, teif: null });
    expect(
      await rows(
        "select 1 from gestion.staff_alerts where kind = 'ttnRejected' and entity_id = $1",
        [inv.order],
      ),
    ).toEqual([]);
    // an accepted answer needs the stored file
    expect(await call(acc, [inv.id, 2, t2.toISOString()])).toBe(false);
    // worker B owns it
    expect(await call(prep, [inv.id, 2, "<file/>"])).toBe(true);
    expect(await call(prep, [inv.id, 2, "<other/>"])).toBe(false);
    expect(await call(acc, [inv.id, 2, t2.toISOString()])).toBe(true);
    expect(await call(acc, [inv.id, 2, t2.toISOString()])).toBe(false);
    expect(await submission(inv.id)).toMatchObject({ status: "accepted", teif: "<file/>" });
  });

  it("T23 R604 the attempt is the owner, not a clock: an answer after the lease is still recorded while nobody claimed the row again", async () => {
    const inv = await invoice();
    // a claim whose lease is already over (negative length), and no second claim
    const past = new Date(Date.now() + 5_000).toISOString();
    expect((await w(claimSql, [past, EPOCH.toISOString(), -3600])).map((r) => r.attempts)).toEqual([
      1,
    ]);
    const ok = (await w("select gestion.ttn_prepared($1::uuid, 1, '<f/>') as v", [inv.id]))[0]!.v;
    expect(ok).toBe(true);
    expect(await submission(inv.id)).toMatchObject({
      status: "sending",
      attempts: 1,
      teif: "<f/>",
    });
  });

  it("T23 R604 the file stored is the file sent: built and signed once, every retry sends the stored file", async () => {
    const inv = await invoice();
    let signed = 0;
    const signer: TeifSigner = { sign: async (xml) => `${xml}<!--signed ${++signed}-->` };
    const sent: string[] = [];
    const real = new FakeTtn();
    const spy: TtnClient = {
      find: (n) => real.find(n),
      submit: (x, m) => (sent.push(x), real.submit(x, m)),
    };
    real.down = true;
    expect(await run(spy, at(), {}, signer)).toEqual(tally({ claimed: 1, unavailable: 1 }));
    const stored = (await submission(inv.id)).teif as string;
    expect(stored).toContain("<!--signed 1-->");
    real.down = false;
    expect(await run(spy, at(61_000), {}, signer)).toEqual(tally({ claimed: 1, accepted: 1 }));
    expect(signed).toBe(1);
    expect(sent).toEqual([stored, stored]);
    expect((await submission(inv.id)).teif).toBe(stored);
  });

  it("T23 R604 a local error (signer) is not TTN down: queued with a backoff, one log line with the invoice id and the error name, no ttnDown alert", async () => {
    // the alerts of the earlier tests are removed so the check below cannot hide behind the per-day dedupe
    await db.superClient.query("delete from gestion.staff_alerts where kind = 'ttnDown'");
    const inv = await invoice();
    const lines: string[] = [];
    const signer: TeifSigner = {
      sign: async () => {
        throw new RangeError("secret buyer name Foulen");
      },
    };
    const t0 = at();
    expect(await run(new FakeTtn(), t0, { log: (l) => lines.push(l) }, signer)).toEqual(
      tally({ claimed: 1, local: 1 }),
    );
    const s = await submission(inv.id);
    expect(s).toMatchObject({ status: "queued", last_error: "RangeError", teif: null });
    expect(new Date(s.next_attempt_at).getTime()).toBe(t0().getTime() + 60_000);
    expect(await rows("select 1 from gestion.staff_alerts where kind = 'ttnDown'")).toEqual([]);
    expect(lines).toEqual([`ttn: invoice ${inv.id} local error RangeError`]);
  });

  /** The injected clock of the call timeout: the test cuts the call itself, no real delay. */
  const cutter = () => {
    const c = {
      cut: () => {},
      armed: [] as number[],
      cleared: 0,
      timer: (ms: number, cut: () => void) => {
        c.armed.push(ms);
        c.cut = cut;
        return () => void (c.cleared += 1);
      },
    };
    return c;
  };

  it("T23 R604 a call that never answers is cut by the timeout: aborted, TTN unavailable, back to the queue, one ttnDown alert", async () => {
    await db.superClient.query("delete from gestion.staff_alerts where kind = 'ttnDown'");
    const inv = await invoice();
    const c = cutter();
    const signals: AbortSignal[] = [];
    const hung: TtnClient = {
      find: () => new Promise(() => {}),
      submit: (_x, _m, signal) => {
        signals.push(signal);
        queueMicrotask(() => c.cut());
        return new Promise(() => {});
      },
    };
    expect(await run(hung, at(), { timer: c.timer })).toEqual(
      tally({ claimed: 1, unavailable: 1 }),
    );
    expect(c.armed).toEqual([30_000]);
    expect(signals.map((x) => x.aborted)).toEqual([true]);
    expect(c.cleared).toBe(1);
    expect(await submission(inv.id)).toMatchObject({
      status: "queued",
      last_error: "TtnTimeoutError",
    });
    expect(await rows("select 1 from gestion.staff_alerts where kind = 'ttnDown'")).toHaveLength(1);
  });

  for (const [what, hang] of [
    ["ignores the signal", () => new Promise<never>(() => {})],
    [
      "rejects with AbortError",
      (signal: AbortSignal) =>
        new Promise<never>((_, reject) =>
          signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))),
        ),
    ],
  ] as const) {
    it(`T23 R604 a submit TTN received, then cut (the client ${what}): TtnTimeoutError, found at the next pass, one send`, async () => {
      const inv = await invoice();
      const ttn = new FakeTtn();
      const c = cutter();
      const client: TtnClient = {
        find: (n) => ttn.find(n),
        submit: async (x, m, signal) => {
          await ttn.submit(x, m);
          const hung = hang(signal);
          c.cut();
          return hung;
        },
      };
      expect(await run(client, at(), { timer: c.timer })).toEqual(
        tally({ claimed: 1, unavailable: 1 }),
      );
      expect(await submission(inv.id)).toMatchObject({
        status: "queued",
        last_error: "TtnTimeoutError",
      });
      expect(await run(ttn, at(61_000))).toEqual(tally({ claimed: 1, accepted: 1 }));
      expect(once(ttn.received, inv.number)).toBe(1);
    });
  }

  it("T23 R604 a client that rejects because of the abort is a timeout, never a local error", async () => {
    await invoice();
    const c = cutter();
    const client: TtnClient = {
      find: async () => null,
      // the abort itself makes the call fail, before anything else settles
      submit: (_x, _m, signal) =>
        new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(new Error("socket closed")));
          queueMicrotask(() => c.cut());
        }),
    };
    expect(await run(client, at(), { timer: c.timer })).toEqual(
      tally({ claimed: 1, unavailable: 1 }),
    );
  });

  it("T23 R604 a call that answers: its signal is not aborted and its timer is cleared", async () => {
    await invoice();
    const ttn = new FakeTtn();
    const c = cutter();
    const signals: AbortSignal[] = [];
    const client: TtnClient = {
      find: (n) => ttn.find(n),
      submit: (x, m, signal) => (signals.push(signal), ttn.submit(x, m)),
    };
    expect(await run(client, at(), { timer: c.timer })).toEqual(tally({ claimed: 1, accepted: 1 }));
    expect(signals.map((x) => x.aborted)).toEqual([false]);
    expect([c.armed.length, c.cleared]).toEqual([1, 1]);
  });

  it("R602 the guard allows only queued->sending, sending->queued|accepted|rejected, queued->notSent, notSent->queued", async () => {
    const inv = await invoice();
    const c = db.superClient;
    const set = (to: string, extra = "") =>
      c.query(
        `update gestion.ttn_submissions set status = '${to}' ${extra} where invoice_id = $1`,
        [inv.id],
      );
    expect(await codeOf(set("rejected", ", reject_code = 'x'"))).toBe("23001"); // queued -> rejected
    await set("notSent");
    expect(await codeOf(set("sending"))).toBe("23001"); // notSent -> sending
    await set("queued");
    await set("sending");
    await set("queued");
    expect((await submission(inv.id)).status).toBe("queued");
  });
});

// ---- the credit notes (0114): the same outbox, after their invoice -------------------------------------------------------------------

const REASON = "motif interne secret";
let staff: { sc: string; ops: string; acc: string };
const nowIso = () => new Date().toISOString();
const asStaff = async (user: string, role: string, text: string, values: unknown[]) =>
  (await asApp(db, { user, role }, text, values))[0]!.id as string;
async function approved(invoiceId: string): Promise<string> {
  staff ??= {
    sc: await account(db, "customer_service"),
    ops: await account(db, "operations"),
    acc: await account(db, "accountant"),
  };
  const id = await asStaff(
    staff.sc,
    "customer_service",
    "select gestion.propose_credit_note($1::uuid, 1000, $2, $3::timestamptz, null, 100000, null, null) as id",
    [invoiceId, REASON, nowIso()],
  );
  return asStaff(
    staff.ops,
    "operations",
    "select gestion.approve_credit_note($1::uuid, $2::timestamptz) as id",
    [id, nowIso()],
  );
}
const ISSUE = "select gestion.issue_credit_note($1::uuid, $2::timestamptz) as id";
async function creditNote(invoiceId: string): Promise<{ id: string; number: string }> {
  const id = await approved(invoiceId);
  await asStaff(staff.acc, "accountant", ISSUE, [id, nowIso()]);
  const r = (await rows("select number from gestion.credit_notes where id = $1", [id]))[0]!;
  return { id, number: r.number as string };
}
const noteRow = async (id: string) =>
  (await rows("select * from gestion.ttn_submissions where credit_note_id = $1", [id]))[0];
/** Every row left open by an earlier test is sent to a throwaway fake: the passes of one test then see only its own documents. */
const drain = async () => {
  while ((await run(new FakeTtn(), at(100_000_000))).claimed > 0);
};
/** An invoice TTN has accepted already. */
async function acceptedInvoice(ttn: FakeTtn) {
  const inv = await invoice();
  await run(ttn, at());
  expect((await submission(inv.id)).status).toBe("accepted");
  return inv;
}
const alertsFor = (kind: string, entityId: string) =>
  rows("select * from gestion.staff_alerts where kind = $1 and entity_id = $2", [kind, entityId]);

const updatesOf = async (alertId: string) =>
  (
    await rows(
      "select payload from core.outbox where topic = 'live' and payload ->> 'name' = 'alert.updated' and payload -> 'data' ->> 'alert_id' = $1",
      [alertId],
    )
  ).map((r) => r.payload);

/** A TTN that refuses every look-up. */
const refusing = (ttn: FakeTtn, onSubmit: () => void = () => {}): TtnClient => ({
  find: async () => {
    throw new TtnRejectedError("unknown-number");
  },
  submit: (x, m) => (onSubmit(), ttn.submit(x, m)),
});

describe("T23 FIN-04 R604: a credit note goes to TTN after its invoice", () => {
  beforeEach(drain);

  it("T23 FIN-04 R604 queued when issued (nothing before), waits while its invoice is not accepted, then sent once after it", async () => {
    const inv = await invoice();
    const id = await approved(inv.id);
    expect(await noteRow(id)).toBeUndefined();
    const reader = { accountId: staff.acc, userId: staff.acc, role: "accountant" as const };
    const read = async () =>
      (await new CreditNotesRepo(appDb).list(reader, { invoiceId: inv.id, limit: 5 })) as Exclude<
        Awaited<ReturnType<CreditNotesRepo["list"]>>,
        "badCursor"
      >;
    expect((await read()).items[0]!.el_fatoora).toBeNull();
    await asStaff(staff.acc, "accountant", ISSUE, [id, nowIso()]);
    const issued = (await rows("select * from gestion.credit_notes where id = $1", [id]))[0]!;
    const queued = (await noteRow(id))!;
    expect(queued).toMatchObject({ status: "queued", attempts: 0, invoice_id: null });
    expect(queued.next_attempt_at).toEqual(issued.issued_at);
    expect((await read()).items[0]!.el_fatoora?.status).toBe("queued");

    const ttn = new FakeTtn();
    ttn.down = true;
    expect(await run(ttn, at())).toEqual(tally({ claimed: 1, unavailable: 1 }));
    ttn.down = false;
    // the invoice is due again, the credit note is not looked at
    expect(await run(ttn, at(61_000))).toEqual(tally({ claimed: 1, accepted: 1 }));
    expect(await noteRow(id)).toMatchObject({ status: "queued", attempts: 0 });
    expect(await run(ttn, at(62_000))).toEqual(tally({ claimed: 1, accepted: 1 }));
    expect(ttn.received).toEqual([inv.number, issued.number]);
    const done = (await noteRow(id))!;
    expect(done).toMatchObject({
      status: "accepted",
      ttn_reference: "TTN-FAKE-00000002",
      qr_payload: `TTN-FAKE-00000002|${issued.number}|1.000`,
    });
    expect(done.teif).toContain(`<DocumentIdentifier>${issued.number}</DocumentIdentifier>`);
    expect(done.teif).toContain('<DocumentType code="I-12"/>');
    expect(done.teif).toContain(`<ItemIdentifier>${inv.number}</ItemIdentifier>`);
    expect(done.teif).not.toContain(REASON);
    expect((await read()).items[0]!.el_fatoora).toEqual({
      status: "accepted",
      ttn_reference: "TTN-FAKE-00000002",
      qr_payload: `TTN-FAKE-00000002|${issued.number}|1.000`,
      accepted_at: expect.any(String),
    });
    expect(await run(ttn, at(3_600_000))).toMatchObject({ claimed: 0 });
  });

  it("T23 R604 one pass claims invoices first, then credit notes", async () => {
    const ttn = new FakeTtn();
    const first = await acceptedInvoice(ttn);
    const note = await creditNote(first.id);
    const second = await invoice();
    expect(await run(ttn, at())).toEqual(tally({ claimed: 2, accepted: 2 }));
    expect(ttn.received).toEqual([first.number, second.number, note.number]);
  });

  it("T23 R604 TTN down for a credit note then back: one send", async () => {
    const ttn = new FakeTtn();
    const inv = await acceptedInvoice(ttn);
    const note = await creditNote(inv.id);
    ttn.down = true;
    expect(await run(ttn, at())).toEqual(tally({ claimed: 1, unavailable: 1 }));
    ttn.down = false;
    expect(await run(ttn, at(61_000))).toEqual(tally({ claimed: 1, accepted: 1 }));
    expect(once(ttn.received, note.number)).toBe(1);
  });

  it("T23 R604 a lost answer, and a worker dead after sending: find, no second send of the credit note", async () => {
    const ttn = new FakeTtn();
    const inv = await acceptedInvoice(ttn);
    const lost = await creditNote(inv.id);
    ttn.loseNextAnswer = true;
    expect(await run(ttn, at())).toMatchObject({ claimed: 1, unavailable: 1 });
    expect(await run(ttn, at(61_000))).toEqual(tally({ claimed: 1, accepted: 1 }));
    expect(once(ttn.received, lost.number)).toBe(1);

    const dead = await creditNote(inv.id);
    await ttn.submit("<x/>", { number: dead.number, sellerTaxId: SELLER });
    await w(claimSql, [at()().toISOString(), EPOCH.toISOString(), 300]);
    expect((await noteRow(dead.id))!.status).toBe("sending");
    expect(await run(ttn, at(301_000))).toEqual(tally({ claimed: 1, accepted: 1 }));
    expect(once(ttn.received, dead.number)).toBe(1);
    expect((await noteRow(dead.id))!.status).toBe("accepted");
  });

  it("T23 R604 two workers on a credit note: the late one's duplicate is dropped, one send", async () => {
    const real = new FakeTtn();
    const inv = await acceptedInvoice(real);
    const note = await creditNote(inv.id);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const inFlight = new Promise<void>((r) => (entered = r));
    const slow: TtnClient = {
      find: (n) => real.find(n),
      submit: async (xml, meta) => {
        entered();
        await gate;
        return real.submit(xml, meta);
      },
    };
    const a = run(slow, at());
    await inFlight;
    expect(await run(real, at(600_000))).toEqual(tally({ claimed: 1, accepted: 1 }));
    release();
    expect(await a).toEqual(tally({ claimed: 1, stale: 1 }));
    expect(once(real.received, note.number)).toBe(1);
    expect((await noteRow(note.id))!.status).toBe("accepted");
  });

  it("T23 R604 the credit note of a rejected invoice is notSent and never sent", async () => {
    const inv = await invoice();
    const ttn = new FakeTtn();
    ttn.rejectNext("bad-schema");
    await run(ttn, at());
    const note = await creditNote(inv.id);
    expect(await run(ttn, at(61_000))).toMatchObject({ claimed: 0 });
    expect(await noteRow(note.id)).toMatchObject({ status: "notSent", attempts: 0 });
    expect(await run(ttn, at(86_400_000))).toMatchObject({ claimed: 0 });
    expect(ttn.received).toEqual([]);
  });

  it("T23 FIN-03 the credit note of a notSent invoice follows it; correcting TTN_SEND_FROM sends both, invoice first", async () => {
    const inv = await invoice();
    const note = await creditNote(inv.id);
    const ttn = new FakeTtn();
    const future = new Date(Date.now() + 3_600_000);
    expect(await run(ttn, at(), { sendFrom: future })).toMatchObject({ claimed: 0 });
    expect((await submission(inv.id)).status).toBe("notSent");
    expect((await noteRow(note.id))!.status).toBe("notSent");
    expect(await run(ttn, at(61_000))).toEqual(tally({ claimed: 1, accepted: 1 }));
    expect((await noteRow(note.id))!.status).toBe("queued");
    expect(await run(ttn, at(62_000))).toEqual(tally({ claimed: 1, accepted: 1 }));
    expect(ttn.received).toEqual([inv.number, note.number]);
  });

  it("T23 R604 a rejected credit note: one ttnCreditNoteRejected alert, never retried, the invoice row untouched", async () => {
    const ttn = new FakeTtn();
    const inv = await acceptedInvoice(ttn);
    const before = await submission(inv.id);
    const note = await creditNote(inv.id);
    ttn.rejectNext("bad-credit");
    expect(await run(ttn, at())).toEqual(tally({ claimed: 1, rejected: 1 }));
    expect(await noteRow(note.id)).toMatchObject({ status: "rejected", reject_code: "bad-credit" });
    const alerts = await alertsFor("ttnCreditNoteRejected", inv.order);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      rule: "R604",
      recipient_role: "accountant",
      entity: "order",
    });
    expect(alerts[0]!.details).toEqual({
      invoice_id: inv.id,
      credit_note_id: note.id,
      number: note.number,
      code: "bad-credit",
    });
    expect(await alertsFor("ttnRejected", inv.order)).toEqual([]);
    const live = await rows(
      "select payload from core.outbox where topic = 'live' and payload -> 'data' ->> 'alert_id' = $1",
      [alerts[0]!.id],
    );
    expect(live[0]!.payload.data.document_number).toBe(note.number);
    expect(await run(ttn, at(7_200_000))).toMatchObject({ claimed: 0 });
    expect(await submission(inv.id)).toEqual(before);
  });

  for (const kind of ["invoice", "creditNote"] as const) {
    it(`T23 R604 a duplicate find cannot explain (${kind}): one ttnDuplicate alert at the second, never submitted again, accepted once find knows it`, async () => {
      const ttn = new FakeTtn();
      const inv = kind === "invoice" ? await invoice() : await acceptedInvoice(ttn);
      const note = kind === "invoice" ? null : await creditNote(inv.id);
      const number = note?.number ?? inv.number;
      const row = async () => (note ? (await noteRow(note.id))! : await submission(inv.id));
      // TTN has the number already, and does not give it back
      await ttn.submit("<x/>", { number, sellerTaxId: SELLER });
      let submits = 0;
      let known = false;
      const lines: string[] = [];
      const client: TtnClient = {
        find: async (n) => (ttn.down || known ? ttn.find(n) : null),
        submit: (x, m) => ((submits += 1), ttn.submit(x, m)),
      };
      const pass = (ms: number) => run(client, at(ms), { log: (l) => lines.push(l) });
      expect(await pass(0)).toEqual(tally({ claimed: 1, duplicate: 1 }));
      expect(await alertsFor("ttnDuplicate", inv.order)).toEqual([]);
      // an outage between two duplicates does not lose the count
      await db.superClient.query("delete from gestion.staff_alerts where kind = 'ttnDown'");
      ttn.down = true;
      expect(await pass(4_000_000)).toEqual(tally({ claimed: 1, unavailable: 1 }));
      expect((await row()).duplicates).toBe(1);
      ttn.down = false;
      await db.superClient.query("delete from gestion.staff_alerts where kind = 'ttnDown'");
      expect(await pass(8_000_000)).toEqual(tally({ claimed: 1, duplicate: 1 }));
      expect(await pass(12_000_000)).toEqual(tally({ claimed: 1, duplicate: 1 }));
      expect(submits).toBe(1);
      expect(await row()).toMatchObject({
        status: "queued",
        duplicates: 3,
        last_error: "duplicate",
      });
      const alerts = await alertsFor("ttnDuplicate", inv.order);
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toMatchObject({ rule: "R604", recipient_role: "accountant" });
      expect(alerts[0]!.details).toEqual({
        invoice_id: inv.id,
        number,
        code: "duplicate",
        ...(note ? { credit_note_id: note.id } : {}),
      });
      const live = await rows(
        "select payload from core.outbox where topic = 'live' and payload -> 'data' ->> 'kind' = 'ttnDuplicate' and payload -> 'data' ->> 'order_id' = $1",
        [inv.order],
      );
      expect(live).toHaveLength(1);
      expect(live[0]!.payload.audience).toEqual({ roles: ["accountant"] });
      expect(live[0]!.payload.data.document_number).toBe(number);
      expect(await alertsFor("ttnRejected", inv.order)).toEqual([]);
      expect(await alertsFor("ttnCreditNoteRejected", inv.order)).toEqual([]);
      expect(await rows("select 1 from gestion.staff_alerts where kind = 'ttnDown'")).toEqual([]);
      expect(lines[0]).toBe(`ttn: ${kind} ${note?.id ?? inv.id} duplicate, not found yet`);
      expect(alerts[0]).toMatchObject({ handled_at: null, handled_by: null });
      known = true;
      const accepted = at(16_000_000)();
      expect(await run(client, () => accepted, { log: (l) => lines.push(l) })).toEqual(
        tally({ claimed: 1, accepted: 1 }),
      );
      expect((await row()).status).toBe("accepted");
      expect(submits).toBe(1);
      // the server closes the alert: nobody behind it
      expect((await alertsFor("ttnDuplicate", inv.order))[0]).toMatchObject({
        handled_at: accepted,
        handled_by: null,
      });
      expect(await updatesOf(alerts[0]!.id)).toEqual([
        expect.objectContaining({
          data: { alert_id: alerts[0]!.id, state: "handled", recipient_role: "accountant" },
        }),
      ]);
    });
  }

  it("T23 R604 accepted later: an alert a person already handled is not touched", async () => {
    const inv = await invoice();
    const ttn = new FakeTtn();
    await ttn.submit("<x/>", { number: inv.number, sellerTaxId: SELLER });
    let known = false;
    const client: TtnClient = {
      find: async (n) => (known ? ttn.find(n) : null),
      submit: (x, m) => ttn.submit(x, m),
    };
    await run(client, at());
    await run(client, at(4_000_000));
    const who = await account(db, "accountant");
    await db.superClient.query(
      "update gestion.staff_alerts set handled_at = '2026-12-01T08:00:00Z', handled_by = $2 where kind = 'ttnDuplicate' and entity_id = $1",
      [inv.order, who],
    );
    const before = (await alertsFor("ttnDuplicate", inv.order))[0]!;
    known = true;
    expect(await run(client, at(8_000_000))).toEqual(tally({ claimed: 1, accepted: 1 }));
    expect((await alertsFor("ttnDuplicate", inv.order))[0]).toEqual(before);
    expect(await updatesOf(before.id)).toHaveLength(1); // the person's own handling only
  });

  it("T23 R604 a refusal of the look-up after a lost answer is not a refusal of the document: retried, then found, one send", async () => {
    const inv = await invoice();
    const ttn = new FakeTtn();
    ttn.loseNextAnswer = true;
    expect(await run(ttn, at())).toEqual(tally({ claimed: 1, unavailable: 1 }));
    expect(await run(refusing(ttn), at(4_000_000))).toEqual(
      tally({ claimed: 1, lookupRefused: 1 }),
    );
    expect((await submission(inv.id)).status).toBe("queued");
    expect(await run(ttn, at(8_000_000))).toEqual(tally({ claimed: 1, accepted: 1 }));
    expect(once(ttn.received, inv.number)).toBe(1);
  });

  for (const kind of ["invoice", "creditNote"] as const) {
    it(`T23 R604 a refused look-up (${kind}): one ttnLookupRefused alert at the second, never submitted, closed once TTN accepts`, async () => {
      const ttn = new FakeTtn();
      const inv = kind === "invoice" ? await invoice() : await acceptedInvoice(ttn);
      const note = kind === "invoice" ? null : await creditNote(inv.id);
      const number = note?.number ?? inv.number;
      const row = async () => (note ? (await noteRow(note.id))! : await submission(inv.id));
      ttn.loseNextAnswer = true;
      expect(await run(ttn, at())).toEqual(tally({ claimed: 1, unavailable: 1 }));
      let submits = 0;
      const lines: string[] = [];
      const client = refusing(ttn, () => (submits += 1));
      const pass = (ms: number) => run(client, at(ms), { log: (l) => lines.push(l) });
      expect(await pass(4_000_000)).toEqual(tally({ claimed: 1, lookupRefused: 1 }));
      expect(await alertsFor("ttnLookupRefused", inv.order)).toEqual([]);
      expect(lines).toEqual([`ttn: ${kind} ${note?.id ?? inv.id} look-up refused`]);
      expect(await pass(8_000_000)).toEqual(tally({ claimed: 1, lookupRefused: 1 }));
      expect(await pass(12_000_000)).toEqual(tally({ claimed: 1, lookupRefused: 1 }));
      expect(submits).toBe(0);
      expect(await row()).toMatchObject({
        status: "queued",
        lookup_refusals: 3,
        duplicates: 0,
        last_error: "unknown-number",
      });
      const alerts = await alertsFor("ttnLookupRefused", inv.order);
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toMatchObject({
        rule: "R604",
        recipient_role: "accountant",
        entity: "order",
        dedupe_key: `ttnLookupRefused:${note?.id ?? inv.id}`,
        handled_at: null,
      });
      expect(alerts[0]!.details).toEqual({
        invoice_id: inv.id,
        number,
        code: "unknown-number",
        ...(note ? { credit_note_id: note.id } : {}),
      });
      const live = await rows(
        "select payload from core.outbox where topic = 'live' and payload -> 'data' ->> 'alert_id' = $1",
        [alerts[0]!.id],
      );
      expect(live[0]!.payload.data.document_number).toBe(number);
      const accepted = at(16_000_000)();
      expect(await run(ttn, () => accepted)).toEqual(tally({ claimed: 1, accepted: 1 }));
      expect((await alertsFor("ttnLookupRefused", inv.order))[0]).toMatchObject({
        handled_at: accepted,
        handled_by: null,
      });
      expect(await updatesOf(alerts[0]!.id)).toHaveLength(1);
    });
  }

  it("T23 R604 a refused look-up, then TTN does not know it and refuses the submit: the alert is closed by the server", async () => {
    const inv = await invoice();
    const ttn = new FakeTtn();
    ttn.down = true;
    expect(await run(ttn, at())).toEqual(tally({ claimed: 1, unavailable: 1 }));
    ttn.down = false;
    const client = refusing(ttn);
    await run(client, at(4_000_000));
    await run(client, at(8_000_000));
    ttn.rejectNext("bad-schema");
    const refused = at(12_000_000)();
    expect(await run(ttn, () => refused)).toEqual(tally({ claimed: 1, rejected: 1 }));
    const [alert] = await alertsFor("ttnLookupRefused", inv.order);
    expect(alert).toMatchObject({ handled_at: refused, handled_by: null });
    expect(await updatesOf(alert!.id)).toHaveLength(1);
    expect(await alertsFor("ttnRejected", inv.order)).toHaveLength(1);
  });

  it("T23 R604 TTN goes down right after a duplicate answer: the duplicate is counted, and the document is never submitted again", async () => {
    const inv = await invoice();
    const ttn = new FakeTtn();
    await ttn.submit("<x/>", { number: inv.number, sellerTaxId: SELLER });
    let submits = 0;
    let findDown = true;
    const client: TtnClient = {
      find: async () => {
        if (findDown) throw new TtnUnavailableError();
        return null;
      },
      submit: (x, m) => ((submits += 1), ttn.submit(x, m)),
    };
    expect(await run(client, at())).toEqual(tally({ claimed: 1, duplicate: 1 }));
    findDown = false;
    expect(await run(client, at(4_000_000))).toEqual(tally({ claimed: 1, duplicate: 1 }));
    expect(submits).toBe(1);
    expect(await alertsFor("ttnDuplicate", inv.order)).toHaveLength(1);
  });

  for (const [what, error] of [
    ["a refusal", () => new TtnRejectedError("unknown-number")],
    ["any other error", () => new Error("boom")],
  ] as const) {
    it(`T23 R604 find answers ${what} after a duplicate: an unexplained duplicate, never rejected, never submitted again`, async () => {
      const inv = await invoice();
      const ttn = new FakeTtn();
      await ttn.submit("<x/>", { number: inv.number, sellerTaxId: SELLER });
      let submits = 0;
      const client: TtnClient = {
        find: async () => {
          throw error();
        },
        submit: (x, m) => ((submits += 1), ttn.submit(x, m)),
      };
      expect(await run(client, at())).toEqual(tally({ claimed: 1, duplicate: 1 }));
      // a later pass, which only looks it up
      expect(await run(client, at(4_000_000))).toEqual(tally({ claimed: 1, duplicate: 1 }));
      expect(submits).toBe(1);
      expect(await submission(inv.id)).toMatchObject({ status: "queued", duplicates: 2 });
      expect(await alertsFor("ttnDuplicate", inv.order)).toHaveLength(1);
      expect(await alertsFor("ttnRejected", inv.order)).toEqual([]);
    });
  }
});

describe("R602 R604 RV-21: the outbox row of a credit note", () => {
  beforeEach(drain);

  it("R604 a rolled back issue leaves no row", async () => {
    const id = await approved((await invoice()).id);
    const c = db.superClient;
    await c.query("begin");
    await c.query(
      "select set_config('app.user_id', $1, true), set_config('app.role', 'accountant', true)",
      [staff.acc],
    );
    await c.query(ISSUE, [id, nowIso()]);
    expect(await noteRow(id)).toBeDefined();
    await c.query("rollback");
    expect(await noteRow(id)).toBeUndefined();
  });

  it("R604 the migration queues the credit notes issued before it, though the migrator reads none under forced RLS", async () => {
    const inv = await invoice();
    const c = db.superClient;
    await c.query("alter table gestion.credit_notes disable trigger credit_notes_ttn_enqueue");
    const note = await creditNote(inv.id);
    await c.query("alter table gestion.credit_notes enable trigger credit_notes_ttn_enqueue");
    expect(await noteRow(note.id)).toBeUndefined();
    const sqlFile = readFileSync(
      new URL("../../migrations/0114_ttn_credit_notes.sql", import.meta.url),
      "utf8",
    );
    const block = /-- backfill:begin\n([\s\S]*?)-- backfill:end/.exec(sqlFile)![1]!;
    // twice: running it again adds nothing and does not fail
    for (let run_ = 0; run_ < 2; run_++) {
      await c.query("begin");
      await c.query("set local role fastgo_migrator");
      await c.query(block);
      await c.query("commit");
    }
    expect(await noteRow(note.id)).toMatchObject({ status: "queued", attempts: 0 });
  });

  it("R602 RV-21 the customer and the accountant read the row of an issued credit note, a stranger does not; the guard holds the new columns", async () => {
    const inv = await invoice();
    const note = await creditNote(inv.id);
    const select = "select status from gestion.ttn_submissions where credit_note_id = $1";
    const read = (user: string, role: string) => asApp(db, { user, role }, select, [note.id]);
    expect(await read(priv.owner, "individual")).toHaveLength(1);
    expect(await read(staff.acc, "accountant")).toHaveLength(1);
    // a stranger with an issued credit note of their own: they read its row, not this one
    const other = await individual(db);
    const theirs = await creditNote((await invoice({}, other)).id);
    expect(
      await asApp(db, { user: other.owner, role: "individual" }, select, [theirs.id]),
    ).toHaveLength(1);
    expect(await read(other.owner, "individual")).toEqual([]);
    expect(await codeOf(w(select, [note.id]))).toBe("42501");
    const set = (text: string) =>
      db.superClient.query(`update gestion.ttn_submissions set ${text} where credit_note_id = $1`, [
        note.id,
      ]);
    expect(await codeOf(set(`credit_note_id = null, invoice_id = '${inv.id}'`))).toBe("23001");
    expect(await codeOf(set(`invoice_id = '${inv.id}'`))).toBe("23001");
    await set("duplicates = 2");
    expect(await codeOf(set("duplicates = 1"))).toBe("23001");
    const insert = (cols: string, vals: string) =>
      db.superClient.query(
        `insert into gestion.ttn_submissions (${cols}, next_attempt_at) values (${vals}, now())`,
      );
    expect(await codeOf(insert("status", "'queued'"))).toBe("23502");
    expect(await codeOf(insert("credit_note_id", `'${note.id}'`))).toBe("23505");
  });
});

// ---- the accountant sends a refused credit note again (0187) -------------------------------------------------------------------------

const RESEND = "select gestion.resend_credit_note($1::uuid, $2::timestamptz) as id";
const resend = (id: string, when = at()()) =>
  asStaff(staff.acc, "accountant", RESEND, [id, when.toISOString()]);
const resends = (id: string) =>
  rows("select * from gestion.ttn_resends where credit_note_id = $1 order by number", [id]);
/** A credit note TTN has refused. */
async function refusedNote(ttn: FakeTtn) {
  const inv = await acceptedInvoice(ttn);
  const note = await creditNote(inv.id);
  ttn.rejectNext("bad-credit");
  expect(await run(ttn, at())).toEqual(tally({ claimed: 1, rejected: 1 }));
  return { inv, note };
}

describe("T23 FIN-04 R602 R604: a refused credit note is sent again", () => {
  beforeEach(drain);

  it("R602 R604 the refusal is kept, the alert closed by the server, and it is sent once under the same number", async () => {
    const ttn = new FakeTtn();
    const { inv, note } = await refusedNote(ttn);
    const refused = (await noteRow(note.id))!;
    const [alert] = await alertsFor("ttnCreditNoteRejected", inv.order);
    const when = at(1000)();
    await resend(note.id, when);
    expect(await resends(note.id)).toEqual([
      expect.objectContaining({
        number: 1,
        reject_code: "bad-credit",
        teif: refused.teif,
        requested_by: staff.acc,
        requested_at: when,
      }),
    ]);
    expect(await noteRow(note.id)).toMatchObject({
      status: "queued",
      attempts: 1,
      resends: 1,
      lookup_refusals: 0,
      next_attempt_at: when,
      teif: null,
      reject_code: null,
      last_error: null,
    });
    expect((await alertsFor("ttnCreditNoteRejected", inv.order))[0]).toMatchObject({
      handled_at: when,
      handled_by: null,
    });
    expect(await updatesOf(alert!.id)).toHaveLength(1);
    expect(await run(ttn, at(2000))).toEqual(tally({ claimed: 1, accepted: 1 }));
    expect(once(ttn.received, note.number)).toBe(1);
    expect((await noteRow(note.id))!.teif).toContain(
      `<DocumentIdentifier>${note.number}</DocumentIdentifier>`,
    );
  });

  it("T23 R604 TTN has the number in fact: the resend records its answer and submits nothing", async () => {
    const ttn = new FakeTtn();
    const { note } = await refusedNote(ttn);
    await ttn.submit("<x/>", { number: note.number, sellerTaxId: SELLER });
    await resend(note.id);
    let submits = 0;
    const client: TtnClient = {
      find: (n) => ttn.find(n),
      submit: (x, m) => ((submits += 1), ttn.submit(x, m)),
    };
    expect(await run(client, at(2000))).toEqual(tally({ claimed: 1, accepted: 1 }));
    expect(submits).toBe(0);
    expect((await noteRow(note.id))!.status).toBe("accepted");
  });

  it("R604 refused a second time: a new open alert, and it can be sent again", async () => {
    const ttn = new FakeTtn();
    const { inv, note } = await refusedNote(ttn);
    await resend(note.id);
    ttn.rejectNext("bad-again");
    expect(await run(ttn, at(2000))).toEqual(tally({ claimed: 1, rejected: 1 }));
    const alerts = await rows(
      "select * from gestion.staff_alerts where kind = 'ttnCreditNoteRejected' and entity_id = $1 order by dedupe_key",
      [inv.order],
    );
    expect(alerts.map((a) => [a.dedupe_key, a.handled_at === null])).toEqual([
      [`ttnCreditNoteRejected:${note.id}`, false],
      [`ttnCreditNoteRejected:${note.id}:1`, true],
    ]);
    await resend(note.id, at(3000)());
    expect((await resends(note.id)).map((r) => [r.number, r.reject_code])).toEqual([
      [1, "bad-credit"],
      [2, "bad-again"],
    ]);
    expect(await run(ttn, at(4000))).toEqual(tally({ claimed: 1, accepted: 1 }));
    expect(once(ttn.received, note.number)).toBe(1);
  });

  it("R604 a refused look-up after a resend has its own alert key", async () => {
    const ttn = new FakeTtn();
    const { inv, note } = await refusedNote(ttn);
    await resend(note.id);
    const client = refusing(ttn);
    await run(client, at(4_000_000));
    await run(client, at(8_000_000));
    expect((await alertsFor("ttnLookupRefused", inv.order)).map((a) => a.dedupe_key)).toEqual([
      `ttnLookupRefused:${note.id}:1`,
    ]);
    await run(ttn, at(12_000_000));
    expect((await alertsFor("ttnLookupRefused", inv.order))[0]!.handled_at).not.toBeNull();
  });

  it("R602 the guard: rejected goes back to queued only as a resend of a credit note; resends and refusals do not move otherwise", async () => {
    const ttn = new FakeTtn();
    const { note } = await refusedNote(ttn);
    const set = (text: string, where = "credit_note_id", id = note.id) =>
      db.superClient.query(`update gestion.ttn_submissions set ${text} where ${where} = $1`, [id]);
    const back =
      "status = 'queued', resends = 1, teif = null, reject_code = null, last_error = null, lookup_refusals = 0";
    for (const bad of [
      "status = 'queued', reject_code = null",
      back.replace("resends = 1", "resends = 2"),
      back.replace("teif = null", "teif = 'x'"),
      back.replace("lookup_refusals = 0", "lookup_refusals = 1"),
      `${back}, attempts = 0`,
      `${back}, duplicates = 1`,
      "resends = 1",
      "teif = null",
    ])
      expect(await codeOf(set(bad)), bad).toBe("23001");
    const inv = await invoice();
    ttn.rejectNext("bad-schema");
    await run(ttn, at(1000));
    expect(await codeOf(set(back, "invoice_id", inv.id))).toBe("23001");
    const open = await invoice();
    expect(await codeOf(set("resends = 1", "invoice_id", open.id))).toBe("23001");
    await set("lookup_refusals = 2", "invoice_id", open.id);
    expect(await codeOf(set("lookup_refusals = 1", "invoice_id", open.id))).toBe("23001");
    await set(back);
  });

  it("R602 gestion.ttn_resends is append only, and the app has no right on it", async () => {
    const ttn = new FakeTtn();
    const { note } = await refusedNote(ttn);
    await resend(note.id);
    for (const text of [
      "update gestion.ttn_resends set reject_code = 'x'",
      "delete from gestion.ttn_resends",
      "truncate gestion.ttn_resends",
    ])
      expect(await codeOf(db.superClient.query(text)), text).toBe("23001");
    expect(
      await codeOf(
        asApp(db, { user: staff.acc, role: "accountant" }, "select 1 from gestion.ttn_resends", []),
      ),
    ).toBe("42501");
  });
});
