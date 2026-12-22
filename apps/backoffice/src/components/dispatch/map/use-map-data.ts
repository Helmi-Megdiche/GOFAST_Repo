"use client";

import { useEffect, useRef, useState } from "react";
import { fetchMap, fetchZones } from "@/lib/dispatch-map";
import { useRead } from "../../orders/use-read";

/** Provisional: a quiet read of the map even with no event (a missed frame, a socket that is down). */
const REREAD_MS = 60_000;
/** Ages and "position lost" move on by themselves. */
const TICK_MS = 15_000;

/**
 * BOR1: the map (read again on `driver.position` and `mission.status`, never with a loading flash) and the outlines (read once).
 * `round` changes when the screen itself wants a new read (Refresh, an assignment).
 */
export function useMapData(round: number) {
  const map = useRead(
    async (client) => ({ ...(await fetchMap(client)), receivedAt: Date.now() }),
    "dispatch-map",
    ["driver.position", "mission.status"],
  );
  const zones = useRead(fetchZones, "dispatch-zones");
  const [tick, setTick] = useState(0);
  const { refresh } = map;

  useEffect(() => {
    const reread = setInterval(refresh, REREAD_MS);
    const age = setInterval(() => setTick(Date.now()), TICK_MS);
    return () => {
      clearInterval(reread);
      clearInterval(age);
    };
  }, [refresh]);

  const seen = useRef(round);
  useEffect(() => {
    if (seen.current === round) return;
    seen.current = round;
    refresh();
  }, [round, refresh]);

  const read = map.answer;
  return {
    /** The map with the time it arrived, or null while loading or after a failure. */
    data: read?.status === "ok" ? { map: read.map, receivedAt: read.receivedAt } : null,
    failed: read !== null && read.status !== "ok",
    retry: map.reload,
    zones: zones.answer?.status === "ok" ? zones.answer.zones : null,
    zonesFailed: zones.answer !== null && zones.answer.status !== "ok",
    retryZones: zones.reload,
    /** The time the ages are counted to. */
    now: Math.max(tick, read?.receivedAt ?? 0),
  };
}

export type MapData = ReturnType<typeof useMapData>;
