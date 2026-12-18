"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ApiClient } from "@/lib/api";
import { useLive } from "../live";
import { useSession } from "../session";

/** After a live event the read waits this long, so a burst of events asks the API once. */
export const LIVE_DEBOUNCE_MS = 300;

// The screen is unmounted while the session reads again, so "already asked" lives here. A 401 while GET /v1/me still says signed in would
// otherwise loop: the session is asked once per read, then the screen shows the failure.
let askedFor: string | null = null;

/**
 * One read of the API for a screen: `null` while it runs. The read runs again when `key` changes or on `reload`. A 401 asks the session to
 * read GET /v1/me again, which sends the person to sign-in (the guard decides, not the screen).
 *
 * `live` names the events (LIVE2) that make the answer stale. One of them, a reconnect or a resync reads again quietly: after a short
 * debounce, and the answer on screen stays until the new one arrives (no loading flash).
 */
export function useRead<T extends { status: string }>(
  load: (client: ApiClient) => Promise<T>,
  key: string,
  live?: readonly string[],
): { answer: T | null; reload: () => void } {
  const { client, reload: reloadSession } = useSession();
  const [done, setDone] = useState<{ key: string; answer: T } | null>(null);
  const [round, setRound] = useState(0);
  // A quiet read: `tick` re-runs the effect without changing what the answer is keyed on, so the previous answer stays shown.
  const [tick, setTick] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useLive(live ?? [], () => {
    if (!live?.length) return;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setTick((n) => n + 1), LIVE_DEBOUNCE_MS);
  });
  useEffect(() => () => clearTimeout(timer.current), []);

  useEffect(() => {
    let live = true;
    void load(client).then((answer) => {
      if (!live) return;
      let shown = answer;
      if (answer.status === "unauthorized") {
        if (askedFor !== key) {
          askedFor = key;
          reloadSession();
          return;
        }
        shown = { status: "unavailable" } as T;
      } else askedFor = null;
      setDone({ key: `${key}#${round}`, answer: shown });
    });
    return () => {
      live = false;
    };
    // `load` is rebuilt by the caller on each render; `key` says when the read really changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, key, round, tick, reloadSession]);

  const reload = useCallback(() => setRound((n) => n + 1), []);
  return { answer: done && done.key === `${key}#${round}` ? done.answer : null, reload };
}
