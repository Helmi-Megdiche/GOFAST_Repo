/** The visitor's own stop of the moving background (BG1, WCAG 2.2.2). It stays on this device; not personal data, never sent. */
const KEY = "fg.motion";

/** Runs before the first paint, like THEME_SCRIPT: a background that was stopped does not start again at the next page. */
export const MOTION_SCRIPT = `try{if(localStorage.getItem("${KEY}")==="off")document.documentElement.dataset.motion="off"}catch(e){}`;

const listeners = new Set<() => void>();

/** The choice made in this tab, for a browser that keeps nothing. Null: none yet. */
let chosen: boolean | null = null;

export const motionStopped = (): boolean => document.documentElement.dataset.motion === "off";

function show(stop: boolean): void {
  if (stop) document.documentElement.dataset.motion = "off";
  else delete document.documentElement.dataset.motion;
  listeners.forEach((listener) => listener());
}

function stored(): boolean {
  try {
    return window.localStorage.getItem(KEY) === "off";
  } catch {
    return false;
  }
}

/** Writes the choice on this `<html>`, and follows the one made in another tab. */
export function watchMotion(): () => void {
  show(chosen ?? stored());
  const follow = (event: StorageEvent) => {
    if (event.key !== KEY && event.key !== null) return;
    chosen = null;
    show(stored());
  };
  window.addEventListener("storage", follow);
  return () => window.removeEventListener("storage", follow);
}

export function stopMotion(stop: boolean): void {
  chosen = stop;
  try {
    if (stop) window.localStorage.setItem(KEY, "off");
    else window.localStorage.removeItem(KEY);
  } catch {
    // Storage blocked: the choice holds until the page closes.
  }
  show(stop);
}

export function subscribeMotion(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
