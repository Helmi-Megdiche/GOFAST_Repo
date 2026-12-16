/**
 * R403, LIV-07: the driver's position for a proof or a failed delivery. One reading at the moment of the action: no watch, no
 * storage, nothing logged. Null when the phone has none (permission refused, no signal, timeout): the screen then uses the kinds
 * that do not need a position.
 */
export type CurrentPosition = { lat: number; lng: number; accuracyM: number };

export function currentPosition(timeoutMs: number): Promise<CurrentPosition | null> {
  return new Promise((resolve) => {
    const geo = typeof navigator === "undefined" ? undefined : navigator.geolocation;
    if (!geo) return resolve(null);
    // Some phones never call back when the prompt is ignored: the timer ends the wait too.
    const timer = setTimeout(() => resolve(null), timeoutMs + 500);
    const done = (value: CurrentPosition | null) => {
      clearTimeout(timer);
      resolve(value);
    };
    try {
      geo.getCurrentPosition(
        (p) =>
          done({ lat: p.coords.latitude, lng: p.coords.longitude, accuracyM: p.coords.accuracy }),
        () => done(null),
        { enableHighAccuracy: true, timeout: timeoutMs, maximumAge: 0 },
      );
    } catch {
      done(null);
    }
  });
}
