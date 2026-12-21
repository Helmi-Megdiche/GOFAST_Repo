/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Db } from "../db/index.ts";
import { FakeTtn } from "../invoices/ttn/fake-ttn.ts";
import type { TtnClient } from "../invoices/ttn/client.ts";
import type { TeifSigner } from "../invoices/ttn/signer.ts";
import { runTtnOutbox, type TtnRun } from "../invoices/ttn/run-ttn.ts";
import { UnsignedSigner } from "../invoices/ttn/signer.ts";
import { InvoicesRepo } from "../invoices/invoices.repo.ts";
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
async function invoice(o: OrderSeed = {}): Promise<{ id: string; number: string; order: string }> {
  const seeded = await seedOrder(db, merchants, priv, { segment: "b2c", ...o });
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
  extra: { sendFrom?: Date; callTimeoutMs?: number; log?: (l: string) => void } = {},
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
    expect((await new InvoicesRepo(appDb).get(actor, inv.id))?.el_fatoora).toEqual({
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
    const detail = await new InvoicesRepo(appDb).get(actor, inv.id);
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
      "select invoice_id, attempts from gestion.ttn_claim($1::timestamptz, $2::timestamptz, 20, 300)",
      [t, EPOCH.toISOString()],
      "fastgo_worker",
    );
    expect(claimed.map((r) => r.invoice_id)).toEqual([inv.id]);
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
      "select invoice_id from gestion.ttn_claim($1::timestamptz, $2::timestamptz, 20, 300)",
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
    expect((await new InvoicesRepo(appDb).get(actor, inv.id))?.el_fatoora?.status).toBe("rejected");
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
    expect((await new InvoicesRepo(appDb).get(actor, inv.id))?.el_fatoora?.status).toBe("notSent");
    // the date was a mistake: corrected, the row is queued again and is sent
    await run(ttn, at(86_400_000));
    expect((await submission(inv.id)).status).toBe("accepted");
    expect(once(ttn.received, inv.number)).toBe(1);
  });
});

/** The worker's SQL, as the `fastgo_worker` login. */
const w = (text: string, params: unknown[] = []) => asApp(db, null, text, params, "fastgo_worker");
const claimSql =
  "select invoice_id, attempts, teif from gestion.ttn_claim($1::timestamptz, $2::timestamptz, 20, $3::int)";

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
    expect(await run(real, at(400_000))).toEqual(tally({ claimed: 1, accepted: 1 }));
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
    expect(await run(noFind, at())).toEqual(tally({ claimed: 1, local: 1 }));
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
    expect(first.map((r) => [r.invoice_id, r.attempts])).toEqual([[inv.id, 1]]);
    const t2 = new Date(t.getTime() + 301_000);
    const second = await w(claimSql, [t2.toISOString(), EPOCH.toISOString(), 300]);
    expect(second.map((r) => [r.invoice_id, r.attempts])).toEqual([[inv.id, 2]]);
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

  it("T23 R604 a call that never answers is cut by the timeout: TTN unavailable, back to the queue, one ttnDown alert", async () => {
    await db.superClient.query("delete from gestion.staff_alerts where kind = 'ttnDown'");
    const inv = await invoice();
    const hung: TtnClient = {
      find: () => new Promise(() => {}),
      submit: () => new Promise(() => {}),
    };
    expect(await run(hung, at(), { callTimeoutMs: 50 })).toEqual(
      tally({ claimed: 1, unavailable: 1 }),
    );
    expect(await submission(inv.id)).toMatchObject({
      status: "queued",
      last_error: "TtnTimeoutError",
    });
    expect(await rows("select 1 from gestion.staff_alerts where kind = 'ttnDown'")).toHaveLength(1);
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
