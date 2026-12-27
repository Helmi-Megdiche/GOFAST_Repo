import { describe, expect, it } from "vitest";
import { RateLimiter } from "./rate-limit.ts";
import type { Redis } from "./redis.ts";

/** A Redis whose MULTI answers `result`. */
const answering = (result: unknown) =>
  new RateLimiter({
    multi: () => {
      const chain = {
        set: () => chain,
        incr: () => chain,
        pttl: () => chain,
        exec: async () => result,
      };
      return chain;
    },
  } as unknown as Redis);

describe("RateLimiter.hit: a count that was not made never lets the call pass", () => {
  it("counts from the replies of the transaction", async () => {
    const limiter = answering([
      [null, "OK"],
      [null, 3],
      [null, 900],
    ]);
    expect(await limiter.hit("k", 2, 1000)).toEqual({
      allowed: false,
      count: 3,
      retryAfterMs: 900,
    });
  });

  it("an error reply inside the transaction is thrown, not read as 0", async () => {
    const failed = new Error("WRONGTYPE");
    const limiter = answering([[null, null], [failed], [null, -1]]);
    await expect(limiter.hit("k", 2, 1000)).rejects.toBe(failed);
  });

  it("no replies at all is an error, not 0", async () => {
    await expect(answering(null).hit("k", 2, 1000)).rejects.toThrow("rate limit");
  });
});
