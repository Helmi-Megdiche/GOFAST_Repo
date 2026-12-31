import { randomUUID } from "node:crypto";
import type { Redis } from "ioredis";

/**
 * Fixed-window counters in Redis. The caller passes a key already hashed with `Keys.mac`, so no
 * phone, e-mail or IP is readable in Redis (RV-18).
 */
export class RateLimiter {
  constructor(private readonly redis: Redis) {}

  /** Counts one hit and says whether the limit is passed. `retryAfterMs` is the rest of the window. */
  async hit(
    key: string,
    limit: number,
    windowMs: number,
  ): Promise<{ allowed: boolean; count: number; retryAfterMs: number }> {
    const res = await this.redis
      .multi()
      .set(key, 0, "PX", windowMs, "NX")
      .incr(key)
      .pttl(key)
      .exec();
    // A command that failed inside the transaction is a reply here, not a rejection: a count that was not made must never read as 0,
    // which would let the call pass.
    const failed = res?.find(([error]) => error)?.[0];
    if (failed) throw failed;
    const count = res?.[1]?.[1];
    if (typeof count !== "number") throw new Error("rate limit: no count");
    const ttl = Number(res?.[2]?.[1] ?? windowMs);
    return { allowed: count <= limit, count, retryAfterMs: ttl > 0 ? ttl : windowMs };
  }

  /**
   * At most `limit` hits in ANY `windowMs` ending at `now` (a rolling window, unlike `hit`). A refused hit is not counted.
   * `retryAfterMs` is the time until the oldest counted hit leaves the window.
   */
  async slide(
    key: string,
    limit: number,
    windowMs: number,
    now: number,
  ): Promise<{ allowed: boolean; retryAfterMs: number }> {
    const retryAfterMs = Number(
      await this.redis.eval(
        `redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1] - ARGV[2])
         if redis.call('ZCARD', KEYS[1]) < tonumber(ARGV[3]) then
           redis.call('ZADD', KEYS[1], ARGV[1], ARGV[4])
           redis.call('PEXPIRE', KEYS[1], ARGV[2])
           return 0
         end
         return redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')[2] + ARGV[2] - ARGV[1]`,
        1,
        key,
        now,
        windowMs,
        limit,
        randomUUID(),
      ),
    );
    return { allowed: retryAfterMs === 0, retryAfterMs };
  }

  /** Reads a counter without counting (GH-22: the misses of the public tracking are counted only when they happen). */
  async peek(key: string): Promise<{ count: number; retryAfterMs: number }> {
    const [value, ttl] = await Promise.all([this.redis.get(key), this.redis.pttl(key)]);
    return { count: Number(value ?? 0), retryAfterMs: ttl > 0 ? ttl : 0 };
  }

  async reset(key: string): Promise<void> {
    await this.redis.del(key);
  }

  /** The rest of the window starts now: `windowMs` from here, whatever was left. */
  async restart(key: string, windowMs: number): Promise<void> {
    await this.redis.pexpire(key, windowMs);
  }

  /** Takes a hit back (a successful sign-in does not count against the IP). */
  async undo(key: string): Promise<void> {
    await this.redis.eval(
      "if redis.call('EXISTS', KEYS[1]) == 1 then return redis.call('DECR', KEYS[1]) end return 0",
      1,
      key,
    );
  }
}
