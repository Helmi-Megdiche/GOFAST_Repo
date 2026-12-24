import { connectLive, liveUrl, type LiveOptions } from "@fastgo/ui";
import { apiTransport } from "./client";

/**
 * The website's live channel: its own origin with the cookie. In the Android app, the API's origin with the token in the subprotocols
 * (packages/contract/live.md): no socket without one, and the channel ends for good once it is gone or has changed.
 */
export function connectAccountLive(
  handlers: Pick<LiveOptions, "onSync" | "onEvent" | "onSessionEnded" | "onConnectedChange">,
): { close(): void } {
  const live = apiTransport()?.live;
  if (!live) return connectLive({ url: liveUrl(), ...handlers });
  const first = live.protocols()?.join();
  if (first === undefined) return { close() {} };
  const channel: { close(): void } = connectLive({
    url: live.url,
    protocols: () => {
      const now = live.protocols();
      if (now?.join() === first) return now;
      // Asked at a retry, after `channel` is set: the first call gets the token read just above.
      channel.close();
      return null;
    },
    ...handlers,
  });
  return channel;
}
