import type { FastifyRequest } from "fastify";
import { describe, expect, it } from "vitest";
import { guestScopeFor, scopeOf } from "./idempotency.ts";

const PROOF_A = "11111111-1111-4111-8111-111111111111";
const PROOF_B = "22222222-2222-4222-8222-222222222222";

const request = (over: {
  roles?: string[];
  actor?: { accountId: string } | null;
  body?: unknown;
  key?: string;
}) =>
  ({
    operation: {
      replay: "key",
      method: "POST",
      path: "/v1/orders",
      roles: over.roles ?? ["individual", "merchant", "guest"],
    },
    headers: { "idempotency-key": over.key ?? "key-1" },
    body: over.body ?? {},
    actor: over.actor === undefined ? null : over.actor,
  }) as unknown as FastifyRequest;

describe("#181 R202: the idempotency scope of a guest (review S3 of round 1)", () => {
  it("a guest's scope is a print of its own proof: two guests with one key never meet", () => {
    const a = scopeOf(request({ body: { phone_check_id: PROOF_A } }));
    const b = scopeOf(request({ body: { phone_check_id: PROOF_B } }));
    expect(a).toMatch(/^guest:[A-Za-z0-9_-]+\|POST \/v1\/orders\|key-1$/);
    expect(b).not.toBe(a);
    // RV-45: the proof itself is never in the scope
    expect(a).not.toContain(PROOF_A);
  });

  // Mutation: fall back to `anonymous` for a guest with no proof (what the first version did) and this test is red: two unrelated
  // guests who send the same key would share one scope, and the interceptor would write a `running` row before the refusal.
  it("a guest with no proof has NO scope: nothing is kept for a call the service refuses (phoneRequired)", () => {
    expect(scopeOf(request({ body: {} }))).toBeNull();
    expect(scopeOf(request({ body: { phone_check_id: 5 } }))).toBeNull();
    expect(guestScopeFor(request({ body: {} }))).toBeNull();
  });

  it("a signed-in call keeps its account's scope, and a public keyed route keeps `anonymous`", () => {
    expect(
      scopeOf(request({ actor: { accountId: "acc-1" }, body: { phone_check_id: PROOF_A } })),
    ).toBe("acc-1|POST /v1/orders|key-1");
    expect(scopeOf(request({ roles: ["public"], body: {} }))).toBe(
      "anonymous|POST /v1/orders|key-1",
    );
  });

  it("a signed-in call also knows the guest scope of its own proof (B1 of the plan review)", () => {
    const signed = request({ actor: { accountId: "acc-1" }, body: { phone_check_id: PROOF_A } });
    expect(guestScopeFor(signed)).toBe(scopeOf(request({ body: { phone_check_id: PROOF_A } })));
    expect(
      guestScopeFor(request({ roles: ["individual"], body: { phone_check_id: PROOF_A } })),
    ).toBeNull();
  });
});
