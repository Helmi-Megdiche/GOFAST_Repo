import { describe, expect, it } from "vitest";
import { ApiError } from "../../http/errors.ts";
import type { Actor } from "../../http/session.ts";
import { OrderImportsService } from "./imports.service.ts";

const actor = { role: "merchant", userId: "u-1", accountId: "c-1" } as unknown as Actor;
const fields = {} as never;

describe("MER5 review S2: the per-user cap of imports", () => {
  it("answers 429 with Retry-After before the file is read", async () => {
    let read = false;
    const service = new OrderImportsService({
      port: {
        sender: async () => {
          read = true;
          return null;
        },
      } as never,
      orders: {} as never,
      pricing: {} as never,
      limit: async () => ({ allowed: false, retryAfterMs: 1500 }),
    });
    const error = await service.create(actor, fields, [], "scope").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe("TOO_MANY_ATTEMPTS");
    expect((error as ApiError).retryAfterSeconds).toBe(2);
    expect(read).toBe(false);
  });

  it("lets the import through under the cap (then the file rules apply: no file is 400 `required`)", async () => {
    const service = new OrderImportsService({
      port: {} as never,
      orders: {} as never,
      pricing: {} as never,
      limit: async () => ({ allowed: true, retryAfterMs: 0 }),
    });
    const error = await service.create(actor, fields, [], "scope").catch((e: unknown) => e);
    expect((error as ApiError).code).toBe("VALIDATION_FAILED");
  });
});
