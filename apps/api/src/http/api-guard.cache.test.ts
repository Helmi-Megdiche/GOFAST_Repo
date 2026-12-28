import type { ExecutionContext } from "@nestjs/common";
import { describe, expect, it } from "vitest";
import { ApiGuard } from "./api-guard.ts";

// #651: an answer is `no-store` unless it is one of the public reads a browser may keep. The guard sets it before its checks, so a
// refusal carries it too; a handler that sets its own header afterwards wins.

/** What the reply holds after the guard ran on one operation with no session and no API key, and how the guard ended. */
async function run(operationId: string, roles: string[], partnerKey = false) {
  const op = { operationId, roles, path: "/v1/x", params: [], bearer: [], partnerKey };
  const headers: Record<string, string> = {};
  const guard = new ApiGuard(
    { get: () => operationId } as never,
    new Map([[operationId, op as never]]),
    { resolve: async () => null } as never,
    { allows: async () => true } as never,
  );
  const context = {
    getHandler: () => null,
    switchToHttp: () => ({
      getRequest: () => ({ headers: {} }),
      getResponse: () => ({ header: (name: string, value: string) => (headers[name] = value) }),
    }),
  } as unknown as ExecutionContext;
  const passed = await guard.canActivate(context).then(
    () => true,
    () => false,
  );
  return { headers, passed };
}

const NO_STORE = { "cache-control": "no-store" };

describe("#651 no copy of an answer is kept", () => {
  it("#651 a signed-in route and a partner route are no-store, on the refusal too", async () => {
    expect(await run("getMe", ["individual"])).toEqual({ headers: NO_STORE, passed: false });
    expect(await run("createPartnerOrder", ["merchant"], true)).toEqual({
      headers: NO_STORE,
      passed: false,
    });
  });

  it("#651 a public route that signs in, or answers to a token or a number, is no-store", async () => {
    for (const id of ["createSession", "getRecipientLink", "getTracking", "openStaffInvitation"])
      expect([id, await run(id, ["public"])]).toEqual([id, { headers: NO_STORE, passed: true }]);
  });

  it("#651 the public reads that are the same for everyone say nothing", async () => {
    for (const id of [
      "getHealth",
      "getStaging",
      "listServices",
      "listZoneOutlines",
      "getHeadOffice",
    ])
      expect([id, await run(id, ["public"])]).toEqual([id, { headers: {}, passed: true }]);
  });
});
