/**
 * The dev-only way to mark this device as known (the real enrolment flow is not in the cahier: open question).
 * On in `vite dev` and in a build made with VITE_FG_DEV=1 (the Playwright build). Off in every other build.
 */
export function isDevEnabled(): boolean {
  return import.meta.env.DEV || import.meta.env.VITE_FG_DEV === "1";
}
