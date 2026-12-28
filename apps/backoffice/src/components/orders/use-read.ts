"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ApiClient } from "@/lib/api";
import { createDebounce } from "@/lib/debounce";
import { useLive, type LiveFilter } from "../live";
import { useSession } from "../session";

/** After a live event the read waits this long, so a burst of events asks the API once. */
export const LIVE_DEBOUNCE_MS = 300;
/** Provisional: while events keep coming less than 300 ms apart, the read still runs about every 2 s. */
export const LIVE_MAX_WAIT_MS = 2000;

// The screen is unmounted while the session reads again, so "already asked" lives here. A 401 while GET /v1/me still says signed in would
// otherwise loop: the session is asked once per read, then the screen shows the failure. A set: a screen can hold several reads.
const askedFor = new Set<string>();

/**
 * One read of the API for a screen: `null` while it runs. The read runs again when `key` changes or on `reload`. A 401 asks the session to
 * read GET /v1/me again, which sends the person to sign-in (the guard decides, not the screen).
 *
 * `live` names the events (LIVE2) that make the answer stale. One of them, a reconnect or a resync reads again quietly: after a short
 * debounce (with a maximum wait), and the answer on screen stays until the new one arrives (no loading flash). A quiet read that does not
 * end in `ok` keeps the good answer on screen instead of the error. `when` narrows the events by their data (this order, this driver).
 */
export function useRead<T extends { status: string }>(
  load: (client: ApiClient) => Promise<T>,
  key: string,
  live?: readonly string[],
  when?: LiveFilter,
): { answer: T | null; reload: () => void; refresh: () => Promise<T | null> } {
  const { client, reload: reloadSession } = useSession();
  const [done, setDone] = useState<{ key: string; answer: T } | null>(null);
  const [round, setRound] = useState(0);
  // A quiet read: `tick` re-runs the effect without changing what the answer is keyed on, so the previous answer stays shown.
  const [tick, setTick] = useState(0);
  const quiet = useRef(false);
  const debounce = useRef<ReturnType<typeof createDebounce> | null>(null);
  useEffect(() => {
    const d = createDebounce(
      () => {
        quiet.current = true;
        setTick((n) => n + 1);
      },
      LIVE_DEBOUNCE_MS,
      LIVE_MAX_WAIT_MS,
    );
    debounce.current = d;
    return () => {
      d.cancel();
      debounce.current = null;
    };
  }, []);
  useLive(
    live ?? [],
    () => {
      if (live?.length) debounce.current?.call();
    },
    when,
  );

  // What the answers belong to: a new object for each client, key and round, none once unmounted. A quiet read keeps it, so it does not
  // cancel the read in flight: with answers slower than the events the screen would never update.
  const scope = useRef<object | null>(null);
  useEffect(() => {
    scope.current = {};
    return () => {
      scope.current = null;
    };
  }, [client, key, round]);
  // The reads are numbered: an older answer never replaces a newer one.
  const asked = useRef(0);
  const applied = useRef<{ read: number; at: string; good: T | null }>({
    read: 0,
    at: "",
    good: null,
  });
  /** Who asked for the next quiet read. */
  const waiting = useRef<((good: T | null) => void)[]>([]);

  useEffect(() => {
    const mine = scope.current;
    const read = ++asked.current;
    const isQuiet = quiet.current;
    quiet.current = false;
    const askers = waiting.current;
    waiting.current = [];
    /** The good answer the screen now shows: this read, or a newer one. Null when there is none. */
    const show = (answer: T): T | null => {
      if (scope.current !== mine) return null;
      if (read < applied.current.read) return applied.current.good;
      let shown = answer;
      if (answer.status === "unauthorized") {
        if (!askedFor.has(key)) {
          askedFor.add(key);
          reloadSession();
          return null;
        }
        shown = { status: "unavailable" } as T;
      } else askedFor.delete(key);
      const at = `${key}#${round}`;
      const ok = shown.status === "ok";
      if (isQuiet && !ok && applied.current.at === at && applied.current.good) return null;
      applied.current = { read, at, good: ok ? shown : null };
      setDone({ key: at, answer: shown });
      return applied.current.good;
    };
    void load(client).then((answer) => {
      const good = show(answer);
      askers.forEach((tell) => tell(good));
    });
    // `load` is rebuilt by the caller on each render; `key` says when the read really changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, key, round, tick, reloadSession]);

  const reload = useCallback(() => setRound((n) => n + 1), []);
  // A quiet read asked by the screen itself (a timer): like a live event, but at once. Resolves with the good answer now on
  // screen, or null when it could not be read: the one on screen is then older.
  const refresh = useCallback(
    () =>
      new Promise<T | null>((resolve) => {
        waiting.current.push(resolve);
        quiet.current = true;
        setTick((n) => n + 1);
      }),
    [],
  );
  return {
    answer: done && done.key === `${key}#${round}` ? done.answer : null,
    reload,
    refresh,
  };
}
