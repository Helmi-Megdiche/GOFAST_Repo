"use client";

import { useCallback, useEffect, useState } from "react";
import type { ApiClient } from "@/lib/api";
import { useSession } from "../session";

// The screen is unmounted while the session reads again, so "already asked" lives here. A 401 while GET /v1/me still says signed in would
// otherwise loop: the session is asked once per read, then the screen shows the failure.
let askedFor: string | null = null;

/**
 * One read of the API for a screen: `null` while it runs. The read runs again when `key` changes or on `reload`. A 401 asks the session to
 * read GET /v1/me again, which sends the person to sign-in (the guard decides, not the screen).
 */
export function useRead<T extends { status: string }>(
  load: (client: ApiClient) => Promise<T>,
  key: string,
): { answer: T | null; reload: () => void } {
  const { client, reload: reloadSession } = useSession();
  const [done, setDone] = useState<{ key: string; answer: T } | null>(null);
  const [round, setRound] = useState(0);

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
  }, [client, key, round, reloadSession]);

  const reload = useCallback(() => setRound((n) => n + 1), []);
  return { answer: done && done.key === `${key}#${round}` ? done.answer : null, reload };
}
