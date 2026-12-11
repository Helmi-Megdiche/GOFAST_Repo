import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAlertSound, type AlertSoundEnv } from "./alert-sound";

type Listener = () => void;

/** A fake Web Audio context. `state` starts as given; `resume()` is what the test says it is. */
class FakeContext {
  static instances: FakeContext[] = [];
  static initial: "running" | "suspended" = "running";
  static resumeMode: "grant" | "pending" | "reject" = "grant";
  state: "running" | "suspended" = FakeContext.initial;
  oscillators = 0;
  started = 0;
  onstatechange: Listener | null = null;
  destination = {};
  currentTime = 0;
  constructor() {
    FakeContext.instances.push(this);
  }
  resume(): Promise<void> {
    if (FakeContext.resumeMode === "reject") return Promise.reject(new Error("blocked"));
    if (FakeContext.resumeMode === "pending") return new Promise(() => undefined);
    this.state = "running";
    this.onstatechange?.();
    return Promise.resolve();
  }
  /** What the browser does when the user taps somewhere else. */
  becomeRunning() {
    this.state = "running";
    this.onstatechange?.();
  }
  createOscillator() {
    this.oscillators += 1;
    return {
      frequency: { value: 0 },
      type: "sine",
      connect: () => undefined,
      start: () => {
        this.started += 1;
      },
      stop: () => undefined,
    };
  }
  createGain() {
    return {
      gain: { value: 0, setValueAtTime: () => undefined, linearRampToValueAtTime: () => undefined },
      connect: () => undefined,
    };
  }
}

const ctx = () => FakeContext.instances[0] as FakeContext;
const env = (over: Partial<AlertSoundEnv> = {}): AlertSoundEnv => ({
  AudioContextCtor: FakeContext as unknown as AlertSoundEnv["AudioContextCtor"],
  vibrate: vi.fn(() => true),
  ...over,
});

beforeEach(() => {
  FakeContext.instances = [];
  FakeContext.initial = "running";
  FakeContext.resumeMode = "grant";
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

describe("alert sound: a tone that repeats while the alert is open", () => {
  it("plays at once, repeats every interval, and stops on stop() (no tone after it)", () => {
    const sound = createAlertSound(env());
    sound.start();
    expect(ctx().started).toBe(1);
    expect(sound.getSnapshot().status).toBe("playing");
    vi.advanceTimersByTime(3000);
    const whilePlaying = ctx().started;
    expect(whilePlaying).toBeGreaterThanOrEqual(3);
    sound.stop();
    expect(sound.getSnapshot().status).toBe("idle");
    vi.advanceTimersByTime(10_000);
    expect(ctx().started).toBe(whilePlaying);
  });

  it("start twice does not double the tone, stop twice is harmless", () => {
    const sound = createAlertSound(env());
    sound.start();
    sound.start();
    expect(ctx().started).toBe(1);
    // one timer: at 1.5 s and 3 s, two more tones (a second timer would make four)
    vi.advanceTimersByTime(3000);
    expect(ctx().started - 1).toBe(2);
    sound.stop();
    expect(() => sound.stop()).not.toThrow();
  });

  it("can start again after a stop (the next alert)", () => {
    const sound = createAlertSound(env());
    sound.start();
    sound.stop();
    const before = ctx().started;
    sound.start();
    expect(ctx().started).toBe(before + 1);
    expect(FakeContext.instances).toHaveLength(1);
  });

  it("vibrates with a pattern while it plays and cancels with 0 on stop", () => {
    const vibrate = vi.fn(() => true);
    const sound = createAlertSound(env({ vibrate }));
    sound.start();
    expect(vibrate).toHaveBeenCalledWith(expect.any(Array));
    sound.stop();
    expect(vibrate).toHaveBeenLastCalledWith(0);
  });
});

describe("alert sound: missing APIs never throw", () => {
  it("no AudioContext at all: unsupported, no throw, the vibration still works", () => {
    const vibrate = vi.fn(() => true);
    const sound = createAlertSound({ AudioContextCtor: undefined, vibrate });
    expect(() => sound.start()).not.toThrow();
    expect(sound.getSnapshot()).toEqual({ status: "unsupported", unlocked: false });
    expect(vibrate).toHaveBeenCalled();
    expect(() => sound.stop()).not.toThrow();
    expect(sound.getSnapshot().status).toBe("unsupported");
  });

  it("no AudioContext: unlock resolves and changes nothing", async () => {
    const sound = createAlertSound({ AudioContextCtor: undefined, vibrate: undefined });
    await expect(sound.unlock()).resolves.toBeUndefined();
    expect(sound.getSnapshot().unlocked).toBe(false);
  });

  it("no vibrate: no throw", () => {
    const sound = createAlertSound(env({ vibrate: undefined }));
    expect(() => {
      sound.start();
      sound.stop();
    }).not.toThrow();
  });

  it("a vibrate that throws: no throw, the tone still plays", () => {
    const vibrate = vi.fn(() => {
      throw new Error("not allowed");
    });
    const sound = createAlertSound(env({ vibrate }));
    expect(() => sound.start()).not.toThrow();
    expect(ctx().started).toBe(1);
  });

  it("an AudioContext constructor that throws: unsupported, no throw", () => {
    class Broken {
      constructor() {
        throw new Error("no audio device");
      }
    }
    const sound = createAlertSound(
      env({ AudioContextCtor: Broken as unknown as AlertSoundEnv["AudioContextCtor"] }),
    );
    expect(() => sound.start()).not.toThrow();
    expect(sound.getSnapshot().status).toBe("unsupported");
  });

  it("an oscillator that throws: no throw out of start or of the timer", () => {
    const sound = createAlertSound(env());
    sound.start();
    ctx().createOscillator = () => {
      throw new Error("boom");
    };
    expect(() => vi.advanceTimersByTime(5000)).not.toThrow();
  });
});

describe("alert sound: blocked until the user taps", () => {
  beforeEach(() => {
    FakeContext.initial = "suspended";
    FakeContext.resumeMode = "pending";
  });

  it("start while the browser blocks audio: status blocked, no tone, no throw", () => {
    const sound = createAlertSound(env());
    expect(() => sound.start()).not.toThrow();
    expect(sound.getSnapshot()).toEqual({ status: "blocked", unlocked: false });
    vi.advanceTimersByTime(5000);
    expect(ctx().started).toBe(0);
  });

  it("blocked audio still vibrates, repeatedly, and stops vibrating on stop (S3)", () => {
    const vibrate = vi.fn(() => true);
    const sound = createAlertSound(env({ vibrate }));
    sound.start();
    expect(sound.getSnapshot().status).toBe("blocked");
    expect(ctx().started).toBe(0);
    expect(vibrate).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(3000);
    expect(vibrate).toHaveBeenCalledTimes(3);
    sound.stop();
    expect(vibrate).toHaveBeenLastCalledWith(0);
    const calls = vibrate.mock.calls.length;
    vi.advanceTimersByTime(10_000);
    expect(vibrate).toHaveBeenCalledTimes(calls);
  });

  it("no AudioContext: the vibration repeats too, and a second start does not double it (S3)", () => {
    const vibrate = vi.fn(() => true);
    const sound = createAlertSound({ AudioContextCtor: undefined, vibrate });
    sound.start();
    sound.start();
    vi.advanceTimersByTime(3000);
    expect(vibrate).toHaveBeenCalledTimes(3);
    sound.stop();
  });

  it("a resume() that rejects: still blocked, no throw", async () => {
    FakeContext.resumeMode = "reject";
    const sound = createAlertSound(env());
    sound.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(sound.getSnapshot().status).toBe("blocked");
  });

  it("unlock() (a tap) starts the tone of an alert that is open", async () => {
    const sound = createAlertSound(env());
    sound.start();
    FakeContext.resumeMode = "grant";
    await sound.unlock();
    expect(sound.getSnapshot()).toEqual({ status: "playing", unlocked: true });
    expect(ctx().started).toBeGreaterThanOrEqual(1);
  });

  it("unlock() with no alert open unlocks and plays nothing; the next alert plays at once", async () => {
    FakeContext.resumeMode = "grant";
    const sound = createAlertSound(env());
    await sound.unlock();
    expect(sound.getSnapshot()).toEqual({ status: "idle", unlocked: true });
    expect(ctx().started).toBe(0);
    sound.start();
    expect(ctx().started).toBe(1);
  });

  it("an alert closed before the tap: the tap does not start a tone", async () => {
    const sound = createAlertSound(env());
    sound.start();
    sound.stop();
    FakeContext.resumeMode = "grant";
    await sound.unlock();
    vi.advanceTimersByTime(5000);
    expect(ctx().started).toBe(0);
  });

  it("the browser unlocking the context by itself (a tap elsewhere) starts the tone of an open alert", () => {
    const sound = createAlertSound(env());
    sound.start();
    ctx().becomeRunning();
    expect(sound.getSnapshot().status).toBe("playing");
    expect(ctx().started).toBe(1);
  });
});

describe("alert sound: subscribers (the screen reads it with useSyncExternalStore)", () => {
  it("notifies on every change of status, and the snapshot is the same object while nothing changes", () => {
    const sound = createAlertSound(env());
    const listener = vi.fn();
    const off = sound.subscribe(listener);
    const first = sound.getSnapshot();
    expect(sound.getSnapshot()).toBe(first);
    sound.start();
    expect(listener).toHaveBeenCalled();
    const playing = sound.getSnapshot();
    expect(sound.getSnapshot()).toBe(playing);
    expect(playing).not.toBe(first);
    const calls = listener.mock.calls.length;
    sound.stop();
    expect(listener.mock.calls.length).toBeGreaterThan(calls);
    off();
    const after = listener.mock.calls.length;
    sound.start();
    expect(listener.mock.calls.length).toBe(after);
  });
});
