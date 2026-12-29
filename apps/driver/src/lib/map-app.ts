import { useSyncExternalStore } from "react";
import { readItem, writeItem } from "@/lib/storage";

/** DR3 (LIV-04): the map app the driver chose, kept on the phone. One tap on "Naviguer" then opens it. Not personal data, never sent. */
export const MAP_APPS = ["google", "waze"] as const;
export type MapApp = (typeof MAP_APPS)[number];

export const MAP_APP_KEY = "fg.driver.mapApp";

/** The choice while the storage is blocked or full: it holds until the app closes, before an older one that was stored. */
let unsaved: MapApp | null = null;
const listeners = new Set<() => void>();

export function readMapApp(): MapApp | null {
  if (unsaved !== null) return unsaved;
  const value = readItem(MAP_APP_KEY);
  return value === "google" || value === "waze" ? value : null;
}

export function chooseMapApp(app: MapApp): void {
  unsaved = writeItem(MAP_APP_KEY, app) ? null : app;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Null until the driver has chosen one. */
export const useMapApp = (): MapApp | null => useSyncExternalStore(subscribe, readMapApp);
