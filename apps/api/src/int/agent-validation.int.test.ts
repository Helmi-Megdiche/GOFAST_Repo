/* eslint-disable @typescript-eslint/no-explicit-any -- the answers are read as plain JSON */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MemoryFileStore } from "../files/file-store.ts";
import { PROVISIONAL } from "../provisional.ts";
import { type Env, type Res, ORIGIN, startDelivery } from "./driver-delivery-setup.ts";
import { readyDriver } from "./driver-ready.ts";

// LIV-07, R401, T15 (regles.md section 4: "à défaut, un agent valide au téléphone, avec signature et photo"), 0111. Fake names, fake phones.

const GOOD = "4821";
const BAD = "0000";
const AGENT_LEVEL = "codeOrAgentPhoneWithSignatureAndPhoto";
const files = new MemoryFileStore();
let env: Env;
beforeAll(async () => {
  env = await startDelivery({ files });
}, 240_000);
afterAll(async () => {
  await env?.stop();
});

type D = { id: string; bearer: string };
type S = { id: string; cookie: string };

/** An arrived delivery mission with `n` parcels in transit at the agent level (a COD order's level, set directly), each with a known code. */
async function ready(n = 1, level: string = AGENT_LEVEL) {
  const d: D = await env.driver();
  const m = await env.arrivedWithCodes(d, n);
  for (const p of m.parcels) await env.setCode(p, GOOD);
  await env.q("update core.parcels set proof_level = $2 where id = any ($1::uuid[])", [
    m.parcels,
    level,
  ]);
  return { d, ...m };
}
const post = (s: S, url: string, payload: unknown): Promise<Res> =>
  env.app.inject({
    method: "POST",
    url,
    remoteAddress: "10.40.0.1",
    payload: payload as object,
    headers: { cookie: `session=${s.cookie}`, origin: ORIGIN, "idempotency-key": randomUUID() },
  }) as unknown as Promise<Res>;
const ask = (d: D, parcel: string): Promise<Res> =>
  env.app.inject({
    method: "POST",
    url: `/v1/parcels/${parcel}/validation-requests`,
    remoteAddress: "127.0.0.1",
    headers: { authorization: `Bearer ${d.bearer}` },
  }) as unknown as Promise<Res>;
const validate = async (parcel: string, request_id: string, who?: S) =>
  post(who ?? (await env.staff("agent")), `/v1/parcels/${parcel}/delivery-validation`, {
    request_id,
  });
const detail = async (parcel: string) => {
  const res = await env.staffGet(await env.staff("customer_service"), `/v1/parcels/${parcel}`);
  expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
  return res.json();
};
const requestId = async (parcel: string) =>
  (await detail(parcel)).agent_validation.request_id as string;
/** The driver asks and an agent validates. */
async function validated(d: D, parcel: string) {
  expect((await ask(d, parcel)).statusCode).toBe(200);
  const agent = await env.staff("agent");
  const res = await validate(parcel, await requestId(parcel), agent);
  expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
  return agent;
}
const sigBody = async (d: D, mission: string, o: Record<string, unknown> = {}) => ({
  event_id: randomUUID(),
  occurred_at: env.iso(),
  client_sent_at: env.iso(),
  proof: {
    kind: "signatureAndPhoto",
    signature_photo_id: await env.photo(d.id, mission),
    photo_id: await env.photo(d.id, mission),
  },
  ...o,
});
const photoBody = async (d: D, mission: string) => ({
  event_id: randomUUID(),
  occurred_at: env.iso(),
  client_sent_at: env.iso(),
  position: { lat: 36.8065, lng: 10.1815, accuracy_m: 10 },
  proof: { kind: "photo", photo_id: await env.photo(d.id, mission) },
});
const refusal = (res: Res) => [
  res.statusCode,
  res.json().error?.fields?.[0]?.name,
  res.json().error?.fields?.[0]?.reason,
];
const KIND_REFUSED = [422, "proof.kind", "proofKindNotAllowed"];
const parcelStatus = async (id: string) =>
  (await env.one("select status from core.parcels where id = $1", [id])).status as string;
const count = async (text: string, values: unknown[] = []) =>
  Number((await env.one(`select count(*) as n from ${text}`, values)).n);
const validations = (parcel: string) =>
  env
    .q("select * from core.agent_validations where parcel_id = $1 order by requested_at", [parcel])
    .then((r) => r.rows);
const requestAlerts = (parcel: string) =>
  env
    .q(
      "select kind, rule, recipient_role, driver_id, entity from gestion.staff_alerts where kind = 'agentValidationRequested' and entity_id = $1",
      [parcel],
    )
    .then((r) => r.rows);
const proofRows = (parcel: string) =>
  env
    .q(
      "select kind, code_verified, captured_at, validated_by, file_id is not null as has_file from core.proofs where parcel_id = $1 order by kind",
      [parcel],
    )
    .then((r) => r.rows);
const gate = (parcel: string) =>
  env.q("update core.delivery_codes set failed_attempts = $2 where parcel_id = $1", [
    parcel,
    PROVISIONAL.proofCodeLimit,
  ]);
const fail = async (d: D, mission: string, parcels: string[]) => {
  const entries = [];
  for (const parcel_id of parcels)
    entries.push({
      parcel_id,
      reason_code: "recipientAbsent",
      photo_id: await env.photo(d.id, mission),
      offline_failed_attempts: 0,
    });
  return env.event(d, mission, { type: "deliveryFailed", parcels: entries });
};

/** Runs `first` then `second` while the order row is held, so both wait on it and `first` gets it first. */
async function inOrder(order: string, first: () => Promise<Res>, second: () => Promise<Res>) {
  const holder = new pg.Client({ connectionString: env.url("postgres") });
  await holder.connect();
  const waiting = async (n: number) => {
    for (let i = 0; i < 400; i += 1) {
      // the activity view is kept for the length of a transaction: read it afresh
      await holder.query("select pg_stat_clear_snapshot()");
      const found = await holder.query(
        "select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
      );
      if (found.rows.length >= n) return;
      await new Promise((done) => setTimeout(done, 25));
    }
    throw new Error(`${n} requests never waited on the order`);
  };
  try {
    await holder.query("begin");
    await holder.query("select 1 from core.orders where id = $1 for no key update", [order]);
    const a = first();
    await waiting(1);
    const b = second();
    await waiting(2);
    await holder.query("commit");
    return await Promise.all([a, b]);
  } finally {
    await holder.end();
  }
}

describe("T15 LIV-07 R401 the agent validates by phone", () => {
  it("T15 LIV-07 a COD parcel: no proof without a code until an agent validated, then signature and photo hand it over, with the agent on an agentPhone proof and the cash as with a code", async () => {
    const d: D = await env.driver();
    const m = await env.arrivedWithCodes(d, 1, { merchant: true, cods: [25_000] });
    const p = m.parcels[0]!;
    for (const body of [await photoBody(d, m.mission), await sigBody(d, m.mission)])
      expect(refusal(await env.proof(d, p, body))).toEqual(KIND_REFUSED);
    expect(await parcelStatus(p)).toBe("in_transit");

    const asked = await ask(d, p);
    expect([asked.statusCode, asked.json()]).toEqual([
      200,
      { requested_at: env.iso(), validated_at: null },
    ]);
    expect(await requestAlerts(p)).toEqual([
      {
        kind: "agentValidationRequested",
        rule: "R401",
        recipient_role: "agent",
        driver_id: d.id,
        entity: "parcel",
      },
    ]);
    // waiting is not validated
    expect(refusal(await env.proof(d, p, await sigBody(d, m.mission)))).toEqual(KIND_REFUSED);
    const item = async () =>
      (await env.list(d)).json().items.find((x: any) => x.id === m.mission).parcels.items[0];
    expect((await item()).agent_validation).toEqual({
      requested_at: env.iso(),
      validated_at: null,
    });
    const before = await detail(p);
    expect(before.agent_validation).toEqual({
      request_id: expect.any(String),
      requested_at: env.iso(),
      driver_name: "Karim Ben Salah",
      validated_at: null,
      validated_by_name: null,
      used_at: null,
      open: true,
    });

    env.clock.now += 60_000;
    const agent = await env.staff("agent");
    const done = await validate(p, before.agent_validation.request_id, agent);
    expect([done.statusCode, done.json()]).toEqual([
      200,
      {
        ...before.agent_validation,
        validated_at: env.iso(),
        validated_by_name: "Test",
        open: false,
      },
    ]);
    const validatedAt = env.iso();
    expect(await parcelStatus(p)).toBe("in_transit");
    expect((await item()).agent_validation.validated_at).toBe(validatedAt);
    expect((await ask(d, p)).json().validated_at).toBe(validatedAt);

    env.clock.now += 60_000;
    const res = await env.proof(d, p, await sigBody(d, m.mission));
    expect([res.statusCode, res.json()]).toEqual([
      200,
      { parcel_id: p, proof_status: "verified", reason: null, mission_status: "finished" },
    ]);
    expect(await parcelStatus(p)).toBe("handed_over");
    const rows = await proofRows(p);
    expect(rows.map((r) => [r.kind, r.has_file, r.code_verified, r.validated_by])).toEqual([
      ["agentPhone", false, false, agent.id],
      ["photo", true, false, null],
      ["signature", true, false, null],
    ]);
    expect((rows[0]!.captured_at as Date).toISOString()).toBe(validatedAt);
    expect((await validations(p))[0]!.used_at.toISOString()).toBe(env.iso());
    expect((await detail(p)).agent_validation).toMatchObject({ used_at: env.iso(), open: false });

    // the same delivery with a right code writes the same cash
    const other: D = await env.driver();
    const byCode = await env.arrivedWithCodes(other, 1, { merchant: true, cods: [25_000] });
    await env.setCode(byCode.parcels[0]!, GOOD);
    expect((await env.proof(other, byCode.parcels[0]!, env.proofBody(GOOD))).statusCode).toBe(200);
    const cash = async (mission: string) =>
      (
        await env.q(
          "select kind, expected_millimes, collected_millimes from gestion.cash_entries where mission_id = $1 order by kind",
          [mission],
        )
      ).rows;
    expect(await cash(m.mission)).toEqual(await cash(byCode.mission));
    expect(await cash(m.mission)).not.toEqual([]);
  });

  it("T15 LIV-07 asking twice answers the first request with one alert; validating twice keeps the first person and writes nothing", async () => {
    const { d, parcels } = await ready(1);
    const p = parcels[0]!;
    const first = await ask(d, p);
    env.clock.now += 60_000;
    expect((await ask(d, p)).json()).toEqual(first.json());
    expect((await validations(p)).length).toBe(1);
    expect((await requestAlerts(p)).length).toBe(1);
    const id = await requestId(p);
    const one = await env.staff("operations");
    const a = await validate(p, id, one);
    env.clock.now += 60_000;
    const b = await validate(p, id, await env.staff("admin"));
    expect([b.statusCode, b.json()]).toEqual([200, a.json()]);
    expect((await validations(p))[0]!.validated_by).toBe(one.id);
    expect(await count("gestion.audit_events where entity_id = $1", [p])).toBe(1);
  });

  it("T15 LIV-07 the validation writes an audit row and one driver.mission live row for the driver", async () => {
    const { d, mission, parcels, order } = await ready(1);
    const p = parcels[0]!;
    await ask(d, p);
    const id = await requestId(p);
    const live = () =>
      env
        .q(
          "select payload from core.outbox where topic = 'live' and payload->>'name' = 'driver.mission' and payload->'data'->>'mission_id' = $1 order by created_at",
          [mission],
        )
        .then((r) => r.rows);
    const before = await live();
    const agent = await env.staff("agent");
    await validate(p, id, agent);
    const after = await live();
    expect(after.length).toBe(before.length + 1);
    // the same payload as the trigger of 0061
    expect(after).toContainEqual({
      payload: {
        name: "driver.mission",
        data: { mission_id: mission, kind: "delivery", status: "arrived", expires_at: null },
        audience: { accounts: [d.id] },
      },
    });
    const audit = await env.one(
      "select actor_id, actor_role, action, entity, details from gestion.audit_events where entity_id = $1",
      [p],
    );
    expect(audit).toEqual({
      actor_id: agent.id,
      actor_role: "agent",
      action: "deliveryValidated",
      entity: "parcel",
      details: {
        order_id: order,
        parcel_id: p,
        mission_id: mission,
        request_id: id,
        driver_id: d.id,
      },
    });
  });

  it("T15 LIV-07 a validation is for one parcel: the other parcel of the same order needs its own", async () => {
    const { d, mission, parcels } = await ready(2);
    await validated(d, parcels[0]!);
    expect(refusal(await env.proof(d, parcels[1]!, await sigBody(d, mission)))).toEqual(
      KIND_REFUSED,
    );
    expect((await env.proof(d, parcels[0]!, await sigBody(d, mission))).statusCode).toBe(200);
    expect(await parcelStatus(parcels[1]!)).toBe("in_transit");
  });

  it("T15 LIV-07 R401 a COD parcel already handed over through its validation answers the state, as at any level, while the mission is still arrived", async () => {
    const { d, mission, parcels } = await ready(2);
    const p = parcels[0]!;
    await validated(d, p);
    env.clock.now += 1000;
    expect((await env.proof(d, p, await sigBody(d, mission))).json()).toMatchObject({
      proof_status: "verified",
      mission_status: "arrived",
    });
    const agentProofs = () =>
      count("core.proofs where parcel_id = $1 and kind = 'agentPhone'", [p]);
    env.clock.now += 1000;
    const again = await env.proof(d, p, await sigBody(d, mission));
    expect([again.statusCode, again.json()]).toEqual([
      200,
      { parcel_id: p, proof_status: "rejected", reason: "missionEnded", mission_status: "arrived" },
    ]);
    expect(await agentProofs()).toBe(1);
    // a lone photo is still no kind of this level
    expect(refusal(await env.proof(d, p, await photoBody(d, mission)))).toEqual(KIND_REFUSED);
  });

  it("T15 LIV-07 BO-05 a request and a validation each tell the staff screens to read the parcel again, with an unchanged status", async () => {
    const { d, parcels, order } = await ready(1);
    const p = parcels[0]!;
    const unchanged = () =>
      env
        .q(
          "select payload from core.outbox where topic = 'live' and payload->>'name' = 'parcel.status' and payload->'data'->>'parcel_id' = $1 and payload->'data'->>'status' = payload->'data'->>'from_status'",
          [p],
        )
        .then((r) => r.rows.map((x) => x.payload));
    const expected = {
      name: "parcel.status",
      data: { parcel_id: p, order_id: order, status: "in_transit", from_status: "in_transit" },
      audience: { roles: ["agent", "operations", "logistics", "customer_service", "admin"] },
    };
    await ask(d, p);
    expect(await unchanged()).toEqual([expected]);
    await ask(d, p);
    expect(await unchanged()).toHaveLength(1);
    const id = await requestId(p);
    await validate(p, id);
    expect(await unchanged()).toEqual([expected, expected]);
    await validate(p, id);
    expect(await unchanged()).toHaveLength(2);
  });

  it("T15 LIV-07 a new try needs a new request and a new validation (R501)", async () => {
    const { d, mission, parcels, order } = await ready(1);
    const p = parcels[0]!;
    await validated(d, p);
    expect((await fail(d, mission, [p])).statusCode).toBe(200);
    env.clock.now += 60_000;
    expect(
      (
        await post(await env.staff("operations"), `/v1/parcels/${p}/retry`, {
          from: "delivery_failed",
        })
      ).statusCode,
    ).toBe(200);
    const next: D = await env.driver();
    await readyDriver(env.q, next.id, { seen: env.iso() });
    const assigned = await post(await env.staff("logistics"), "/v1/dispatch/assignments", {
      order_id: order,
      driver_id: next.id,
    });
    expect(assigned.statusCode, JSON.stringify(assigned.json())).toBe(201);
    const m2 = assigned.json().mission_id as string;
    env.clock.now += 60_000;
    expect((await env.accept(next, m2)).statusCode).toBe(200);
    env.clock.now += 60_000;
    expect((await env.event(next, m2, { type: "arrived" })).statusCode).toBe(200);
    // the request of the first try is not the latest try's
    expect((await detail(p)).agent_validation).toBeNull();
    expect(refusal(await env.proof(next, p, await sigBody(next, m2)))).toEqual(KIND_REFUSED);
    const again = await ask(next, p);
    expect(again.json()).toEqual({ requested_at: env.iso(), validated_at: null });
    expect((await validations(p)).length).toBe(2);
    expect((await requestAlerts(p)).length).toBe(2);
    expect(refusal(await env.proof(next, p, await sigBody(next, m2)))).toEqual(KIND_REFUSED);
  });

  it("T15 LIV-07 a used validation cannot serve again, and the replay of the proof answers verified and adds no row", async () => {
    const { d, mission, parcels } = await ready(2);
    const p = parcels[0]!;
    await validated(d, p);
    const body = await sigBody(d, mission);
    const first = await env.proof(d, p, body);
    expect(first.json().proof_status).toBe("verified");
    const rows = (await proofRows(p)).length;
    const replay = await env.proof(d, p, body);
    expect([replay.statusCode, replay.json()]).toEqual([200, first.json()]);
    expect((await proofRows(p)).length).toBe(rows);
    // the parcel back on the road by hand: the used validation opens nothing
    await env.q("update core.parcels set status = 'in_transit' where id = $1", [p]);
    expect(refusal(await env.proof(d, p, await sigBody(d, mission)))).toEqual(KIND_REFUSED);
  });

  it("T15 LIV-07 a request before the arrival is 409 illegalMove; a validation after deliveryFailed is 409 requestOver", async () => {
    const d: D = await env.driver();
    const m = await env.delivery(d.id, { n: 1 });
    await env.q("update core.parcels set proof_level = $2 where id = $1", [
      m.parcels[0],
      AGENT_LEVEL,
    ]);
    expect((await env.accept(d, m.mission)).statusCode).toBe(200);
    expect(refusal(await ask(d, m.parcels[0]!))).toEqual([409, "status", "illegalMove"]);
    expect(await validations(m.parcels[0]!)).toEqual([]);

    const r = await ready(1);
    const p = r.parcels[0]!;
    await ask(r.d, p);
    const id = await requestId(p);
    expect((await fail(r.d, r.mission, [p])).statusCode).toBe(200);
    expect((await detail(p)).agent_validation.open).toBe(false);
    expect(refusal(await validate(p, id))).toEqual([409, "status", "requestOver"]);
    expect((await validations(p))[0]!.validated_at).toBeNull();
    expect(await count("gestion.audit_events where entity_id = $1", [p])).toBe(0);
    // the request is answered as it is (replay by state), with no second alert
    expect((await ask(r.d, p)).statusCode).toBe(200);
    expect((await requestAlerts(p)).length).toBe(1);
  });

  it("T15 LIV-07 an unknown request, a request of another parcel and an unknown parcel are 404; so is another driver", async () => {
    const { d, parcels } = await ready(2);
    await ask(d, parcels[0]!);
    const id = await requestId(parcels[0]!);
    expect((await validate(parcels[0]!, randomUUID())).statusCode).toBe(404);
    expect((await validate(parcels[1]!, id)).statusCode).toBe(404);
    expect((await validate(randomUUID(), id)).statusCode).toBe(404);
    const other: D = await env.driver();
    expect((await ask(other, parcels[0]!)).statusCode).toBe(404);
    expect((await ask(d, randomUUID())).statusCode).toBe(404);
    expect((await validations(parcels[0]!))[0]!.validated_at).toBeNull();
  });

  it("T15 R401 a photo-level parcel, no gate: the driver may ask, and the validated signature and photo use the validation up, with the agent on an agentPhone proof", async () => {
    const { d, mission, parcels } = await ready(1, "codeOrPhotoWithPosition");
    const p = parcels[0]!;
    const agent = await validated(d, p);
    env.clock.now += 1000;
    const res = await env.proof(d, p, await sigBody(d, mission));
    expect([res.statusCode, res.json().proof_status]).toEqual([200, "verified"]);
    expect((await proofRows(p)).map((r) => [r.kind, r.validated_by])).toEqual([
      ["agentPhone", agent.id],
      ["photo", null],
      ["signature", null],
    ]);
    expect((await validations(p))[0]!.used_at.toISOString()).toBe(env.iso());
  });

  it("T15 R401 a lone photo at a photo level leaves the validation unused and writes no agentPhone row", async () => {
    const { d, mission, parcels } = await ready(1, "codeOrPhotoWithPosition");
    const p = parcels[0]!;
    await validated(d, p);
    expect((await env.proof(d, p, await photoBody(d, mission))).json().proof_status).toBe(
      "verified",
    );
    expect((await proofRows(p)).map((r) => r.kind)).toEqual(["photo"]);
    expect((await validations(p))[0]!.used_at).toBeNull();
  });

  it("T15 R401 behind the gate only a validated signature and photo pass", async () => {
    const { d, mission, parcels } = await ready(1, "codeOrPhotoWithPosition");
    const p = parcels[0]!;
    await gate(p);
    expect(refusal(await env.proof(d, p, await sigBody(d, mission)))).toEqual([
      422,
      "proof.kind",
      "agentRequired",
    ]);
    await validated(d, p);
    expect(refusal(await env.proof(d, p, await photoBody(d, mission)))).toEqual([
      422,
      "proof.kind",
      "agentRequired",
    ]);
    expect(refusal(await env.proof(d, p, env.proofBody(GOOD)))).toEqual([
      422,
      "proof.code",
      "agentRequired",
    ]);
    const res = await env.proof(d, p, await sigBody(d, mission));
    expect(res.json().proof_status).toBe("verified");
    expect((await proofRows(p)).map((r) => r.kind)).toEqual(["agentPhone", "photo", "signature"]);
  });

  it("T15 R401 a wrong code checked offline gates a COD parcel, and the validation opens it", async () => {
    const { d, mission, parcels } = await ready(1);
    const p = parcels[0]!;
    await env.proof(d, p, env.proofBody(BAD, { proof: { checked_offline: true } }));
    env.clock.now += 1000;
    await validated(d, p);
    env.clock.now += 1000;
    expect((await env.proof(d, p, await sigBody(d, mission))).json().proof_status).toBe("verified");
  });

  it("T15 a validation not needed by the proof stays unused and writes no agentPhone row", async () => {
    const { d, parcels } = await ready(1);
    const p = parcels[0]!;
    await validated(d, p);
    expect((await env.proof(d, p, env.proofBody(GOOD))).json().proof_status).toBe("verified");
    expect((await proofRows(p)).map((r) => r.kind)).toEqual(["code"]);
    expect((await validations(p))[0]!.used_at).toBeNull();
  });

  it("T15 R402 a time rejection leaves the validation usable", async () => {
    const { d, mission, parcels } = await ready(1);
    const p = parcels[0]!;
    await validated(d, p);
    const rejected = await env.proof(
      d,
      p,
      await sigBody(d, mission, { client_sent_at: env.iso(-3_600_000) }),
    );
    expect(rejected.json()).toMatchObject({ proof_status: "rejected", reason: "clockUntrusted" });
    expect((await validations(p))[0]!.used_at).toBeNull();
    expect((await proofRows(p)).map((r) => r.kind)).toEqual(["photo", "signature"]);
    env.clock.now += 1000;
    expect((await env.proof(d, p, await sigBody(d, mission))).json().proof_status).toBe("verified");
    expect((await validations(p))[0]!.used_at).not.toBeNull();
  });

  it.each(["a signature and photo with its own validation", "a code checked offline"])(
    "T15 R402 a phone 2 minutes slow hands A over through a validation, then B (%s) 40 s later: both verified, no alert",
    async (second) => {
      const { d, mission, parcels } = await ready(2);
      const [a, b] = [parcels[0]!, parcels[1]!];
      const slow = () => env.iso(-120_000);
      // the phone's time 2 minutes back is still after the arrival
      env.clock.now += 600_000;
      await validated(d, a);
      if (second !== "a code checked offline") await validated(d, b);
      env.clock.now += 10_000;
      // the images keep the phone's time, the agent's proof the time of the validation
      const atPhoneTime = async (p: string, occurred: string) => {
        const at = (await proofRows(p)).map((r) => [r.kind, (r.captured_at as Date).toISOString()]);
        const validatedAt = (await validations(p))[0]!.validated_at.toISOString();
        expect(validatedAt).not.toBe(occurred);
        expect(at).toEqual([
          ["agentPhone", validatedAt],
          ["photo", occurred],
          ["signature", occurred],
        ]);
      };
      const firstAt = slow();
      const first = await env.proof(
        d,
        a,
        await sigBody(d, mission, { occurred_at: firstAt, client_sent_at: firstAt }),
      );
      expect(first.json()).toMatchObject({ proof_status: "verified", reason: null });
      await atPhoneTime(a, firstAt);
      env.clock.now += 40_000;
      const times = { occurred_at: slow(), client_sent_at: slow() };
      const next = await env.proof(
        d,
        b,
        second === "a code checked offline"
          ? env.proofBody(GOOD, { ...times, proof: { checked_offline: true } })
          : await sigBody(d, mission, times),
      );
      expect(next.json()).toMatchObject({ proof_status: "verified", reason: null });
      if (second !== "a code checked offline") await atPhoneTime(b, times.occurred_at);
      expect([await parcelStatus(a), await parcelStatus(b)]).toEqual([
        "handed_over",
        "handed_over",
      ]);
      expect(
        await count("gestion.staff_alerts where driver_id = $1 and kind = 'proofRejected'", [d.id]),
      ).toBe(0);
    },
  );

  it("T15 R404 the request is not a fault of the driver", async () => {
    await env.q("update core.pricing_settings set driver_alerts_escalate_count = 2");
    try {
      const { d, parcels } = await ready(2);
      expect((await ask(d, parcels[0]!)).statusCode).toBe(200);
      // one real proof alert
      await env.proof(d, parcels[1]!, env.proofBody(BAD, { proof: { checked_offline: true } }));
      expect(
        await count("gestion.staff_alerts where driver_id = $1 and kind = 'driverAlertsRepeated'", [
          d.id,
        ]),
      ).toBe(0);
    } finally {
      await env.q("update core.pricing_settings set driver_alerts_escalate_count = 3");
    }
  });

  it("T15 the roles of both routes: only a driver asks, only an agent, operations or admin validates", async () => {
    const { d, parcels } = await ready(1);
    const p = parcels[0]!;
    for (const role of ["agent", "operations", "admin", "individual"])
      expect(
        (await post(await env.staff(role), `/v1/parcels/${p}/validation-requests`, undefined))
          .statusCode,
        role,
      ).toBe(403);
    await ask(d, p);
    const id = await requestId(p);
    for (const role of ["logistics", "customer_service", "accountant", "management", "individual"])
      expect((await validate(p, id, await env.staff(role))).statusCode, role).toBe(403);
    const asDriver = await env.app.inject({
      method: "POST",
      url: `/v1/parcels/${p}/delivery-validation`,
      remoteAddress: "127.0.0.1",
      payload: { request_id: id },
      headers: { authorization: `Bearer ${d.bearer}` },
    });
    // a staff route takes the cookie only: the driver's bearer is no session there
    expect(asDriver.statusCode).toBe(401);
    expect((await validations(p))[0]!.validated_at).toBeNull();
  });

  it("T56 RV-04 fastgo_app reads and writes no validation directly, and the definer checks the stored role", async () => {
    const { d, parcels } = await ready(1);
    await ask(d, parcels[0]!);
    const app = new pg.Client({ connectionString: env.url("fastgo_app") });
    await app.connect();
    try {
      for (const text of [
        "select * from core.agent_validations",
        "update core.agent_validations set used_at = null",
        "delete from core.agent_validations",
        "insert into core.agent_validations (parcel_id, mission_id, driver_id, requested_at) values (gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), now())",
      ])
        await expect(app.query(text), text).rejects.toThrow(/permission denied/);
      // a session that claims the role of an agent while its account is a driver
      await app.query("begin");
      await app.query(
        "select set_config('app.user_id', $1, true), set_config('app.role', 'agent', true)",
        [d.id],
      );
      await expect(
        app.query("select core.validate_delivery($1, $2, now())", [
          parcels[0],
          await requestId(parcels[0]!),
        ]),
      ).rejects.toThrow(/forbidden/);
      await app.query("rollback");
    } finally {
      await app.end();
    }
  });

  it("T15 SUI-05 the sender reads the signature and the photo, never the agent; the agentPhone row has no image", async () => {
    const { d, mission, parcels, order } = await ready(1);
    const p = parcels[0]!;
    await validated(d, p);
    const body = await sigBody(d, mission);
    expect((await env.proof(d, p, body)).statusCode).toBe(200);
    const owner = (await env.one("select created_by from core.orders where id = $1", [order]))
      .created_by as string;
    const sender = await env.session(owner);
    const res = await env.staffGet(sender, `/v1/orders/${order}/proofs`);
    expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
    expect(res.json().items).toHaveLength(1);
    expect(res.json().items[0].images.map((i: any) => i.kind)).toEqual(["photo", "signature"]);
    expect(JSON.stringify(res.json())).not.toMatch(/Test|agentPhone|validated/);
    const agentPhone = (
      await env.one("select id from core.proofs where parcel_id = $1 and kind = 'agentPhone'", [p])
    ).id as string;
    expect((await env.staffGet(sender, `/v1/proofs/${agentPhone}/image`)).statusCode).toBe(404);
  });

  it("T15 BO-08 the queue agent_validation: only open, not validated requests, the oldest first, with the count", async () => {
    const reader = await env.staff("agent");
    const queue = async (query = "limit=100") => {
      const res = await env.staffGet(reader, `/v1/parcels?queue=agent_validation&${query}`);
      expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
      return res.json();
    };
    // the requests of the tests above are closed first
    await env.q("update core.parcels set status = 'handed_over' where status = 'in_transit'");
    expect(await queue()).toMatchObject({ items: [], counts: { agent_validation: 0 } });
    const a = await ready(1);
    const b = await ready(1);
    const c = await ready(1);
    env.clock.now += 1000;
    await ask(b.d, b.parcels[0]!);
    env.clock.now += 1000;
    await ask(a.d, a.parcels[0]!);
    env.clock.now += 1000;
    await validated(c.d, c.parcels[0]!);
    const all = await queue();
    expect(all.items.map((i: any) => i.parcel_id)).toEqual([b.parcels[0], a.parcels[0]]);
    expect(all.counts.agent_validation).toBe(2);
    const first = await queue("limit=1");
    const second = await queue(`limit=1&cursor=${first.next_cursor}`);
    expect([...first.items, ...second.items].map((i: any) => i.parcel_id)).toEqual([
      b.parcels[0],
      a.parcels[0],
    ]);
    expect(second.next_cursor).toBeNull();
    // the driver gives up: the request leaves the queue
    await fail(b.d, b.mission, b.parcels);
    expect((await queue()).counts.agent_validation).toBe(1);
  });

  it("T15 two validations of one request keep the first person and one audit row, in either order", async () => {
    for (const roles of [
      ["agent", "operations"],
      ["operations", "agent"],
    ]) {
      const { d, parcels, order } = await ready(1);
      const p = parcels[0]!;
      await ask(d, p);
      const id = await requestId(p);
      const [one, two] = [await env.staff(roles[0]!), await env.staff(roles[1]!)];
      const [a, b] = await inOrder(
        order,
        () => validate(p, id, one),
        () => validate(p, id, two),
      );
      expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
      expect(b.json()).toEqual(a.json());
      expect((await validations(p))[0]!.validated_by).toBe(one.id);
      expect(await count("gestion.audit_events where entity_id = $1", [p])).toBe(1);
    }
  });

  it.each(["validation", "deliveryFailed"] as const)(
    "T15 a validation racing with deliveryFailed ends consistently, the %s first",
    async (winner) => {
      const { d, mission, parcels, order } = await ready(1);
      const p = parcels[0]!;
      await ask(d, p);
      const id = await requestId(p);
      const agent = await env.staff("agent");
      const v = () => validate(p, id, agent);
      // the photo of the failure is uploaded before the lock is held
      const photo = await env.photo(d.id, mission);
      const f = () =>
        env.event(d, mission, {
          type: "deliveryFailed",
          parcels: [
            {
              parcel_id: p,
              reason_code: "recipientAbsent",
              photo_id: photo,
              offline_failed_attempts: 0,
            },
          ],
        });
      let done: Res;
      let failed: Res;
      if (winner === "validation") [done, failed] = await inOrder(order, v, f);
      else [failed, done] = await inOrder(order, f, v);
      const ok = winner === "validation" ? 200 : 409;
      expect(failed.statusCode, JSON.stringify(failed.json())).toBe(200);
      expect(done.statusCode, JSON.stringify(done.json())).toBe(ok);
      expect((await validations(p))[0]!.validated_at !== null).toBe(ok === 200);
      expect(await count("gestion.audit_events where entity_id = $1", [p])).toBe(
        ok === 200 ? 1 : 0,
      );
      expect(await parcelStatus(p)).toBe("delivery_failed");
    },
  );
});
