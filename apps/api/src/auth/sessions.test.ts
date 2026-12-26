import { describe, expect, it, vi } from "vitest";
import type { Db } from "../db/index.ts";
import { RedisSessions, type Session, type SessionStore } from "./sessions.ts";

// LIV-01 (a PIN change): the session that asked stays open while `sessions_valid_from` moves under it.

const session = (validFrom: string, validFromNext?: string): Session => ({
  accountId: "a1",
  fixed: true,
  validFrom,
  deviceId: "d1",
  bearer: true,
  ...(validFromNext ? { validFromNext } : {}),
});

/** `reads` are the records Redis gives, one per read: the change lands between the first and the account. */
function resolverOf(reads: (Session | null)[], stored: string, role = "driver") {
  const get = vi.fn(async () => (reads.length > 1 ? reads.shift()! : reads[0]!));
  const destroy = vi.fn(async () => undefined);
  const db = {
    withNoActor: async (fn: (tx: unknown) => unknown) =>
      fn({
        execute: async () => ({
          rows: [
            { role, status: "active", company_id: null, valid_from: stored, device_active: true },
          ],
        }),
      }),
  } as unknown as Db;
  const sessions = new RedisSessions({ get, destroy } as unknown as SessionStore, db, "session");
  const resolve = () => sessions.resolve({ cookies: {}, bearer: "x", accepts: ["driver"] });
  return { resolve, get, destroy };
}

describe("LIV-01: a session across a PIN change", () => {
  it("accepts the account at the announced next validFrom, and at the old one until then", async () => {
    for (const stored of ["1.000000", "2.000000"]) {
      const r = resolverOf([session("1.000000", "2.000000")], stored);
      expect(await r.resolve()).toMatchObject({ userId: "a1", deviceId: "d1" });
      expect(r.destroy).not.toHaveBeenCalled();
    }
  });

  it("reads the record again when only validFrom differs: a change landed between the two reads", async () => {
    const r = resolverOf([session("1.000000"), session("1.000000", "2.000000")], "2.000000");
    expect(await r.resolve()).toMatchObject({ userId: "a1" });
    expect(r.get).toHaveBeenCalledTimes(2);
    expect(r.destroy).not.toHaveBeenCalled();
  });

  it("destroys a session that is still behind after the second read", async () => {
    const r = resolverOf([session("1.000000")], "2.000000");
    expect(await r.resolve()).toBeNull();
    expect(r.get).toHaveBeenCalledTimes(2);
    expect(r.destroy).toHaveBeenCalledTimes(1);
  });

  it("answers no one when the record is gone at the second read", async () => {
    const r = resolverOf([session("1.000000"), null], "2.000000");
    expect(await r.resolve()).toBeNull();
  });

  it("does not read again a session refused for another reason", async () => {
    const r = resolverOf([session("1.000000")], "1.000000", "agent");
    expect(await r.resolve()).toBeNull();
    expect(r.get).toHaveBeenCalledTimes(1);
    expect(r.destroy).toHaveBeenCalledTimes(1);
  });
});
