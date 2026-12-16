/**
 * The ONLY boundary to where position points come from. Today: the browser's geolocation (web source). GOFAST will later put a GPS
 * unit in each car; that source would implement the same `PositionSource` and replace this one. Nothing is built for it now.
 *
 * Not in this slice: a native Android source that keeps sending with the screen locked (foreground service plugin). It comes after the
 * phone test; no Android manifest or Gradle change here. Until then the web source only runs while the app is on the screen.
 */
export type PositionSample = {
  lat: number;
  lng: number;
  accuracyM: number;
  /** Epoch ms of the reading (the phone clock). */
  at: number;
};

export type PositionSourceError = "denied" | "unavailable";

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
