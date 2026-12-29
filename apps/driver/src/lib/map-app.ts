import { useSyncExternalStore } from "react";
import { readItem, writeItem } from "@/lib/storage";

/** DR3 (LIV-04): the map app the driver chose, kept on the phone. One tap on "Naviguer" then opens it. Not personal data, never sent. */
export const MAP_APPS = ["google", "waze"] as const;
export type MapApp = (typeof MAP_APPS)[number];

export const MAP_APP_KEY = "fg.driver.mapApp";

/** The choice while the storage is blocked: it holds until the app closes. */
let unsaved: MapApp | null = null;
const listeners = new Set<() => void>();

function mapApp(): MapApp | null {
  const value = readItem(MAP_APP_KEY);
  return value === "google" || value === "waze" ? value : unsaved;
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
export const useMapApp = (): MapApp | null => useSyncExternalStore(subscribe, mapApp);
