import { useEffect, useReducer, useSyncExternalStore } from "react";
import { driverAuthPort } from "./data";

/**
 * Asking the server who is signed in (RV-19) takes up to 10 s on a bad network. The app renders at once and the guard shows a loading
 * state while this runs; AL01's retry runs it again (RV-31: only the server ends a session, so a lost answer is not "signed out").
 */
let restoring = false;
let inflight: Promise<void> | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((listener) => listener());

export function restoreSession(): Promise<void> {
  if (inflight !== null) return inflight;
  restoring = true;
  emit();
  inflight = driverAuthPort()
    .restore()
    .then(
      () => undefined,
      () => undefined,
    )
    .then(() => {
      restoring = false;
      inflight = null;
      emit();
    });
  return inflight;
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** True while a restore is running. */
export function useRestoring(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => restoring,
    () => false,
  );
}

/** Re-renders the component when the session changes (sign-in, sign-out, a 401, another tab: RV-33). */
export function useSessionChanges(): void {
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  useEffect(() => driverAuthPort().subscribe(refresh), []);
}
