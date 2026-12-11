/**
 * Safe access to localStorage. Storage can be missing, full or blocked (private mode): every read and write goes
 * through here and fails quietly, so a screen always works. Every key of the driver app starts with `fg.driver.`
 * (listed in apps/driver/CLAUDE.md). No PIN, code or password is ever written.
 */
export function readItem(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** True when the value was stored. */
export function writeItem(key: string, value: string): boolean {
  try {
    window.localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

export function removeItem(key: string): void {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Blocked storage: nothing to remove.
  }
}
