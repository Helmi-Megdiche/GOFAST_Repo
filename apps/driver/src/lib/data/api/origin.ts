/**
 * Where the native app finds the API: the build-time `VITE_FG_API_ORIGIN` (the WebView's own origin is https://localhost, and the API
 * has no CORS, so the app sends natively to this origin). The browser build ignores it: same origin. `scripts/build-android-api.mjs`
 * imports this file in Node, so it has no import and only erasable types.
 */

/** A bare origin: https, or http://localhost in a dev build (`adb reverse`). Anything else is null. */
export function nativeApiOrigin(raw: string | undefined, dev: boolean): string | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.origin !== raw) return null;
  if (url.protocol === "https:") return raw;
  return dev && url.protocol === "http:" && url.hostname === "localhost" ? raw : null;
}

/** The origin of this build, or null: every call of the native app then fails as `unavailable` and nothing is sent. */
export function buildApiOrigin(): string | null {
  return nativeApiOrigin(
    import.meta.env.VITE_FG_API_ORIGIN,
    import.meta.env.DEV || import.meta.env.VITE_FG_DEV === "1",
  );
}
