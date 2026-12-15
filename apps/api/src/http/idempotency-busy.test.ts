import { lastValueFrom, of } from "rxjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "./errors.ts";
import { IdempotencyInterceptor, MAX_WAIT_MS, type IdempotencyStore } from "./idempotency.ts";

// #193: a second call with the same key that is still running after the wait answers the #139 "busy" (409 STATE_CONFLICT,
// field `request`, reason `busy`): the one 409 a client may get from any write and must ask again for, with the same key.
describe("#193: the idempotency wait gives up with 409 request busy", () => {
  afterEach(() => vi.useRealTimers());

  it("a key that stays running past the wait: 409 STATE_CONFLICT request/busy, the handler never runs", async () => {
    vi.useFakeTimers();
    const store = {
      begin: vi.fn(async () => ({ kind: "running" as const })),
    } as unknown as IdempotencyStore;
    const req = {
      operation: { method: "POST", path: "/v1/orders", replay: "key" },
      headers: { "idempotency-key": "k1" },
      actor: { accountId: "a1" },
      params: {},
      query: {},
      body: { x: 1 },
    };
    const context = {
      switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({ status: vi.fn() }) }),
    } as never;
    const handle = vi.fn(() => of("never"));
    const answer = lastValueFrom(
      new IdempotencyInterceptor(store).intercept(context, { handle }),
    ).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(MAX_WAIT_MS + 1_000);
    const e = (await answer) as ApiError;
    expect(e).toBeInstanceOf(ApiError);
    expect([e.status, e.code, e.fields]).toEqual([
      409,
      "STATE_CONFLICT",
      [{ name: "request", reason: "busy" }],
    ]);
    expect(handle).not.toHaveBeenCalled();
    expect((store.begin as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(5);
  });
});
