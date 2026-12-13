import { createHash, createHmac } from "node:crypto";
import { createChallenge, solveChallenge, verifySolution } from "altcha-lib";
import { describe, expect, it } from "vitest";
import { AltchaCaptcha, decodeAnswer, MemoryUsedAnswers } from "./captcha.ts";

const KEY = "k".repeat(40);
const T0 = new Date("2026-12-13T10:00:00Z");
const TTL = 10 * 60_000;
const make = (over: Partial<ConstructorParameters<typeof AltchaCaptcha>[0]> = {}) =>
  new AltchaCaptcha({
    hmacKey: KEY,
    ttlMs: TTL,
    maxNumber: 1000,
    used: new MemoryUsedAnswers(() => T0.getTime()),
    ...over,
  });

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64");
/** Solves a challenge by brute force, as the widget does. */
function solve(c: { challenge: string; salt: string; maxnumber: number }): number {
  for (let n = 0; n <= c.maxnumber; n += 1)
    if (
      createHash("sha256")
        .update(c.salt + n)
        .digest("hex") === c.challenge
    )
      return n;
  throw new Error("no solution");
}
async function answer(cap: AltchaCaptcha, at = T0) {
  const c = await cap.challenge(at);
  return {
    c,
    payload: b64({
      algorithm: c.algorithm,
      challenge: c.challenge,
      number: solve(c),
      salt: c.salt,
      signature: c.signature,
    }),
  };
}

describe("GH-27: ALTCHA v1, self-hosted (SHA-256 proof of work, signed expiry, single use)", () => {
  it("makes a challenge whose salt carries the expiry and whose signature is the HMAC of the challenge", async () => {
    const c = await make().challenge(T0);
    expect(c.algorithm).toBe("SHA-256");
    expect(c.maxnumber).toBe(1000);
    expect(c.salt).toMatch(/^[0-9a-f]{24}\?expires=\d+&$/);
    expect(Number(/expires=(\d+)/.exec(c.salt)?.[1]) * 1000).toBe(T0.getTime() + TTL);
    expect(c.signature).toBe(createHmac("sha256", KEY).update(c.challenge).digest("hex"));
  });

  it("accepts a solved challenge once (single use), and again after it is given back", async () => {
    const cap = make();
    const { payload } = await answer(cap);
    const first = await cap.spend(payload, T0);
    expect(first).not.toBeNull();
    expect(await cap.spend(payload, T0)).toBeNull();
    await first!.giveBack();
    expect(await cap.spend(payload, T0)).not.toBeNull();
  });

  it("refuses an answer at its expiry and after, accepts it one millisecond before", async () => {
    const cap = make();
    const { payload } = await answer(cap);
    expect(cap.check(payload, new Date(T0.getTime() + TTL))).toBeNull();
    expect(cap.check(payload, new Date(T0.getTime() + TTL + 60_000))).toBeNull();
    expect(cap.check(payload, new Date(T0.getTime() + TTL - 1))).toBe(T0.getTime() + TTL);
  });

  it("refuses a signature made with another key, a wrong number, a changed salt or expiry, another algorithm", async () => {
    const cap = make();
    const { c, payload } = await answer(cap);
    const p = decodeAnswer(payload)!;
    const other = await answer(make({ hmacKey: "o".repeat(40) }));
    const later = c.salt.replace(
      /expires=\d+/,
      `expires=${Math.floor(T0.getTime() / 1000) + 99_999}`,
    );
    const cases = {
      otherKey: other.payload,
      wrongNumber: b64({ ...p, number: p.number + 1 }),
      changedSalt: b64({ ...p, salt: later }),
      // The salt changed and the challenge recomputed to match: the signature still names the old challenge.
      resaltedChallenge: b64({
        ...p,
        salt: later,
        challenge: createHash("sha256")
          .update(later + p.number)
          .digest("hex"),
      }),
      sha1: b64({ ...p, algorithm: "SHA-1" }),
      noExpiry: (() => {
        const salt = "abcdef&";
        const challenge = createHash("sha256")
          .update(salt + 3)
          .digest("hex");
        return b64({
          ...p,
          salt,
          number: 3,
          challenge,
          signature: createHmac("sha256", KEY).update(challenge).digest("hex"),
        });
      })(),
      // A query in the salt, but no `expires` in it.
      noExpiryParam: (() => {
        const salt = "abcdef?x=1&";
        const challenge = createHash("sha256")
          .update(salt + 3)
          .digest("hex");
        return b64({
          ...p,
          salt,
          number: 3,
          challenge,
          signature: createHmac("sha256", KEY).update(challenge).digest("hex"),
        });
      })(),
      notBase64: "%%%not base64%%%",
      notJson: Buffer.from("not json").toString("base64"),
      array: b64([1, 2]),
      numberAsText: b64({ ...p, number: String(p.number) }),
      negative: b64({ ...p, number: -1 }),
      overMax: b64({ ...p, number: 1001 }),
      tooLong: "A".repeat(2052),
      empty: "",
    };
    for (const [name, bad] of Object.entries(cases))
      expect(await cap.spend(bad, T0), name).toBeNull();
    // The good one still passes after all of these (they spent nothing).
    expect(await cap.spend(payload, T0)).not.toBeNull();
  });

  it("refuses a key shorter than 32 characters", () => {
    expect(() => make({ hmacKey: "short" })).toThrow(/32/);
  });

  // RV-12: the format is the widget's, checked against altcha-lib 1.4.1 (the v1 reference implementation) in both directions.
  it("is compatible with the v1 reference (altcha-lib 1.4.1): each side accepts the other's challenge and answer", async () => {
    const now = new Date();
    const cap = make();
    const ours = await cap.challenge(now);
    const solved = await solveChallenge(ours.challenge, ours.salt, ours.algorithm, ours.maxnumber)
      .promise;
    const payload = b64({ ...ours, number: solved!.number, maxnumber: undefined });
    expect(await verifySolution(payload, KEY, true)).toBe(true);
    expect(cap.check(payload, now)).not.toBeNull();

    const theirs = await createChallenge({
      hmacKey: KEY,
      maxNumber: 1000,
      expires: new Date(now.getTime() + 60_000),
    });
    const n = solve({ ...theirs, maxnumber: theirs.maxnumber ?? 1000 });
    const back = b64({
      algorithm: theirs.algorithm,
      challenge: theirs.challenge,
      number: n,
      salt: theirs.salt,
      signature: theirs.signature,
    });
    expect(cap.check(back, now)).not.toBeNull();
    expect(await verifySolution(back, "x".repeat(40), true)).toBe(false);
  });
});
