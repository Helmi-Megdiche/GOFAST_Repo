/** The parts of `window` that tell whether the page runs as an installed app. */
export type InstallEnv = {
  matchMedia?: (query: string) => { matches: boolean };
  navigator: { standalone?: boolean };
};

export const STANDALONE_QUERY = "(display-mode: standalone)";

/**
 * True when the page was opened from the home screen icon (FE-13): `display-mode: standalone` on
 * Android and desktop, `navigator.standalone` on iPhone (Safari has no display-mode there).
 */
export function isInstalledApp(env: InstallEnv): boolean {
  return env.matchMedia?.(STANDALONE_QUERY).matches === true || env.navigator.standalone === true;
}

/**
 * The install environment of a window. `matchMedia` is optional (some WebViews lack it) and is only
 * wrapped when present; `navigator.standalone` is Safari's, missing from the DOM typings.
 */
export function installEnv(win: {
  matchMedia?: (query: string) => { matches: boolean };
  navigator: object;
}): InstallEnv {
  return {
    matchMedia: win.matchMedia ? (query) => win.matchMedia!(query) : undefined,
    navigator: win.navigator as InstallEnv["navigator"],
  };
}
