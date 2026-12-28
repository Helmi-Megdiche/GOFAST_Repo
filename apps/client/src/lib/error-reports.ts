import { Capacitor } from "@capacitor/core";
import { createNativeFetch } from "@fastgo/native/native-fetch";
import { nativeApiOrigin } from "@fastgo/native/origin";
import { startErrorReports } from "@fastgo/ui/error-report";
import { isPublicRoute } from "./app-fetch";

// #32: imported first by main.tsx, so the listener is there before the app's own modules run. Never with the session token. A mock
// build sends nothing.
if (!__FG_MOCK__) {
  // The same transport as app-session.ts: a DEV build in a plain browser stays on its own origin.
  const browser = __FG_DEV__ && !Capacitor.isNativePlatform();
  const origin = browser
    ? window.location.origin
    : nativeApiOrigin(import.meta.env.VITE_FG_API_ORIGIN, __FG_DEV__);
  if (origin) {
    const send = browser
      ? (request: Request) => fetch(request, { keepalive: true })
      : createNativeFetch({
          origin,
          token: () => null,
          isPublicRoute,
          stagingPass: __FG_STAGING_PASS__,
        });
    startErrorReports({
      app: "client",
      send: (report) =>
        send(
          new Request(`${origin}/v1/client-errors`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(report),
          }),
        ),
    });
  }
}
