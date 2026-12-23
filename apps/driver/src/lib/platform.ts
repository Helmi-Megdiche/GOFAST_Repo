import { Capacitor } from "@capacitor/core";

/**
 * How the sign-in session comes back (contract `POST /v1/driver/sessions`, field `transport`): `bearer` in the Android app (the
 * answer carries a `session_token`, kept in the Android Keystore), `cookie` everywhere else (the iPhone PWA and the browser rely on
 * the httpOnly session cookie). Read by the API adapter of the sign-in (`data/api/auth.ts`).
 */
export function signInTransport(): "bearer" | "cookie" {
  return Capacitor.isNativePlatform() ? "bearer" : "cookie";
}

/**
 * The `platform` of a registered phone (contract `POST /v1/driver/registrations`): `ios` needs the app open to send positions
 * (R305). In the native app Capacitor says it; on the web an iPhone or iPad is read from the user agent (iPadOS reports a Mac, told
 * apart by its touch points). Anything else is `android`.
 */
export function phonePlatform(): "android" | "ios" {
  const native = Capacitor.getPlatform();
  if (native === "android" || native === "ios") return native;
  const agent = navigator.userAgent;
  if (/iPhone|iPad|iPod/.test(agent)) return "ios";
  return agent.includes("Macintosh") && navigator.maxTouchPoints > 1 ? "ios" : "android";
}
