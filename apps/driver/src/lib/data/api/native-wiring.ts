import type { CapacitorHttp } from "@capacitor/core";
import { createNativeFetch } from "@fastgo/native/native-fetch";
import type { SessionToken } from "@fastgo/native/session-token";
import { LIVE_PROTOCOL, liveUrl } from "../../live";
import type { NativePositionsOptions } from "./native-positions";
import { isPublicRoute } from "./public-routes";

/** What every API adapter of the native app shares: the API origin, the bearer token and the native HTTP. */
export function createNativeWiring(options: {
  origin: string | null;
  tokens: Pick<SessionToken, "current"> | null;
  http?: Pick<typeof CapacitorHttp, "request">;
}) {
  const { origin, tokens, http } = options;
  const token = () => tokens?.current() ?? null;
  return {
    client: {
      baseUrl: origin ?? "",
      fetch: createNativeFetch({ origin, token, http, isPublicRoute }),
    },
    positions: {
      http,
      baseUrl: origin,
      disableRedirects: true,
      headers: (): Record<string, string> => {
        const bearer = token();
        return bearer === null ? {} : { Authorization: `Bearer ${bearer}` };
      },
    } satisfies NativePositionsOptions,
    live: {
      url: () => (origin === null ? "" : liveUrl(new URL(origin))),
      /** Null: no socket. Never in the URL (live.md, Handshake). */
      protocols: (): string[] | null => {
        const bearer = token();
        return origin === null || bearer === null
          ? null
          : [LIVE_PROTOCOL, `fastgo.bearer.${bearer}`];
      },
    },
  };
}
