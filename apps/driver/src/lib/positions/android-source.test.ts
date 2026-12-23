import { afterEach, describe, expect, it, vi } from "vitest";
import { createAndroidPositionSource, type AndroidPlugins } from "./android-source";
import type { PermissionStates } from "../permissions";
import { ANDROID_INTERVAL_MS } from "./constants";

const NOTE = { title: "En service", body: "Position partagée" };
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};
const states = (location: PermissionStates["location"]): PermissionStates => ({
  location,
  notifications: "granted",
  camera: "ask",
});

function setup(initial: PermissionStates["location"] = "granted") {
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  const removed = vi.fn();
  let location = initial;
  const plugins = {
    duty: {
      start: vi.fn(async (_options: unknown) => {}),
      stop: vi.fn(async () => {}),
      addListener: vi.fn(async (event: string, cb: (data: unknown) => void) => {
        const set = listeners.get(event) ?? new Set();
        listeners.set(event, set.add(cb));
        return {
          remove: async () => {
            removed(event);
            set.delete(cb);
          },
        };
      }),
    },
    permissions: {
      check: vi.fn(async () => states(location)),
      request: vi.fn(async (_options: { name: string }) => states(location)),
    },
  };
  const onSample = vi.fn();
  const onError = vi.fn();
  const source = createAndroidPositionSource(NOTE, plugins as unknown as AndroidPlugins);
  return {
    plugins,
    onSample,
    onError,
    removed,
    source,
    start: () => source.start(onSample, onError),
    setLocation: (value: PermissionStates["location"]) => {
      location = value;
    },
    emit: (event: string, data: unknown) => listeners.get(event)?.forEach((cb) => cb(data)),
  };
}
const visible = async (state: "hidden" | "visible" = "visible") => {
  Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
  await flush();
};
let stops: (() => void)[] = [];
afterEach(() => {
  stops.forEach((stop) => stop());
  stops = [];
});
const run = async (s: ReturnType<typeof setup>) => {
  const stop = s.start();
  stops.push(stop);
  await flush();
  return stop;
};

describe("T13 LIV-02 Android position source", () => {
  it("T13 LIV-02 approximate only: it reads, says so, and starts again once the exact position is allowed", async () => {
    const s = setup("approximate");
    await run(s);
    expect(s.onError).toHaveBeenCalledWith("approximate");
    expect(s.plugins.duty.start).toHaveBeenCalledTimes(1);
    const point = { lat: 1, lng: 2, accuracyM: 2000, at: 5 };
    s.emit("position", point);
    expect(s.onSample).toHaveBeenLastCalledWith({ ...point, approximate: true });
    s.setLocation("granted");
    await visible();
    expect(s.plugins.duty.start).toHaveBeenCalledTimes(2);
    s.emit("position", point);
    expect(s.onSample).toHaveBeenLastCalledWith({ ...point, approximate: false });
  });

  it("T13 LIV-02 granted: starts the service with the notification and the interval, and passes the points on", async () => {
    const s = setup();
    await run(s);
    expect(s.plugins.duty.start).toHaveBeenCalledWith({
      ...NOTE,
      intervalMs: ANDROID_INTERVAL_MS,
    });
    expect(ANDROID_INTERVAL_MS).toBe(15_000);
    const point = { lat: 36.8, lng: 10.18, accuracyM: 9, at: 1000 };
    s.emit("position", point);
    expect(s.onSample).toHaveBeenCalledWith({ ...point, approximate: false });
    s.emit("unavailable", {});
    expect(s.onError).toHaveBeenCalledWith("unavailable");
    expect(s.plugins.permissions.request).not.toHaveBeenCalled();
  });

  it("T13 approximate is enough to start", async () => {
    const s = setup("approximate");
    await run(s);
    expect(s.plugins.duty.start).toHaveBeenCalledTimes(1);
  });

  it("T13 'ask': requests once, then starts when granted", async () => {
    const s = setup("ask");
    s.plugins.permissions.request.mockImplementation(async () => states("granted"));
    await run(s);
    expect(s.plugins.permissions.request).toHaveBeenCalledWith({ name: "location" });
    expect(s.plugins.duty.start).toHaveBeenCalledTimes(1);
  });

  it.each(["ask", "blocked"] as const)(
    "T13 %s after asking: denied, nothing starts",
    async (state) => {
      const s = setup(state);
      await run(s);
      expect(s.onError).toHaveBeenCalledWith("denied");
      expect(s.plugins.duty.start).not.toHaveBeenCalled();
    },
  );

  it("T13 permission given later in the settings: the next visible starts, without asking again", async () => {
    const s = setup("ask");
    await run(s);
    await visible();
    expect(s.plugins.permissions.request).toHaveBeenCalledTimes(1);
    s.setLocation("granted");
    await visible("hidden");
    expect(s.plugins.duty.start).not.toHaveBeenCalled();
    await visible();
    expect(s.plugins.duty.start).toHaveBeenCalledTimes(1);
    await visible();
    expect(s.plugins.duty.start).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["DENIED", "denied"],
    ["NOT_VISIBLE", "unavailable"],
    [undefined, "unavailable"],
  ])(
    "T13 a start rejected with %s is '%s' and is tried again when visible",
    async (code, error) => {
      const s = setup();
      s.plugins.duty.start.mockRejectedValueOnce(Object.assign(new Error("x"), { code }));
      await run(s);
      expect(s.onError).toHaveBeenCalledWith(error);
      await visible();
      expect(s.plugins.duty.start).toHaveBeenCalledTimes(2);
    },
  );

  it("T13 never two begins at once", async () => {
    const s = setup();
    let done: () => void = () => {};
    s.plugins.duty.start.mockImplementation(() => new Promise<void>((r) => (done = r)));
    await run(s);
    await visible();
    await visible();
    expect(s.plugins.duty.start).toHaveBeenCalledTimes(1);
    done();
  });

  it("T13 LIV-02 stop: removes both listeners, stops the service and passes nothing more on", async () => {
    const s = setup();
    const stop = await run(s);
    stop();
    await flush();
    expect(s.plugins.duty.stop).toHaveBeenCalledTimes(1);
    expect(s.removed).toHaveBeenCalledTimes(2);
    s.emit("position", { lat: 1, lng: 2, accuracyM: 3, at: 4 });
    await visible();
    expect(s.onSample).not.toHaveBeenCalled();
    expect(s.plugins.duty.start).toHaveBeenCalledTimes(1);
  });

  it("T13 LIV-02 off duty before the permission answer: the service is never started (never off duty)", async () => {
    const s = setup("ask");
    let answer: (v: PermissionStates) => void = () => {};
    s.plugins.permissions.request.mockImplementation(() => new Promise((r) => (answer = r)));
    const stop = await run(s);
    stop();
    answer(states("granted"));
    await flush();
    expect(s.plugins.duty.start).not.toHaveBeenCalled();
    expect(s.onError).not.toHaveBeenCalled();
  });

  it("T13 a late answer of an old run neither stops nor feeds a newer one", async () => {
    const s = setup();
    let fail: (e: Error) => void = () => {};
    s.plugins.duty.start.mockImplementationOnce(() => new Promise<void>((_, r) => (fail = r)));
    const stop = await run(s);
    stop();
    const newSample = vi.fn();
    stops.push(s.source.start(newSample, vi.fn()));
    await flush();
    fail(new Error("late"));
    await flush();
    expect(s.plugins.duty.stop).toHaveBeenCalledTimes(1);
    expect(s.onError).not.toHaveBeenCalled();
    s.emit("position", { lat: 1, lng: 2, accuracyM: 3, at: 4 });
    expect(newSample).toHaveBeenCalledTimes(1);
    expect(s.onSample).not.toHaveBeenCalled();
  });
});
