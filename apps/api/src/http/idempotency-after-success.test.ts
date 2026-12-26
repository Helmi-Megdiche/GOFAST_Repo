import { Logger } from "@nestjs/common";
import { type Observable, lastValueFrom, of, throwError } from "rxjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IdempotencyInterceptor, type IdempotencyStore } from "./idempotency.ts";

// R202: once the handler has succeeded its effect is committed, so the key is never freed: `complete` is retried and, if it
// still fails, the answer is given anyway. `abort` is for a failed handler only.
const SCOPE_PART = "secret-key-1";
const run = (store: Partial<IdempotencyStore>, handle: () => Observable<unknown>) => {
  const req = {
    operation: { method: "POST", path: "/v1/payments", replay: "key", roles: ["accountant"] },
    headers: { "idempotency-key": SCOPE_PART },
    actor: { accountId: "account-1" },
    params: {},
    query: {},
    body: { x: 1 },
  };
  const reply = { status: vi.fn(), statusCode: 201 };
  const context = {
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => reply }),
  } as never;
  return lastValueFrom(
    new IdempotencyInterceptor(store as IdempotencyStore).intercept(context, { handle }),
  );
};
const begin = async () => ({ kind: "new" as const, token: "t" });

describe("R202: the key after the handler", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("R202 complete failing every time: 3 tries in under 1 s, no abort, the body is returned and the error log has no scope", async () => {
    const error = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    const complete = vi.fn(async () => {
      throw new Error(`params: account-1|POST /v1/payments|${SCOPE_PART}`);
    });
    const abort = vi.fn(async () => undefined);
    // The clock of the test: only the waits between the tries count, not the speed of the machine.
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    let answer: unknown;
    void run({ begin, complete, abort }, () => of({ id: "p1" })).then((body) => (answer = body));
    await vi.advanceTimersByTimeAsync(999);
    expect(answer).toEqual({ id: "p1" });
    expect(complete).toHaveBeenCalledTimes(3);
    expect(abort).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(error.mock.calls)).not.toContain(SCOPE_PART);
    expect(JSON.stringify(error.mock.calls)).not.toContain("account-1");
  });

  it("R202 complete failing once: the second try stores the answer", async () => {
    let calls = 0;
    const complete = vi.fn(async () => {
      if (++calls === 1) throw new Error("blip");
      return true;
    });
    const abort = vi.fn(async () => undefined);
    await expect(run({ begin, complete, abort }, () => of("ok"))).resolves.toBe("ok");
    expect(complete).toHaveBeenCalledTimes(2);
    expect(abort).not.toHaveBeenCalled();
  });

  it("R202 a failed handler frees the key; an abort that fails too does not hide the handler's error", async () => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const complete = vi.fn(async () => true);
    const abort = vi.fn(async () => {
      throw new Error("abort failed");
    });
    await expect(
      run({ begin, complete, abort }, () => throwError(() => new Error("handler failed"))),
    ).rejects.toThrow("handler failed");
    expect(abort).toHaveBeenCalledTimes(1);
    expect(complete).not.toHaveBeenCalled();
  });
});
