import { describe, expect, it } from "vitest";
import { Keys } from "./crypto.ts";
import { PhoneChecks } from "./phone-check.ts";
import type { Redis } from "ioredis";

/** The two Redis calls peek and consume make, on a Map: enough to test the binding logic without Docker. */
function fakeRedis(store: Map<string, string>): Redis {
  return {
    get: async (k: string) => store.get(k) ?? null,
    getdel: async (k: string) => {
      const v = store.get(k) ?? null;
      store.delete(k);
      return v;
    },
  } as unknown as Redis;
}

const keys = new Keys("k".repeat(40));
const PHONE = "+21620000001";

/** Writes a verified check the way VERIFY does: key pcv:<sha256 of id>, value = the slot binding. */
async function plant(
  store: Map<string, string>,
  checkId: string,
  phone: string,
  purpose: "googlePhone" | "signUp",
) {
  const { createHash } = await import("node:crypto");
  const binding = keys.mac("phone-check", `${phone}|${purpose}`);
  store.set(`pcv:${createHash("sha256").update(checkId).digest("base64url")}`, binding);
}

describe("GH-212 B1: PhoneChecks.peek looks at a verified check without spending it", () => {
  it("true for its own phone and purpose, any number of times, and consume still works after", async () => {
    const store = new Map<string, string>();
    const checks = new PhoneChecks(fakeRedis(store), keys);
    await plant(store, "id-1", PHONE, "googlePhone");
    expect(await checks.peek("id-1", PHONE, "googlePhone")).toBe(true);
    expect(await checks.peek("id-1", PHONE, "googlePhone")).toBe(true);
    expect(store.size).toBe(1);
    expect(await checks.consume("id-1", PHONE, "googlePhone")).toBe(true);
    expect(await checks.peek("id-1", PHONE, "googlePhone")).toBe(false);
  });

  it("false for an unknown id, another phone, another purpose; and it does not burn the check", async () => {
    const store = new Map<string, string>();
    const checks = new PhoneChecks(fakeRedis(store), keys);
    await plant(store, "id-2", PHONE, "googlePhone");
    expect(await checks.peek("nope", PHONE, "googlePhone")).toBe(false);
    expect(await checks.peek("id-2", "+21620000002", "googlePhone")).toBe(false);
    expect(await checks.peek("id-2", PHONE, "signUp")).toBe(false);
    expect(store.size).toBe(1);
    expect(await checks.peek("id-2", PHONE, "googlePhone")).toBe(true);
  });
});
