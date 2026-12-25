import { Logger } from "@nestjs/common";
import { type Observable, defer, lastValueFrom, of } from "rxjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { keyedCall } from "../db/keyed-call.ts";
import { ApiError } from "./errors.ts";
import { IdempotencyInterceptor, type IdempotencyStore } from "./idempotency.ts";

// R202, GH-438: a keyed call is never run twice.
const run = (
  store: object,
  operationId: string,
  handle: () => Observable<unknown> = () => of("ok"),
) => {
  const req = {
    operation: { operationId, method: "POST", path: "/v1/x", replay: "key", roles: ["admin"] },
    headers: { "idempotency-key": "k1" },
    actor: { accountId: "a1", userId: "u1" },
    params: {},
    query: {},
    body: { x: 1 },
  };
  const context = {
    switchToHttp: () => ({
      getRequest: () => req,
      getResponse: () => ({ status: vi.fn(), statusCode: 201 }),
    }),
  } as never;
  return lastValueFrom(
    new IdempotencyInterceptor(store as IdempotencyStore).intercept(context, { handle }),
  );
};
const taken = async () => ({ kind: "new" as const, token: "t1" });

describe("R202 GH-438 the interceptor", () => {
  afterEach(() => vi.restoreAllMocks());

  it("R202 a key whose first call wrote and kept no answer: 409 request answerLost, the handler never runs", async () => {
    const handle = vi.fn(() => of("never"));
    const e = (await run(
      { begin: async () => ({ kind: "lost" }) },
      "createEquipment",
      handle,
    ).catch((x: unknown) => x)) as ApiError;
    expect(e).toBeInstanceOf(ApiError);
    expect([e.status, e.code, e.fields]).toEqual([
      409,
      "STATE_CONFLICT",
      [{ name: "request", reason: "answerLost" }],
    ]);
    expect(handle).not.toHaveBeenCalled();
  });

  it("R202 only the operations that find their own first result may be run again after a write", async () => {
    const asked: [string, unknown][] = [];
    for (const op of [
      "createOrder",
      "createPartnerOrder",
      "createOrderImport",
      "createPayment",
      "createRefund",
      "proposeCreditNote",
      "createEquipment",
      "createTicket",
      "cancelPayment",
    ]) {
      await run(
        {
          begin: async (_s: string, _f: string, rerunnable?: boolean) => {
            asked.push([op, rerunnable]);
            return { kind: "new", token: "t1" };
          },
          complete: async () => true,
        },
        op,
      );
    }
    expect(asked.filter(([, r]) => r === true).map(([op]) => op)).toEqual([
      "createOrder",
      "createPartnerOrder",
      "createOrderImport",
      "createPayment",
      "createRefund",
      "proposeCreditNote",
    ]);
  });

  it("R202 a handler that fails after a commit whose answer was lost: the key is not freed", async () => {
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const abort = vi.fn(async () => undefined);
    const lost = () =>
      defer(async () => {
        keyedCall.getStore()!.uncertain = true;
        throw new Error("connection lost");
      });
    await expect(
      run({ durable: true, begin: taken, abort }, "createEquipment", lost),
    ).rejects.toThrow("connection lost");
    expect(abort).not.toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain("k1");
  });

  it("R202 a store that is not durable: no transaction of the handler is tied to the key", async () => {
    let seen: unknown = "unset";
    await run({ begin: taken, complete: async () => true }, "createEquipment", () =>
      defer(async () => {
        seen = keyedCall.getStore();
        return "ok";
      }),
    );
    expect(seen).toBeUndefined();
  });
});
