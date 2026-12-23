import { expect, it } from "vitest";
import { Keys } from "../auth/crypto.ts";
import type { RateLimiter } from "../auth/rate-limit.ts";
import { multipartIpGate } from "./wiring.ts";

it("GH-413: the per-IP count of multipart POSTs is one per operation, and holds no readable IP", async () => {
  const keys: string[] = [];
  const limiter = {
    hit: (key: string) => {
      keys.push(key);
      return Promise.resolve({ allowed: true, retryAfterMs: 0 });
    },
  } as unknown as RateLimiter;
  const gate = multipartIpGate(limiter, new Keys("x".repeat(32)));
  await gate("41.226.0.9", "createContactRequest");
  await gate("41.226.0.9", "createTicketAttachment");
  await gate("41.226.0.9", "createTicketAttachment");
  expect(new Set(keys).size).toBe(2);
  expect(keys[1]).toBe(keys[2]);
  expect(keys.join()).not.toContain("41.226");
});
