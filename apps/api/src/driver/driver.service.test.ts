import { describe, expect, it } from "vitest";
import { pgCode, pgHint } from "../db/retry.ts";
import type { Db } from "../db/index.ts";
import { DriverService, type DriverDeps } from "./driver.service.ts";

// GH-205 DA2 N1: a 55000 is the "active mission" answer only when the definer says so (hint `activeMission`); the code is read with
// pgCode, on the error or down its cause (Drizzle wraps the driver's error).
const failing = (error: unknown) =>
  new DriverService({
    db: {
      withActor: async () => {
        throw error;
      },
    } as unknown as Db,
    now: () => new Date("2026-12-14T10:00:00Z"),
  } as unknown as DriverDeps);
const actor = { userId: "00000000-0000-4000-8000-000000000001" } as never;
const pg = (code: string, hint?: string) =>
  new Error("Failed query", {
    cause: Object.assign(new Error("db"), { code, ...(hint ? { hint } : {}) }),
  });

describe("GH-205 DA2 N1: the errors of set_driver_duty", () => {
  it("55000 with the hint activeMission: 409 STATE_CONFLICT on_duty/activeMission; the code is found on the cause", async () => {
    await expect(failing(pg("55000", "activeMission")).setDuty(actor, false)).rejects.toMatchObject(
      { code: "STATE_CONFLICT", fields: [{ name: "on_duty", reason: "activeMission" }] },
    );
  });

  it("55000 with no hint, or another hint, is not the active mission: the error goes on as it is (a 500 upstream)", async () => {
    for (const e of [pg("55000"), pg("55000", "somethingElse")])
      await expect(failing(e).setDuty(actor, false)).rejects.toBe(e);
  });

  it("42501 is 403, on the error or on its cause", async () => {
    await expect(failing(pg("42501")).setDuty(actor, true)).rejects.toMatchObject({
      code: "ACCESS_DENIED",
    });
    await expect(
      failing(Object.assign(new Error("x"), { code: "42501" })).setDuty(actor, true),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
  });

  it("the code is found two causes down (a wrapper around Drizzle's wrapper), as pgCode does", async () => {
    const deep = new Error("outer", { cause: pg("55000", "activeMission") });
    await expect(failing(deep).setDuty(actor, false)).rejects.toMatchObject({
      code: "STATE_CONFLICT",
    });
  });

  it("DELETE /devices: P0002 is 404 and 42501 is 403 through pgCode too", async () => {
    await expect(failing(pg("P0002")).remove(actor, "x")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(failing(pg("42501")).remove(actor, "x")).rejects.toMatchObject({
      code: "ACCESS_DENIED",
    });
  });

  it("pgHint finds the hint on the error or down its cause, and nothing else", () => {
    expect(pgHint(pg("55000", "activeMission"))).toBe("activeMission");
    expect(pgHint(Object.assign(new Error("x"), { hint: "h" }))).toBe("h");
    expect(pgHint(new Error("x"))).toBeUndefined();
    expect(pgCode(pg("55000"))).toBe("55000");
  });
});
