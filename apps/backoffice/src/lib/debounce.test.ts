import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDebounce } from "./debounce";

describe("createDebounce", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("runs once, after the quiet time, for a burst", () => {
    const fn = vi.fn();
    const d = createDebounce(fn, 300, 2000);
    d.call();
    vi.advanceTimersByTime(200);
    d.call();
    vi.advanceTimersByTime(299);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("a steady stream under the quiet time still runs at the max wait, then again after the last event", () => {
    const fn = vi.fn();
    const d = createDebounce(fn, 300, 2000);
    for (let t = 0; t < 4500; t += 100) {
      d.call();
      vi.advanceTimersByTime(100);
    }
    expect(fn).toHaveBeenCalledTimes(2); // at 2 s and 4 s
    vi.advanceTimersByTime(300);
    expect(fn).toHaveBeenCalledTimes(3); // the last event is always followed by a read
  });

  it("cancel drops a pending run", () => {
    const fn = vi.fn();
    const d = createDebounce(fn, 300, 2000);
    d.call();
    d.cancel();
    vi.advanceTimersByTime(5000);
    expect(fn).not.toHaveBeenCalled();
  });
});
