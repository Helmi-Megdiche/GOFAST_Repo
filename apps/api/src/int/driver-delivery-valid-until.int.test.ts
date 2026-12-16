/* eslint-disable @typescript-eslint/no-explicit-any -- the answers are read as plain JSON */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PROVISIONAL } from "../provisional.ts";
import { type Env, startDelivery } from "./driver-delivery-setup.ts";

// GH-230 slice 3 task 3 (R402, LIV-04, LIV-06): `offline_check.valid_until` is FIXED (not sliding): the acceptance of the mission plus the
// offline validity, cut at the code's expiry. GET /v1/missions and the proof's offline time check use the same value. And the events
// route takes an `occurred_at` with a large offset (valid date-time, refused by PostgreSQL) without a 500.

const GOOD = "4821";
const HOUR = 3_600_000;
let env: Env;
beforeAll(async () => {
  env = await startDelivery();
}, 240_000);
afterAll(async () => {
  await env?.stop();
});

const mission = async (d: { bearer: string }, id: string) =>
  ((await env.list(d)).json().items as any[]).find((x) => x.id === id);

describe("R402 valid_until is fixed: accepted_at + the offline validity, cut at the code's expiry", () => {
  it("is the same value on every read, whenever it is read, and is the acceptance plus the offline hours", async () => {
    const d = await env.driver();
    const m = await env.delivery(d.id, { n: 1 });
    const acceptedAt = env.clock.now;
    expect((await env.accept(d, m.mission)).statusCode).toBe(200);
    const expected = new Date(acceptedAt + PROVISIONAL.offlineCheckHours * HOUR).toISOString();
    const first = (await mission(d, m.mission)).parcels.items[0].offline_check.valid_until;
    expect(first).toBe(expected);
    env.clock.now += 3 * HOUR;
    const later = (await mission(d, m.mission)).parcels.items[0].offline_check.valid_until;
    expect(later).toBe(expected);
  });

  it("R402 M3 offline_check is null once valid_until has passed", async () => {
    const d = await env.driver();
    const m = await env.delivery(d.id, { n: 1 });
    expect((await env.accept(d, m.mission)).statusCode).toBe(200);
    expect((await mission(d, m.mission)).parcels.items[0].offline_check).not.toBeNull();
    env.clock.now += (PROVISIONAL.offlineCheckHours + 1) * HOUR;
    expect((await mission(d, m.mission)).parcels.items[0].offline_check).toBeNull();
  });

  it("an offline proof captured after valid_until is timeOutOfWindow (no compare), one captured before it is verified", async () => {
    const d = await env.driver();
    const m = await env.arrivedWithCodes(d, 2);
    for (const p of m.parcels) await env.setCode(p, GOOD);
    const acceptedAt = (
      await env.one("select accepted_at from core.missions where id = $1", [m.mission])
    ).accepted_at as Date;
    const validUntil = acceptedAt.getTime() + PROVISIONAL.offlineCheckHours * HOUR;
    const offline = (at: number) =>
      env.proofBody(GOOD, {
        occurred_at: new Date(at).toISOString(),
        proof: { checked_offline: true },
      });
    // received long after: the clock moves past valid_until (the code itself lives 7 days)
    env.clock.now = validUntil + 2 * HOUR;
    const ok = await env.proof(d, m.parcels[1]!, offline(validUntil - 60_000));
    expect([ok.json().proof_status, ok.json().reason ?? null]).toEqual(["verified", null]);
    const late = await env.proof(d, m.parcels[0]!, offline(validUntil + 60_000));
    expect(late.statusCode).toBe(200);
    expect([late.json().proof_status, late.json().reason]).toEqual(["rejected", "timeOutOfWindow"]);
  });
});

describe("createMissionEvent: an occurred_at with a large offset is not a 500", () => {
  /** The same instant, written with an offset PostgreSQL refuses (past 15:59) but the contract's date-time allows. */
  const withOffset = (instant: number) => {
    const local = new Date(instant - (20 * 60 + 29) * 60_000).toISOString().slice(0, 19);
    return `${local}-20:29`;
  };

  it("arrived at an instant written as -20:29 is accepted like the same instant in UTC", async () => {
    const d = await env.driver();
    const m = await env.delivery(d.id, { n: 1 });
    expect((await env.accept(d, m.mission)).statusCode).toBe(200);
    env.clock.now += 30 * 60_000;
    const res = await env.event(d, m.mission, {
      type: "arrived",
      event_id: randomUUID(),
      occurred_at: withOffset(env.clock.now - 60_000),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("arrived");
  });
});
