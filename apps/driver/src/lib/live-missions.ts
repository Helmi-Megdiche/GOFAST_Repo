import { useEffect, useRef, useState } from "react";
import { connectLive, liveUrl, type LiveOptions } from "./live";

/** LIVE3: the event of packages/contract/schemas/live.yaml about one of the driver's own missions. */
export const DRIVER_MISSION_EVENT = "driver.mission";

/** What the channel tells the other readers (XC4: the chat): `ready` or `resync`, or an event that is not about a mission. */
export type LiveSignal =
  { type: "sync" } | { type: "event"; name: string; data: Record<string, unknown> };

/**
 * Opens the live channel while `enabled` (the missions are on the API; the mock has no server to listen to) and calls `refresh` after
 * `ready`, after `resync` and on each `driver.mission` event. `ready`, `resync` and the other events also go to `onSignal`. Returns true while the channel is up. `connect` is for tests.
 */
export function useLiveMissions(options: {
  enabled: boolean;
  refresh: () => Promise<void> | void;
  onSessionEnded: () => void;
  onSignal?: (signal: LiveSignal) => void;
  connect?: (options: LiveOptions) => { close(): void };
  url?: () => string;
  protocols?: () => string[] | null;
}): boolean {
  const { enabled } = options;
  const [up, setUp] = useState(false);
  // The latest callbacks, so a new `refresh` does not reopen the socket.
  const latest = useRef(options);
  useEffect(() => {
    latest.current = options;
  });
  useEffect(() => {
    if (!enabled) return;
    const { connect = connectLive, url = liveUrl, protocols } = latest.current;
    const channel = connect({
      url: url(),
      ...(protocols ? { protocols } : {}),
      onSync: () => {
        void latest.current.refresh();
        latest.current.onSignal?.({ type: "sync" });
      },
      onEvent: (name, data) => {
        if (name === DRIVER_MISSION_EVENT) void latest.current.refresh();
        else latest.current.onSignal?.({ type: "event", name, data });
      },
      onSessionEnded: () => latest.current.onSessionEnded(),
      onConnectedChange: setUp,
    });
    return () => {
      channel.close();
      setUp(false);
    };
  }, [enabled]);
  return up;
}
