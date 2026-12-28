import { Capacitor } from "@capacitor/core";
import { createNativeFetch } from "@fastgo/native/native-fetch";
import { startErrorReports } from "@fastgo/ui/error-report";
import { buildApiOrigin } from "./data/api/origin";
import { isPublicRoute } from "./data/api/public-routes";

// #32: imported first by main.tsx, so the listener is there before the app's own modules run. Never with the session token. A mock
// build sends nothing.
const native = Capacitor.isNativePlatform();
const origin = native ? buildApiOrigin() : window.location.origin;

if (import.meta.env.VITE_FG_API_DOMAINS && origin) {
  const send = native
    ? createNativeFetch({ origin, token: () => null, isPublicRoute })
    : (request: Request) => fetch(request, { keepalive: true });
  startErrorReports({
    app: "driver",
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
