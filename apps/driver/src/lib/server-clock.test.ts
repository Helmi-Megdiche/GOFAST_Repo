import { describe, expect, it } from "vitest";
import { createServerClock } from "./server-clock";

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
