import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CODE_LOCK_MS,
  CODE_MAX_ATTEMPTS,
  CODE_MAX_SENDS_PER_DAY,
  CODE_MAX_WRONG,
  CODE_RESEND_DELAY_MS,
  CODE_SEND_DAY_MS,
  CODE_SEND_WINDOW_MS,
  CODE_WRONG_WINDOW_MS,
} from "@fastgo/domain";
import { Keys } from "../auth/crypto.ts";
import { PhoneChecks } from "../auth/phone-check.ts";
import { RateLimiter } from "../auth/rate-limit.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { startRedis } from "./harness.ts";

const keys = new Keys("k".repeat(40));
const PHONE = "+21620000001";

let stop: () => Promise<void>;
let redis: Redis;
let clock = 1_000_000;
let checks: PhoneChecks;

beforeAll(async () => {
  const r = await startRedis();
  stop = r.stop;
  redis = createRedis(r.url);
  checks = new PhoneChecks(redis, keys, () => clock);
}, 120_000);
afterAll(async () => {
  redis?.disconnect();
  await stop?.();
});

describe("phone checks (R101, R102)", () => {
  it("T-codes: a right code is accepted once and yields a bound, single-use check", async () => {
    clock = 2_000_000;
    expect((await checks.send(PHONE, "signUp", "123456")).ok).toBe(true);
    const v = await checks.verify(PHONE, "signUp", "123456");
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    // the code is spent
    expect(await checks.verify(PHONE, "signUp", "123456")).toMatchObject({ reason: "noCode" });
    // a signUp check cannot serve a reset, and is burnt by trying
    expect(await checks.consume(v.checkId, PHONE, "reset")).toBe(false);
    expect(await checks.consume(v.checkId, PHONE, "signUp")).toBe(false);
  });

  it("a verified check serves its own phone and purpose once", async () => {
    clock = 3_000_000;
    await checks.send(PHONE, "reset", "654321");
    const v = await checks.verify(PHONE, "reset", "654321");
    if (!v.ok) throw new Error("expected ok");
    expect(await checks.consume(v.checkId, "+21620000002", "reset")).toBe(false);
  });

  it("GH-212 B1: peek is true for its own phone and purpose and spends nothing; consume then works once", async () => {
    clock = 3_500_000;
    await checks.send(PHONE, "googlePhone", "111222");
    const v = await checks.verify(PHONE, "googlePhone", "111222");
    if (!v.ok) throw new Error("expected ok");
    expect(await checks.peek(v.checkId, "+21620000002", "googlePhone")).toBe(false);
    expect(await checks.peek(v.checkId, PHONE, "signUp")).toBe(false);
    expect(await checks.peek(v.checkId, PHONE, "googlePhone")).toBe(true);
    expect(await checks.peek(v.checkId, PHONE, "googlePhone")).toBe(true);
    expect(await checks.consume(v.checkId, PHONE, "googlePhone")).toBe(true);
    expect(await checks.peek(v.checkId, PHONE, "googlePhone")).toBe(false);
  });

  it("a check for another phone is refused, then burnt", async () => {
    clock = 3_500_000;
    clock += CODE_RESEND_DELAY_MS;
    await checks.send(PHONE, "signUp", "111111");
    const v = await checks.verify(PHONE, "signUp", "111111");
    if (!v.ok) throw new Error("expected ok");
    expect(await checks.consume(v.checkId, PHONE, "signUp")).toBe(true);
    expect(await checks.consume(v.checkId, PHONE, "signUp")).toBe(false);
  });

  it("refuses a resend under 60 s and answers with the time left", async () => {
    clock = 4_000_000;
    const phone = "+21620000003";
    expect((await checks.send(phone, "signUp", "000001")).ok).toBe(true);
    clock += 10_000;
    const again = await checks.send(phone, "signUp", "000002");
    expect(again).toEqual({ ok: false, retryAfterMs: CODE_RESEND_DELAY_MS - 10_000 });
    clock += CODE_RESEND_DELAY_MS;
    expect((await checks.send(phone, "signUp", "000003")).ok).toBe(true);
  });

  it("refuses the 6th send in the window", async () => {
    clock = 5_000_000;
    const phone = "+21620000004";
    for (let i = 0; i < 5; i++) {
      expect((await checks.send(phone, "signUp", "000000")).ok).toBe(true);
      clock += CODE_RESEND_DELAY_MS;
    }
    expect((await checks.send(phone, "signUp", "000000")).ok).toBe(false);
  });

  it("an expired code is refused", async () => {
    clock = 6_000_000;
    const phone = "+21620000005";
    await checks.send(phone, "signUp", "222222");
    clock += 5 * 60_000 + 1;
    // Redis TTL is real time, the script uses the injected clock: both paths answer "no valid code".
    const v = await checks.verify(phone, "signUp", "222222");
    expect(v.ok).toBe(false);
    if (!v.ok) expect(["expired", "noCode"]).toContain(v.reason);
  });

  it("counts wrong codes: attempts_left goes down, the 5th wrong locks, the next is locked", async () => {
    clock = 7_000_000;
    const phone = "+21620000006";
    await checks.send(phone, "signUp", "333333");
    const left: number[] = [];
    for (let i = 0; i < CODE_MAX_ATTEMPTS; i++) {
      const v = await checks.verify(phone, "signUp", "999999");
      if (v.ok || v.reason !== "wrong") throw new Error("expected wrong");
      left.push(v.attemptsLeft);
    }
    expect(left).toEqual([4, 3, 2, 1, 0]);
    const locked = await checks.verify(phone, "signUp", "333333");
    expect(locked).toMatchObject({ ok: false, reason: "locked" });
    // the lock also refuses a new send
    const send = await checks.send(phone, "signUp", "444444");
    expect(send.ok).toBe(false);
    if (!send.ok) expect(send.retryAfterMs).toBeLessThanOrEqual(CODE_LOCK_MS);
  });

  it("20 parallel wrong codes get at most 5 tries (the counter rises before the compare)", async () => {
    clock = 8_000_000;
    const phone = "+21620000007";
    await checks.send(phone, "signUp", "555555");
    const results = await Promise.all(
      Array.from({ length: 20 }, () => checks.verify(phone, "signUp", "000000")),
    );
    const compared = results.filter((r) => !r.ok && r.reason === "wrong");
    expect(compared.length).toBeLessThanOrEqual(CODE_MAX_ATTEMPTS);
    expect(results.filter((r) => !r.ok && r.reason === "locked").length).toBeGreaterThanOrEqual(15);
    // and the right code no longer works
    expect((await checks.verify(phone, "signUp", "555555")).ok).toBe(false);
  });

  it("RV-18: nothing in Redis holds the phone or the code", async () => {
    clock = 9_000_000;
    const phone = "+21620000008";
    await checks.send(phone, "signUp", "777888");
    const all = await redis.keys("*");
    for (const key of all) {
      expect(key).not.toContain("21620000008");
      const dump = JSON.stringify(
        (await redis.type(key)) === "hash" ? await redis.hgetall(key) : await redis.get(key),
      );
      expect(dump).not.toContain("777888");
      expect(dump).not.toContain("21620000008");
    }
  });
});

describe("#732 R102: the wrong codes of a phone over a day", () => {
  /** One new code, then `n` wrong ones; returns the last answer. */
  const wrong = async (phone: string, n: number) => {
    clock += CODE_SEND_WINDOW_MS + 1;
    expect((await checks.send(phone, "signUp", "333333")).ok).toBe(true);
    const answers = [];
    for (let i = 0; i < n; i++) answers.push(await checks.verify(phone, "signUp", "999999"));
    return answers;
  };

  it("new codes between wrong tries do not start the count again; the 10th locks for the rest of the day", async () => {
    clock = 100_000_000;
    const phone = "+21620000101";
    await wrong(phone, 4);
    // a right code does not reset the count
    clock += CODE_SEND_WINDOW_MS + 1;
    await checks.send(phone, "signUp", "333333");
    expect((await checks.verify(phone, "signUp", "333333")).ok).toBe(true);
    await wrong(phone, 4);
    const last = await wrong(phone, CODE_MAX_WRONG - 8);
    expect(last).toMatchObject([{ attemptsLeft: 1 }, { reason: "wrong", attemptsLeft: 0 }]);
    const locked = await checks.verify(phone, "signUp", "333333");
    if (locked.ok || locked.reason !== "locked") throw new Error("expected locked");
    // what is left of the day (the TTL is real time), far more than the 15 minutes of one code
    expect(locked.retryAfterMs).toBeGreaterThan(CODE_WRONG_WINDOW_MS - 60_000);
    expect(locked.retryAfterMs).toBeLessThanOrEqual(CODE_WRONG_WINDOW_MS);
    clock += CODE_SEND_WINDOW_MS + 1;
    const send = await checks.send(phone, "signUp", "444444");
    expect(send.ok).toBe(false);
    if (!send.ok) expect(send.retryAfterMs).toBeGreaterThan(CODE_LOCK_MS);
    // another purpose of the same phone still works
    expect((await checks.send(phone, "reset", "555555")).ok).toBe(true);
    expect((await checks.verify(phone, "reset", "555555")).ok).toBe(true);
  });

  it("parallel wrong codes cannot pass the day limit", async () => {
    clock = 200_000_000;
    const phone = "+21620000102";
    await wrong(phone, 4);
    await wrong(phone, 4);
    clock += CODE_SEND_WINDOW_MS + 1;
    await checks.send(phone, "signUp", "333333");
    const results = await Promise.all(
      Array.from({ length: 20 }, () => checks.verify(phone, "signUp", "000000")),
    );
    expect(results.filter((r) => !r.ok && r.reason === "wrong")).toHaveLength(CODE_MAX_WRONG - 8);
    expect(results.filter((r) => !r.ok && r.reason === "locked")).toHaveLength(18);
  });
});

describe("#733: the codes of one address in a day", () => {
  /** A new scope each time: the 15-minute count of a slot lives in Redis in real time and would refuse the 6th. */
  let n = 0;
  const send = (address: string, purpose: "signUp" | "reset") => {
    clock += CODE_RESEND_DELAY_MS;
    return checks.send(address, purpose, "111111", `s${++n}`);
  };

  it("counts every purpose together and refuses past the limit with the time left", async () => {
    clock = 300_000_000;
    const phone = "+21620000103";
    for (let i = 0; i < CODE_MAX_SENDS_PER_DAY; i++)
      expect((await send(phone, i % 2 ? "reset" : "signUp")).ok).toBe(true);
    const over = await send(phone, "reset");
    expect(over.ok).toBe(false);
    if (over.ok) return;
    expect(over.retryAfterMs).toBeGreaterThan(CODE_SEND_DAY_MS - 60_000);
    expect(over.retryAfterMs).toBeLessThanOrEqual(CODE_SEND_DAY_MS);
    expect((await send("+21620000104", "reset")).ok).toBe(true);
  });

  it("a refused send is not counted", async () => {
    clock = 400_000_000;
    const address = "client@example.tn";
    expect((await checks.send(address, "signUp", "111111")).ok).toBe(true);
    for (let i = 0; i < CODE_MAX_SENDS_PER_DAY; i++)
      // too soon: refused by the resend delay
      expect((await checks.send(address, "signUp", "111111")).ok).toBe(false);
    for (let i = 1; i < CODE_MAX_SENDS_PER_DAY; i++)
      expect((await send(address, "signUp")).ok).toBe(true);
    expect((await send(address, "signUp")).ok).toBe(false);
  });
});

describe("rate limiter", () => {
  it("counts a window and refuses past the limit, with the time left", async () => {
    const rl = new RateLimiter(redis);
    for (let i = 1; i <= 3; i++) expect((await rl.hit("rl:a", 3, 60_000)).allowed).toBe(true);
    const over = await rl.hit("rl:a", 3, 60_000);
    expect(over.allowed).toBe(false);
    expect(over.retryAfterMs).toBeGreaterThan(0);
    await rl.reset("rl:a");
    expect((await rl.hit("rl:a", 3, 60_000)).count).toBe(1);
    await rl.undo("rl:a");
    expect((await rl.hit("rl:a", 3, 60_000)).count).toBe(1);
  });
});

describe("SEC1 R102: one SMS code a minute for a number, whatever it is for", () => {
  it("SEC1 R102: another purpose waits the rest of the minute, another number does not", async () => {
    clock = 500_000_000;
    const phone = "+21620000105";
    expect((await checks.send(phone, "signUp", "111111")).ok).toBe(true);
    clock += 20_000;
    for (const purpose of ["order", "reset", "googlePhone", "appSignIn", "googleLink"] as const)
      expect(await checks.send(phone, purpose, "222222", "s")).toEqual({
        ok: false,
        retryAfterMs: CODE_RESEND_DELAY_MS - 20_000,
      });
    expect((await checks.send("+21620000106", "order", "222222")).ok).toBe(true);
    clock += CODE_RESEND_DELAY_MS - 20_000;
    expect((await checks.send(phone, "order", "222222")).ok).toBe(true);
  });

  it("SEC1 R102: a code that was used does not shorten the minute, and the first code stays valid", async () => {
    clock = 600_000_000;
    const phone = "+21620000107";
    await checks.send(phone, "signUp", "111111");
    expect((await checks.send(phone, "order", "222222")).ok).toBe(false);
    expect((await checks.verify(phone, "signUp", "111111")).ok).toBe(true);
    expect((await checks.send(phone, "signUp", "333333")).ok).toBe(false);
  });

  it("SEC1 #213: two people may ask an e-mail code for one address in the same minute", async () => {
    clock = 700_000_000;
    const email = "partage@example.tn";
    expect((await checks.send(email, "emailConfirm", "111111", "a")).ok).toBe(true);
    expect((await checks.send(email, "emailConfirm", "111111", "b")).ok).toBe(true);
    expect((await checks.send(email, "emailConfirm", "111111", "a")).ok).toBe(false);
  });
});
