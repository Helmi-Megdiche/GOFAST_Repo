import { describe, expect, it } from "vitest";
import { bearerOf } from "./api-guard.ts";
import { loadOperations } from "./spec.ts";

// Read outside the tests: compiling the whole contract can outgrow the 5 s of a test on a busy machine.
const operations = loadOperations();

describe("GH-205: the driver bearer", () => {
  it("reads `Bearer <session id>`; no header is null; anything else is an empty id (no session, the cookie is not tried)", () => {
    expect(bearerOf(undefined)).toBeNull();
    expect(bearerOf("Bearer abc_DEF-123")).toBe("abc_DEF-123");
    for (const bad of [
      "",
      "Bearer",
      "Bearer ",
      "bearer abc",
      "Basic abc",
      "Bearer a b",
      `Bearer ${"a".repeat(101)}`,
      "Bearer a.b",
    ])
      expect(bearerOf(bad)).toBe("");
  });

  it("is read only on the operations whose security lists driverBearer: the driver routes and the sign-out", () => {
    const withBearer = [...operations.values()]
      .filter((o) => o.bearer.includes("driver"))
      .map((o) => o.operationId)
      .sort();
    expect(withBearer).toEqual(
      expect.arrayContaining(["deleteDevice", "deleteSession", "getDriverSession", "listDevices"]),
    );
    for (const id of withBearer)
      expect(id).not.toMatch(/^(getMe|updateMe|closeMe|createOrder|listOrders)$/);
    expect(operations.get("createDriverSession")!.bearer).toEqual([]);
  });

  it("APP-01: each operation says which bearer sessions it takes: driver, customer, both or none", () => {
    for (const id of ["getMe", "updateMe", "closeMe", "createOrder", "listOrders"])
      expect(operations.get(id)!.bearer, id).toEqual(["customer"]);
    expect(operations.get("deleteSession")!.bearer).toEqual(["driver", "customer"]);
    expect(operations.get("listMissions")!.bearer).toEqual(["driver"]);
    expect(operations.get("createMyPushDevice")!.bearer).toEqual(["customer"]);
    for (const id of ["createAppSession", "createMyPushSubscription", "createSession"])
      expect(operations.get(id)!.bearer, id).toEqual([]);
  });
});
