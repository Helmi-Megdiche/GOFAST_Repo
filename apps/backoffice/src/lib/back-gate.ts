/**
 * `popstate` tells the router that Back moved the browser. The browser calls the listeners of `window` in the order they were added, so a
 * page can only keep the event from the router with a listener older than the router's: `src/instrumentation-client.ts` adds this one before
 * React starts. It does nothing until `useLeaveGuard` closes the gate.
 */
let gate: ((event: PopStateEvent) => void) | null = null;

export function installBackGate(): void {
  window.addEventListener("popstate", (event) => gate?.(event));
}

/** Returns what opens the gate again. */
export function closeBackGate(onBack: (event: PopStateEvent) => void): () => void {
  gate = onBack;
  return () => {
    if (gate === onBack) gate = null;
  };
}
