import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createScanner, type Detector } from "./scanner";

const track = () => ({ stop: vi.fn() });
const streamOf = (tracks = [track()]) => ({ getTracks: () => tracks }) as unknown as MediaStream;
const video = () => {
  const el = document.createElement("video");
  Object.defineProperty(el, "readyState", { value: 4 });
  Object.defineProperty(el, "srcObject", { value: null, writable: true });
  el.play = vi.fn(async () => {});
  return el;
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("LIV-05 camera scanner wrapper", () => {
  it("LIV-05 asks for the rear camera and reports every code the detector reads", async () => {
    const getUserMedia = vi.fn(async () => streamOf());
    const detect = vi.fn(async () => [{ rawValue: "FG-1" }, { rawValue: "" }]);
    const scanner = createScanner({
      getUserMedia,
      loadDetector: async () => ({ detect }) as Detector,
      intervalMs: 100,
    });
    const onCode = vi.fn();
    expect(await scanner.start(video(), onCode)).toEqual({ ok: true });
    expect(getUserMedia).toHaveBeenCalledWith({ video: { facingMode: "environment" } });
    await vi.advanceTimersByTimeAsync(100);
    expect(onCode).toHaveBeenCalledTimes(1);
    expect(onCode).toHaveBeenCalledWith("FG-1");
    scanner.stop();
  });

  it("LIV-05 stop closes the tracks and ends the reading", async () => {
    const t = track();
    const detect = vi.fn(async () => [{ rawValue: "FG-1" }]);
    const scanner = createScanner({
      getUserMedia: async () => streamOf([t]),
      loadDetector: async () => ({ detect }) as Detector,
      intervalMs: 100,
    });
    const el = video();
    await scanner.start(el, vi.fn());
    scanner.stop();
    scanner.stop();
    expect(t.stop).toHaveBeenCalledTimes(1);
    expect(el.srcObject).toBeNull();
    await vi.advanceTimersByTimeAsync(500);
    expect(detect).not.toHaveBeenCalled();
  });

  it.each([
    ["NotAllowedError", "denied"],
    ["NotFoundError", "noCamera"],
  ])("LIV-05 a camera error %s is the result %s, never a throw", async (name, reason) => {
    const scanner = createScanner({
      getUserMedia: async () => {
        throw Object.assign(new Error("x"), { name });
      },
    });
    expect(await scanner.start(video(), vi.fn())).toEqual({ ok: false, reason });
  });

  it("LIV-05 no getUserMedia is noCamera", async () => {
    const real = navigator.mediaDevices;
    Object.defineProperty(navigator, "mediaDevices", { value: undefined, configurable: true });
    expect(await createScanner().start(video(), vi.fn())).toEqual({
      ok: false,
      reason: "noCamera",
    });
    Object.defineProperty(navigator, "mediaDevices", { value: real, configurable: true });
  });

  it("LIV-05 a detector that fails to load closes the camera and answers failed", async () => {
    const t = track();
    const scanner = createScanner({
      getUserMedia: async () => streamOf([t]),
      loadDetector: async () => {
        throw new Error("wasm");
      },
    });
    expect(await scanner.start(video(), vi.fn())).toEqual({ ok: false, reason: "failed" });
    expect(t.stop).toHaveBeenCalled();
  });

  it("LIV-05 a stop before the camera answers closes the late camera", async () => {
    const t = track();
    let release: (s: MediaStream) => void = () => {};
    const scanner = createScanner({
      getUserMedia: () => new Promise<MediaStream>((resolve) => (release = resolve)),
      loadDetector: async () => ({ detect: async () => [] }),
    });
    const started = scanner.start(video(), vi.fn());
    scanner.stop();
    release(streamOf([t]));
    expect(await started).toEqual({ ok: false, reason: "failed" });
    expect(t.stop).toHaveBeenCalled();
  });
});
