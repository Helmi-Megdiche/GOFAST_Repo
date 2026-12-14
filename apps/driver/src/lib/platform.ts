import { Capacitor } from "@capacitor/core";

/**
 * How the sign-in session comes back (contract `POST /v1/driver/sessions`, field `transport`): `bearer` in the Android app (the
 * answer carries a `session_token`, kept in the Android Keystore), `cookie` everywhere else (the iPhone PWA and the browser rely on
 * the httpOnly session cookie). No network call uses it yet: the app is mock-only.
 */
export function signInTransport(): "bearer" | "cookie" {
  return Capacitor.isNativePlatform() ? "bearer" : "cookie";
}
