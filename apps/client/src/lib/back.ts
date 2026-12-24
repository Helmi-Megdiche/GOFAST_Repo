/** A screen with steps (the sign-in code) registers how to leave its current step; Back uses it before the history. */
let step: (() => void) | null = null;

export function setBackStep(leave: (() => void) | null): void {
  step = leave;
}

/** react-router keeps the position in the history in `history.state.idx`: above 0 there is a screen of the app to go back to. */
export const hasHistory = (): boolean =>
  ((window.history.state as { idx?: number } | null)?.idx ?? 0) > 0;

/** Home is the root of the app: Android Back leaves it, never into a sent order's steps. */
const atHome = (): boolean => /^\/[a-z]{2}\/?$/.test(window.location.pathname);

export const canGoBack = (): boolean => step !== null || (hasHistory() && !atHome());

/** True when a step was left. */
export function leaveStep(): boolean {
  if (step === null) return false;
  step();
  return true;
}

/** A screen opened directly has no screen before it: the arrow and Android Back go to `go` instead. */
export function backStepWhenDirect(go: () => void): () => void {
  if (hasHistory()) return () => {};
  setBackStep(go);
  return () => setBackStep(null);
}
