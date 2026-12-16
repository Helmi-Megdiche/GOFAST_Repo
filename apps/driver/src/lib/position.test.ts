import { afterEach, describe, expect, it, vi } from "vitest";
import { currentPosition } from "./position";

const setGeo = (value: unknown) =>
  Object.defineProperty(navigator, "geolocation", { value, configurable: true });
afterEach(() => setGeo(undefined));

describe("R403 one-shot position", () => {
  it("R403 returns lat, lng and accuracy of one reading, with the timeout asked", async () => {
    const getCurrentPosition = vi.fn(
      (ok: PositionCallback, _bad?: PositionErrorCallback, _o?: PositionOptions) =>
        ok({ coords: { latitude: 36.8, longitude: 10.18, accuracy: 12 } } as GeolocationPosition),
    );
    setGeo({ getCurrentPosition });
    expect(await currentPosition(5000)).toEqual({ lat: 36.8, lng: 10.18, accuracyM: 12 });
    expect(getCurrentPosition.mock.calls[0]![2]).toMatchObject({ timeout: 5000 });
  });
  it("R403 refused, failing or missing geolocation is null", async () => {
    setGeo({
      getCurrentPosition: (_: PositionCallback, bad: PositionErrorCallback) => bad({} as never),
    });
    expect(await currentPosition(100)).toBeNull();
    setGeo({
      getCurrentPosition: () => {
        throw new Error("x");
      },
    });
    expect(await currentPosition(100)).toBeNull();
    setGeo(undefined);
    expect(await currentPosition(100)).toBeNull();
  });
  it("R403 a call that never answers is null after the timeout", async () => {
    vi.useFakeTimers();
    setGeo({ getCurrentPosition: () => {} });
    const p = currentPosition(100);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await p).toBeNull();
    vi.useRealTimers();
  });
});
