import { Capacitor } from "@capacitor/core";
import { createNativeVibrate } from "./native-vibrate";

/**
 * The sound of the AL05 alert (LIV-03): a repeating tone made with the Web Audio API (no audio file) and a vibration pattern.
 * It never throws when a browser has no `AudioContext` or no `navigator.vibrate`, or blocks audio until the user has tapped:
 * the alert still shows, and the screen says the sound is off (`status` "blocked" or "unsupported"). One tap on the "Activer le
 * son" button (`unlock`) allows audio for the rest of the session.
 */

type AudioContextLike = {
  state: string;
  resume(): Promise<void>;
  onstatechange: (() => void) | null;
  destination: unknown;
  currentTime: number;
  createOscillator(): {
    type: string;
    frequency: { value: number };
    connect(node: unknown): unknown;
    start(when?: number): void;
    stop(when?: number): void;
  };
  createGain(): {
    gain: { value: number };
    connect(node: unknown): unknown;
  };
};

export type AlertSoundEnv = {
  AudioContextCtor: (new () => AudioContextLike) | undefined;
  vibrate: ((pattern: number | number[]) => boolean) | undefined;
};

export type SoundStatus = "idle" | "playing" | "blocked" | "unsupported";
export type SoundSnapshot = { status: SoundStatus; unlocked: boolean };

/** Sound design, not business values: a short two-note beep, repeated. */
const REPEAT_MS = 1500;
const BEEP_HZ = 880;
const BEEP_S = 0.25;
const VOLUME = 0.2;
const VIBRATION_MS = [400, 200, 400];

export function createAlertSound(env: AlertSoundEnv) {
  let context: AudioContextLike | null = null;
  let broken = env.AudioContextCtor === undefined;
  let wanted = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let vibrationTimer: ReturnType<typeof setInterval> | null = null;
  let snapshot: SoundSnapshot = { status: broken ? "unsupported" : "idle", unlocked: false };
  const listeners = new Set<() => void>();

  const vibrate = (pattern: number | number[]) => {
    try {
      env.vibrate?.(pattern);
    } catch {
      // A browser that refuses the vibration: nothing to do.
    }
  };

  function ensureContext(): AudioContextLike | null {
    if (broken) return null;
    if (context !== null) return context;
    try {
      const created = new (
        env.AudioContextCtor as NonNullable<AlertSoundEnv["AudioContextCtor"]>
      )();
      created.onstatechange = () => sync();
      context = created;
    } catch {
      broken = true;
    }
    return context;
  }

  function beep() {
    if (context === null) return;
    try {
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.type = "sine";
      oscillator.frequency.value = BEEP_HZ;
      gain.gain.value = VOLUME;
      oscillator.connect(gain);
      gain.connect(context.destination);
      oscillator.start(context.currentTime);
      oscillator.stop(context.currentTime + BEEP_S);
    } catch {
      // One missed beep must not stop the alert.
    }
  }

  function begin() {
    if (timer !== null) return;
    beep();
    timer = setInterval(beep, REPEAT_MS);
  }

  /** The vibration does not depend on the audio state: blocked or missing audio still vibrates. */
  function beginVibration() {
    if (vibrationTimer !== null) return;
    vibrate(VIBRATION_MS);
    vibrationTimer = setInterval(() => vibrate(VIBRATION_MS), REPEAT_MS);
  }

  function endVibration() {
    if (vibrationTimer !== null) clearInterval(vibrationTimer);
    vibrationTimer = null;
    vibrate(0);
  }

  function end() {
    if (timer !== null) clearInterval(timer);
    timer = null;
  }

  function compute(): SoundSnapshot {
    const unlocked = context?.state === "running";
    if (broken) return { status: "unsupported", unlocked: false };
    if (!wanted) return { status: "idle", unlocked };
    return { status: unlocked ? "playing" : "blocked", unlocked };
  }

  /** Brings the tone and the snapshot in line with `wanted` and the state of the context. */
  function sync() {
    if (wanted && context?.state === "running") begin();
    else end();
    const next = compute();
    if (next.status !== snapshot.status || next.unlocked !== snapshot.unlocked) {
      snapshot = next;
      for (const listener of listeners) listener();
    }
  }

  return {
    /** An alert opened: play until `stop`. Blocked audio is not an error: the status says so. */
    start() {
      wanted = true;
      beginVibration();
      const audio = ensureContext();
      if (audio === null) {
        // No audio: the vibration alone.
        sync();
        return;
      }
      sync();
      if (audio.state !== "running") {
        try {
          audio.resume().then(sync, sync);
        } catch {
          // resume() missing or throwing: stays blocked.
        }
      }
    },

    /** The alert closed (accepted, refused, expired, closed): silence and no vibration. */
    stop() {
      wanted = false;
      endVibration();
      sync();
    },

    /**
     * Allows audio for the session, and plays the tone if an alert is open. A browser needs a tap for it; the Android app does not and
     * calls it when the button's place on the home screen is shown (`EnableSound`).
     */
    async unlock() {
      const audio = ensureContext();
      if (audio === null) return;
      try {
        await audio.resume();
      } catch {
        // Still blocked.
      }
      sync();
    },

    getSnapshot(): SoundSnapshot {
      return snapshot;
    },

    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

export type AlertSound = ReturnType<typeof createAlertSound>;

function browserEnv(): AlertSoundEnv {
  const w = window as unknown as {
    AudioContext?: AlertSoundEnv["AudioContextCtor"];
    webkitAudioContext?: AlertSoundEnv["AudioContextCtor"];
  };
  return {
    AudioContextCtor: w.AudioContext ?? w.webkitAudioContext,
    vibrate: Capacitor.isNativePlatform()
      ? createNativeVibrate()
      : typeof navigator.vibrate === "function"
        ? navigator.vibrate.bind(navigator)
        : undefined,
  };
}

let shared: AlertSound | null = null;
/** The one sound of the app: unlocking it once unlocks it for every alert of the session. */
export function alertSound(): AlertSound {
  shared ??= createAlertSound(browserEnv());
  return shared;
}
