import { beforeEach, describe, expect, it } from "vitest";
import { useMemoryStorage } from "../storage";
import { findTeamMemberByPhone, sessionForMember } from "./accounts";
import {
  API_KEYS_TABLE,
  MAX_ACTIVE_KEYS,
  createApiKey,
  listApiKeys,
  listTestOrders,
  revokeApiKey,
} from "./api-keys";
import { readTable } from "./mock-db";
import type { Session } from "./session";
import { removeTeamMember } from "./team";

/** PRO-07 (P08, EX13): the mock refuses what the API refuses and never keeps a key. */

const sessionOf = (phone: string): Session => sessionForMember(findTeamMemberByPhone(phone)!)!;
const ADMIN = "+21671000011";
const USER = "+21671000012";
const INPUT = { name: "  Boutique  ", mode: "test" } as const;

function create(session: Session, name = "Clé") {
  const result = createApiKey(session, { name, mode: "live" });
  if (result.status !== "ok") throw new Error(result.status);
  return result.value;
}

beforeEach(() => useMemoryStorage());

describe("mock API keys", () => {
  it("PRO-07: the key is returned once and only its last 4 characters are stored", () => {
    const result = createApiKey(sessionOf(ADMIN), INPUT);
    if (result.status !== "ok") throw new Error(result.status);
    const { key, secret } = result.value;
    expect(secret).toMatch(/^fg_test_[0-9a-f]{64}$/);
    expect(key).toMatchObject({ name: "Boutique", mode: "test", last4: secret.slice(-4) });
    expect(JSON.stringify(readTable(API_KEYS_TABLE))).not.toContain(secret.slice(8));
    expect(JSON.stringify(listApiKeys(sessionOf(ADMIN)))).not.toContain(secret.slice(8));
  });

  it("PRO-07: a user reads the keys and writes nothing", () => {
    const user = sessionOf(USER);
    expect(listApiKeys(user)).toHaveLength(2);
    expect(createApiKey(user, INPUT)).toEqual({ status: "forbidden" });
    expect(revokeApiKey(user, "key-shop")).toEqual({ status: "forbidden" });
    expect(createApiKey({ ...user, role: "admin" }, INPUT)).toEqual({ status: "forbidden" });
  });

  it("PRO-07: the name is required, 60 characters at most", () => {
    const admin = sessionOf(ADMIN);
    const invalid = { status: "invalid", fields: ["name"] };
    expect(createApiKey(admin, { name: "   ", mode: "test" })).toEqual(invalid);
    expect(createApiKey(admin, { name: "a".repeat(61), mode: "test" })).toEqual(invalid);
    expect(createApiKey(admin, { name: "a".repeat(60), mode: "test" }).status).toBe("ok");
  });

  it("SEC3 R104 PRO-07: no live key before the contract is approved, a test key at any time", () => {
    const pending = { ...sessionOf(ADMIN), contract: "pending" as const };
    expect(createApiKey(pending, { ...INPUT, mode: "live" })).toEqual({
      status: "contractRequired",
    });
    expect(createApiKey(pending, { ...INPUT, mode: "test" }).status).toBe("ok");
    expect(createApiKey(sessionOf(ADMIN), { ...INPUT, mode: "live" }).status).toBe("ok");
  });

  it("PRO-07: 10 working keys at most; a revoked one leaves room", () => {
    const admin = sessionOf(ADMIN);
    for (let n = listApiKeys(admin).length; n < MAX_ACTIVE_KEYS; n++) create(admin);
    expect(createApiKey(admin, INPUT)).toEqual({ status: "tooManyKeys" });
    expect(revokeApiKey(admin, "key-shop").status).toBe("ok");
    expect(createApiKey(admin, INPUT).status).toBe("ok");
  });

  it("PRO-07: a revoked key stays listed after the working ones and keeps its date", () => {
    const admin = sessionOf(ADMIN);
    expect(revokeApiKey(admin, "key-trial").status).toBe("ok");
    const list = listApiKeys(admin);
    expect(list.map((key) => key.id)).toEqual(["key-shop", "key-trial"]);
    expect(list[1]!.revokedAt).not.toBeNull();
    expect(revokeApiKey(admin, "key-trial").status).toBe("ok");
    expect(listApiKeys(admin)[1]!.revokedAt).toBe(list[1]!.revokedAt);
    expect(revokeApiKey(admin, "nothing")).toEqual({ status: "notFound" });
  });

  it("PRO-07: the keys of a person who leaves the company stop working", () => {
    const admin = sessionOf(ADMIN);
    const { key } = create(admin);
    const other = sessionForMember(findTeamMemberByPhone("+21671000001")!)!;
    expect(removeTeamMember(other, admin.userId).status).toBe("ok");
    const after = listApiKeys(other);
    expect(after.find((row) => row.id === key.id)!.revokedAt).not.toBeNull();
    expect(after.find((row) => row.id === "key-shop")!.revokedAt).toBeNull();
  });

  it("PRO-07: the test orders are those of the company", () => {
    expect(listTestOrders(sessionOf(USER)).map((order) => order.trackingNumber)).toEqual([
      "TEST-9QK2M4XA",
    ]);
    expect(listTestOrders({ ...sessionOf(USER), accountId: "acc-other" })).toEqual([]);
  });
});
