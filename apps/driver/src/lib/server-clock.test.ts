import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLOCK_KEY, createDriverClock, createServerClock, type DriverClock } from "./server-clock";

const SERVER = Date.UTC(2026, 11, 9, 10, 0, 0);

describe("server clock", () => {
  it("is the phone clock until an answer carries the server time", () => {
    const clock = createServerClock(() => SERVER + 40_000);
    expect(clock.offsetMs()).toBe(0);
    expect(clock.nowMs()).toBe(SERVER + 40_000);
  });

  it.each([+40_000, -40_000])("keeps the offset of a phone %i ms away from the server", (skew) => {
    let phone = SERVER + skew;
    const clock = createServerClock(() => phone);
    clock.observe(new Date(SERVER).toISOString());
    expect(clock.offsetMs()).toBe(-skew);
    expect(clock.nowMs()).toBe(SERVER);
    phone += 5000;
    expect(clock.nowMs()).toBe(SERVER + 5000);
  });

  it("ignores an unreadable server time and keeps the last good offset", () => {
    const clock = createServerClock(() => SERVER + 10_000);
    clock.observe(new Date(SERVER).toISOString());
    clock.observe("not a date");
    expect(clock.offsetMs()).toBe(-10_000);
  });
});

describe("R402 #582 the clock that dates the driver's actions", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.restoreAllMocks());

  const MIN = 60_000;
  /** `real`: the true time passed; `skew`: how far the phone's clock is out; `slept`: what a page's count missed. */
  function phone(skew = 0) {
    const p = {
      real: 0,
      skew,
      slept: 0,
      /** A page: its count of the time passed starts at zero. */
      open() {
        const from = p.real - p.slept;
        return createDriverClock({
          phoneNow: () => SERVER + p.real + p.skew,
          elapsed: () => p.real - p.slept - from,
        });
      },
      header: () => new Date(SERVER + p.real).toISOString(),
    };
    return p;
  }
  const pressed = (clock: DriverClock) => Date.parse(clock.press()) - SERVER;

  it("is the phone clock until the server answered once on this phone", () => {
    const p = phone(10 * MIN);
    const clock = p.open();
    expect(clock.certain()).toBe("unknown");
    expect(clock.nowMs()).toBe(SERVER + p.skew);
    expect(pressed(clock)).toBe(p.skew);
    expect(localStorage.getItem(CLOCK_KEY)).toBeNull();
  });

  it.each([+10 * MIN, -10 * MIN, +25 * 60 * MIN])(
    "gives the server's time on a phone %i ms out",
    (skew) => {
      const p = phone(skew);
      const clock = p.open();
      clock.observe(p.header());
      expect(clock.nowMs()).toBe(SERVER + 1_000);
      p.real += 5 * MIN;
      expect(clock.nowMs()).toBe(SERVER + p.real + 1_000);
      expect(clock.certain()).toBe("yes");
    },
  );

  it("does not wobble on a slow answer, and every press is after the one before", () => {
    const p = phone();
    const clock = p.open();
    clock.observe(p.header());
    p.real += 10_000;
    clock.observe(new Date(SERVER).toISOString());
    expect(clock.nowMs()).toBe(SERVER + p.real + 1_000);
    const first = pressed(clock);
    expect(pressed(clock)).toBe(first + 1);
  });

  it("set back while the app is open: the time goes on, and the server is to be asked", () => {
    const p = phone(10 * MIN);
    const clock = p.open();
    clock.observe(p.header());
    p.real += MIN;
    p.skew = 0;
    expect(pressed(clock)).toBe(MIN + 1_000);
    expect(clock.certain()).toBe("no");
    clock.observe(p.header());
    expect(clock.certain()).toBe("yes");
  });

  it("set back while the app was closed: no press goes under the one before", () => {
    const p = phone();
    const first = p.open();
    first.observe(p.header());
    p.real += 10 * MIN;
    const before = pressed(first);
    p.real += MIN;
    p.skew = -60 * MIN;
    const next = p.open();
    expect(pressed(next)).toBeGreaterThan(before);
    expect(next.certain()).toBe("no");
  });

  it("set forward is not told from a sleep: the time jumps until the next answer", () => {
    const p = phone();
    const clock = p.open();
    clock.observe(p.header());
    p.skew = 24 * 60 * MIN;
    expect(pressed(clock)).toBeGreaterThan(p.skew);
    expect(clock.certain()).toBe("no");
    p.real += MIN;
    clock.observe(p.header());
    // The floor that clock set is brought to what the server takes.
    expect(pressed(clock)).toBeLessThan(p.real + 5 * MIN);
  });

  it("set forward and put right again without network: the time is right at once, and a code checked offline is not late", () => {
    const p = phone(10 * MIN);
    const clock = p.open();
    clock.observe(p.header());
    p.skew += 24 * 60 * MIN;
    clock.nowMs();
    p.real += MIN;
    p.skew -= 24 * 60 * MIN;
    expect(clock.nowMs()).toBe(SERVER + p.real + 1_000);
    expect(clock.certain()).toBe("no");
  });

  it.each([
    ["the phone slept", 10 * MIN, 10 * MIN],
    ["the page stood still", 10 * MIN, 0],
  ])("an answer read long after it was asked for says nothing: %s", (_name, passed, slept) => {
    const p = phone();
    const clock = p.open();
    clock.observe(p.header());
    const heard = clock.asking();
    const old = p.header();
    p.real += passed;
    p.slept += slept;
    heard(old);
    expect(clock.nowMs()).toBe(SERVER + p.real + 1_000);
    expect(clock.certain()).toBe(slept === 0 ? "yes" : "no");
    clock.asking()(p.header());
    expect(clock.certain()).toBe("yes");
  });

  it("a sleep keeps the time and asks for the server again", () => {
    const p = phone();
    const clock = p.open();
    clock.observe(p.header());
    p.real += 60 * MIN;
    p.slept += 60 * MIN;
    expect(clock.nowMs()).toBe(SERVER + p.real + 1_000);
    expect(clock.certain()).toBe("no");
  });

  it("two tabs share the floor", () => {
    const p = phone();
    const [a, b] = [p.open(), p.open()];
    a.observe(p.header());
    const first = pressed(a);
    expect(pressed(b)).toBe(first + 1);
    expect(pressed(a)).toBe(first + 2);
  });

  it("a floor another tab's clock pushed far ahead is not followed by a tab that is sure", () => {
    const p = phone();
    const sure = p.open();
    sure.observe(p.header());
    // A tab that reads the same phone, with what an older clock left it.
    localStorage.setItem(CLOCK_KEY, JSON.stringify({ offset: 0, floor: SERVER + 60 * MIN }));
    expect(pressed(sure)).toBeLessThan(5 * MIN);
  });

  it("two tabs hearing the server do not keep waking each other with writes", () => {
    const p = phone();
    const [a, b] = [p.open(), p.open()];
    a.observe(p.header());
    b.observe(p.header());
    const writes = vi.spyOn(Storage.prototype, "setItem");
    for (let i = 0; i < 10; i += 1) {
      a.observe(p.header());
      b.observe(p.header());
    }
    expect(writes).not.toHaveBeenCalled();
  });

  it("works from memory when the storage is blocked", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    const p = phone(10 * MIN);
    const clock = p.open();
    clock.observe(p.header());
    const first = pressed(clock);
    expect(first).toBe(1_001);
    expect(pressed(clock)).toBe(first + 1);
  });

  it.each(["{", "null", '{"offset":"1","floor":2}', '{"offset":1}'])(
    "reads a damaged row (%s) as none",
    (row) => {
      localStorage.setItem(CLOCK_KEY, row);
      const clock = phone().open();
      expect(clock.certain()).toBe("unknown");
      expect(pressed(clock)).toBe(0);
    },
  );
});
