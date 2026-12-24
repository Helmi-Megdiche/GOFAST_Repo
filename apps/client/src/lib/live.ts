import type { SessionToken } from "@fastgo/native/session-token";
import { LIVE_PROTOCOL, liveUrl } from "@fastgo/ui";
import type { ApiTransport } from "@/lib/api/client";

/** APP-05: the live channel on the API's origin, with the token of the moment. No origin: no channel. */
export function appLive(
  origin: string | null,
  tokens: Pick<SessionToken, "current">,
): ApiTransport["live"] {
  if (!origin) return undefined;
  return {
    url: liveUrl(new URL(origin)),
    protocols: () => {
      const token = tokens.current();
      return token === null ? null : [LIVE_PROTOCOL, `fastgo.bearer.${token}`];
    },
  };
}
