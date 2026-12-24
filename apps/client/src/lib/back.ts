/** A screen with steps (the sign-in code) registers how to leave its current step; Back uses it before the history. */
let step: (() => void) | null = null;

export function setBackStep(leave: (() => void) | null): void {
  step = leave;
}

/** react-router keeps the position in the history in `history.state.idx`: above 0 there is a screen of the app to go back to. */
export const hasHistory = (): boolean =>
  ((window.history.state as { idx?: number } | null)?.idx ?? 0) > 0;

export const canGoBack = (): boolean => step !== null || hasHistory();

/** True when a step was left. */
export function leaveStep(): boolean {
  if (step === null) return false;
  step();
  return true;
}
