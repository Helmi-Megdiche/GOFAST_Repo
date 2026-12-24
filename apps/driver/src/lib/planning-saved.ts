/**
 * "Your unavailable days are saved", carried from `planning/indisponibilite` back to the planning (LIV-11). Memory only, and tied to the
 * driver: the screen goes back in the history, so no router state can carry it.
 */
let savedFor: string | null = null;

export function markSaved(driverId: string): void {
  savedFor = driverId;
}

export const wasSaved = (driverId: string): boolean => savedFor === driverId;

export function clearSaved(): void {
  savedFor = null;
}
