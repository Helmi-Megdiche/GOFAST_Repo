/**
 * Where a native app finds the API: its build-time origin (the WebView's own origin is https://localhost, and the API has no CORS, so
 * the app sends natively to this origin). The apps' `android:apiapk` scripts import this file in Node, so it has no import and only
 * erasable types.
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
