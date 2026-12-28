import { Capacitor } from "@capacitor/core";
import { createNativeFetch } from "@fastgo/native/native-fetch";
import { nativeApiOrigin } from "@fastgo/native/origin";
import { createKeystoreVault, createSessionToken } from "@fastgo/native/session-token";
import { setApiTransport } from "@/lib/api/client";
import { sharedAuthPort } from "@/lib/data";
import { setTilesOrigin } from "@fastgo/ui/address";
import { createAppFetch, isPublicRoute } from "./app-fetch";
import { createDevTokenVault } from "./dev-token-vault";
import { clearingFiles, clearOpenedFiles, openFile } from "./file-viewer";
import { appLive } from "./live";
import { createMockSession } from "./mock-session";
import { endingPush } from "./push";
import { createClientSession, type ClientSession } from "./session";

function create(): ClientSession {
  if (__FG_MOCK__) return createMockSession();
  // A DEV build in a plain browser: same origin (the vite proxy), the token in sessionStorage.
  const browser = __FG_DEV__ && !Capacitor.isNativePlatform();
  // APP-04: the opened files and the notifications end with the session.
  const tokens = endingPush(
    clearingFiles(
      createSessionToken({
        vault: browser ? createDevTokenVault() : createKeystoreVault({ prefix: "gofast.client." }),
      }),
    ),
  );
  // APP-04: a file left open when the app was killed.
  void clearOpenedFiles();
  // Null: every call fails as "unavailable" and nothing is sent.
  const origin = browser
    ? window.location.origin
    : nativeApiOrigin(import.meta.env.VITE_FG_API_ORIGIN, __FG_DEV__);
  const send = browser
    ? (request: Request) => fetch(request)
    : createNativeFetch({
        origin,
        token: tokens.current,
        isPublicRoute,
        stagingPass: __FG_STAGING_PASS__,
      });
  // APP-03: the street map file comes from that server too.
  if (origin) setTilesOrigin(origin);
  // Before the first client of the website's data layer is made.
  setApiTransport({
    baseUrl: origin ?? "",
    fetch: createAppFetch({ tokens, send }),
    openFile,
    live: appLive(origin, tokens),
  });
  return createClientSession({ tokens, auth: sharedAuthPort() });
}

let shared: ClientSession | null = null;

/** The one session of the app. */
export const appSession = (): ClientSession => (shared ??= create());
