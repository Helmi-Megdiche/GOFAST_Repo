/**
 * "Your unavailable days are saved", carried from `planning/indisponibilite` back to the planning (LIV-11). Memory only, and tied to the
 * driver: the screen goes back in the history, so no router state can carry it.
 */
let savedFor: string | null = null;
let sending: Promise<unknown> = Promise.resolve();

/** Keeps the save being sent, so that a planning opened meanwhile (the phone's own Back) reads after it. `save` never rejects. */
export function trackSave<T>(save: Promise<T>): Promise<T> {
  sending = save;
  return save;
}
export const saveSettled = (): Promise<unknown> => sending;

export function markSaved(driverId: string): void {
  savedFor = driverId;
}

export const wasSaved = (driverId: string): boolean => savedFor === driverId;

export function clearSaved(): void {
  savedFor = null;
}
