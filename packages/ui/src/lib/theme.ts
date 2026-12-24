import { PWA_THEME_COLOR, PWA_THEME_COLOR_DARK } from "../pwa-colors";

/**
 * Light and dark mode (ESP-07, T35). The page follows the device until the person chooses; the choice stays on this device.
 * `<html data-theme>` holds the mode in force and styles/tokens.css does the rest: no component asks which mode is on.
 */
export type ThemeChoice = "auto" | "light" | "dark";
export type ThemeMode = "light" | "dark";
export const THEME_CHOICES: readonly ThemeChoice[] = ["auto", "light", "dark"];

/** Holds "light" or "dark"; absent for "auto". Not personal data, never sent. */
export const THEME_STORAGE_KEY = "fg.theme";
const DARK_QUERY = "(prefers-color-scheme: dark)";

/**
 * Runs in the page before the first paint, so a dark page never flashes white. Same rule as `themeMode`. apps/driver/index.html and
 * apps/client/index.html each hold a copy (a test compares them); the Next.js apps write it from their root layout.
 */
export const THEME_SCRIPT = `(function(){var c=null;try{c=localStorage.getItem("${THEME_STORAGE_KEY}")}catch(e){}document.documentElement.dataset.theme=c==="dark"||(c!=="light"&&matchMedia("${DARK_QUERY}").matches)?"dark":"light"})()`;

/** What was chosen when the storage is blocked: it holds until the page closes. */
let unsaved: ThemeChoice | null = null;
const listeners = new Set<() => void>();

export function themeChoice(): ThemeChoice {
  if (unsaved !== null) return unsaved;
  try {
    const value = window.localStorage.getItem(THEME_STORAGE_KEY);
    return value === "light" || value === "dark" ? value : "auto";
  } catch {
    return "auto";
  }
}

export function deviceMode(): ThemeMode {
  return window.matchMedia(DARK_QUERY).matches ? "dark" : "light";
}

export function themeMode(): ThemeMode {
  const choice = themeChoice();
  return choice === "auto" ? deviceMode() : choice;
}

/** The browser bar of the installed app, where the page has that tag (FE-13). */
function colourBar(): void {
  const colour = themeMode() === "dark" ? PWA_THEME_COLOR_DARK : PWA_THEME_COLOR;
  const tag = document.querySelector('meta[name="theme-color"]');
  if (tag && tag.getAttribute("content") !== colour) tag.setAttribute("content", colour);
}

/** Writes the mode on the page, then tells the components that show it. */
function apply(): void {
  document.documentElement.dataset.theme = themeMode();
  colourBar();
  listeners.forEach((listener) => listener());
}

export function chooseTheme(choice: ThemeChoice): void {
  try {
    if (choice === "auto") window.localStorage.removeItem(THEME_STORAGE_KEY);
    else window.localStorage.setItem(THEME_STORAGE_KEY, choice);
    unsaved = null;
  } catch {
    unsaved = choice;
  }
  apply();
}

export function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Follows the device and the other tabs. Returns the way to stop. */
export function watchTheme(): () => void {
  const media = window.matchMedia(DARK_QUERY);
  const onStorage = (event: StorageEvent) => {
    // A null key: the whole storage was cleared.
    if (event.key === THEME_STORAGE_KEY || event.key === null) apply();
  };
  media.addEventListener("change", apply);
  window.addEventListener("storage", onStorage);
  // Next writes that tag again, in the light colour, at every page change.
  const head = new MutationObserver(colourBar);
  head.observe(document.head, {
    attributeFilter: ["content"],
    childList: true,
    subtree: true,
  });
  apply();
  return () => {
    media.removeEventListener("change", apply);
    window.removeEventListener("storage", onStorage);
    head.disconnect();
  };
}
