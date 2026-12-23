import { Capacitor } from "@capacitor/core";
import { createAndroidPositionSource } from "./android-source";

/**
 * The ONLY boundary to where position points come from. Two sources: the browser's geolocation (web and iPhone: it runs only while
 * the app is on the screen) and the Android app's foreground service (it goes on with the screen locked). GOFAST will later put a GPS
 * unit in each car; that source would implement the same `PositionSource` and replace these. Nothing is built for it now.
 */
export type PositionSample = {
  lat: number;
  lng: number;
  accuracyM: number;
  /** Epoch ms of the reading (the phone clock). */
  at: number;
  /** The driver allowed the approximate position only: Android then gives few and vague points. */
  approximate?: boolean;
};

/** `approximate`: the reading goes on, but the exact position is not allowed. */
export type PositionSourceError = "denied" | "unavailable" | "approximate";

export interface PositionSource {
  /** Starts reading. Returns the stop function. */
  start(
    onSample: (sample: PositionSample) => void,
    onError: (error: PositionSourceError) => void,
  ): () => void;
}

/** `navigator.geolocation.watchPosition`, high accuracy, no cached reading. */
export function createWebPositionSource(
  geolocation: Geolocation | undefined = typeof navigator === "undefined"
    ? undefined
    : navigator.geolocation,
): PositionSource {
  return {
    start(onSample, onError) {
      if (!geolocation) {
        queueMicrotask(() => onError("unavailable"));
        return () => {};
      }
      const id = geolocation.watchPosition(
        (p) =>
          onSample({
            lat: p.coords.latitude,
            lng: p.coords.longitude,
            accuracyM: p.coords.accuracy,
            at: p.timestamp,
          }),
        // PERMISSION_DENIED is 1; a timeout or an unavailable position is "unavailable".
        (e) => onError(e.code === 1 ? "denied" : "unavailable"),
        { enableHighAccuracy: true, maximumAge: 0 },
      );
      return () => geolocation.clearWatch(id);
    },
  };
}

export function createPositionSource(notification: {
  title: string;
  body: string;
}): PositionSource {
  return Capacitor.getPlatform() === "android"
    ? createAndroidPositionSource(notification)
    : createWebPositionSource();
}
