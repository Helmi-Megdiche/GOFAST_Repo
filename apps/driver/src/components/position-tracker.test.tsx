import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PositionSendResult } from "@/lib/data/ports";
import type { PositionSource } from "@/lib/positions/source";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const send = vi.fn(async (..._args: unknown[]): Promise<PositionSendResult> => ({
  kind: "ok",
  recorded: 1,
  ignored: 0,
}));
let onDuty = true;
let iphone = false;
let nowMs = Date.UTC(2026, 11, 16, 10, 0, 0);
vi.mock("@/lib/data", () => ({ positionPort: () => ({ send }) }));
vi.mock("@/components/require-session", () => ({ useSession: () => ({ driverId: "d1" }) }));
vi.mock("@/components/missions-provider", () => ({
  useMissions: () => ({ duty: { onDuty, since: null } }),
}));
vi.mock("@/lib/positions/platform", () => ({ isIphoneApp: () => iphone }));
vi.mock("use-intl", () => ({ useTranslations: () => (key: string) => key }));
vi.mock("@/lib/clock", () => ({ now: () => nowMs }));

const { PositionTracker, usePosition } = await import("./position-tracker");

let root: Root;
let host: HTMLElement;
let emit: Parameters<PositionSource["start"]>[0] = () => {};
let fail: Parameters<PositionSource["start"]>[1] = () => {};
const stopped = vi.fn();
const starts = vi.fn();
const source: PositionSource = {
  start(onSample, onError) {
    emit = onSample;
    fail = onError;
    starts();
    return stopped;
  },
};

function Probe() {
  const p = usePosition();
  return (
    <button onClick={p.resume}>
      {p.status}|{String(p.lostMinutes)}
    </button>
  );
}
const view = () => host.textContent;
const mount = () =>
  act(async () => {
    root.render(
      <PositionTracker source={source}>
        <Probe />
      </PositionTracker>,
    );
  });
const visibility = (state: "hidden" | "visible") => {
  Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
  act(() => void document.dispatchEvent(new Event("visibilitychange")));
};

beforeEach(() => {
  vi.clearAllMocks();
  send.mockImplementation(async () => ({ kind: "ok", recorded: 1, ignored: 0 }));
  onDuty = true;
  iphone = false;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  vi.useRealTimers();
  act(() => root.unmount());
  host.remove();
});

describe("T13 LIV-02 position tracker", () => {
  it("T13 LIV-02 on duty: reads, sends the first point at once and says sharing", async () => {
    await mount();
    expect(view()).toBe("off|null");
    await act(async () => emit({ lat: 36.8, lng: 10.18, accuracyM: 9, at: nowMs }));
    expect(view()).toBe("sharing|null");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("T13 LIV-02 off duty: nothing is read; unmount stops the source", async () => {
    onDuty = false;
    await mount();
    expect(starts).not.toHaveBeenCalled();
    expect(view()).toBe("off|null");
    onDuty = true;
    await mount();
    expect(starts).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
    expect(stopped).toHaveBeenCalled();
    root = createRoot(host);
  });

  it("T13 LIV-02 without a given source: a re-render does not restart the source", async () => {
    const watch = vi.fn(() => 1);
    Object.defineProperty(navigator, "geolocation", {
      value: { watchPosition: watch, clearWatch: vi.fn() },
      configurable: true,
    });
    const bare = () =>
      act(async () => {
        root.render(
          <PositionTracker>
            <Probe />
          </PositionTracker>,
        );
      });
    await bare();
    await bare();
    expect(watch).toHaveBeenCalledTimes(1);
  });

  it("T13 a refused permission and a missing position are told", async () => {
    await mount();
    await act(async () => fail("denied"));
    expect(view()).toBe("denied|null");
    await act(async () => fail("unavailable"));
    expect(view()).toBe("unavailable|null");
    await act(async () => fail("approximate"));
    expect(view()).toBe("approximate|null");
  });

  it("T13 R305 iPhone: back after 300 s hidden gives lostMinutes; resume clears it and reads again", async () => {
    iphone = true;
    await mount();
    visibility("hidden");
    nowMs += 301_000;
    visibility("visible");
    expect(view()).toBe("off|5");
    act(() => host.querySelector("button")?.click());
    expect(view()).toBe("off|null");
    expect(starts).toHaveBeenCalledTimes(2);
  });

  it("T13 R305 iPhone: hidden less than 300 s is no warning; Android never warns", async () => {
    iphone = true;
    await mount();
    visibility("hidden");
    nowMs += 120_000;
    visibility("visible");
    expect(view()).toBe("off|null");
    act(() => root.unmount());
    root = createRoot(host);
    iphone = false;
    await mount();
    visibility("hidden");
    nowMs += 400_000;
    visibility("visible");
    expect(view()).toBe("off|null");
  });

  it("T13 R305 on duty then off duty with the tree mounted: the source is stopped and nothing more is sent", async () => {
    vi.useFakeTimers();
    send.mockImplementation(async () => ({ kind: "unavailable" as const }));
    await mount();
    await act(async () => emit({ lat: 36.8, lng: 10.18, accuracyM: 9, at: nowMs }));
    expect(send).toHaveBeenCalledTimes(1);
    onDuty = false;
    await mount();
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(view()).toBe("off|null");
    await act(async () => emit({ lat: 36.9, lng: 10.2, accuracyM: 9, at: nowMs + 60_000 }));
    await act(async () => void vi.advanceTimersByTime(180_000));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("T13 R305 the server ending the session stops the status saying sharing", async () => {
    send.mockImplementation(async () => ({ kind: "ended" as const }));
    await mount();
    await act(async () => emit({ lat: 36.8, lng: 10.18, accuracyM: 9, at: nowMs }));
    expect(view()).toBe("unavailable|null");
    expect(stopped).toHaveBeenCalled();
    await act(async () => emit({ lat: 36.8, lng: 10.18, accuracyM: 9, at: nowMs + 60_000 }));
    expect(view()).toBe("unavailable|null");
  });

  it("T13 R305 resume keeps the points not sent yet and sends them with the next batch", async () => {
    vi.useFakeTimers();
    iphone = true;
    send.mockImplementation(async () => ({ kind: "unavailable" as const }));
    await mount();
    await act(async () => emit({ lat: 36.8, lng: 10.18, accuracyM: 9, at: nowMs }));
    const first = (send.mock.calls[0] as unknown as [{ eventId: string }[]])[0][0]?.eventId;
    visibility("hidden");
    nowMs += 301_000;
    visibility("visible");
    act(() => host.querySelector("button")?.click());
    expect(starts).toHaveBeenCalledTimes(2);
    await act(async () => emit({ lat: 36.8, lng: 10.18, accuracyM: 9, at: nowMs }));
    send.mockClear();
    await act(async () => void vi.advanceTimersByTime(60_000));
    const batch = (send.mock.calls[0] as unknown as [{ eventId: string }[]])[0];
    expect(batch).toHaveLength(2);
    expect(batch[0]?.eventId).toBe(first);
  });
});
