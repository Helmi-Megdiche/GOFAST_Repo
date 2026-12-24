/** Safe localStorage: blocked or full storage fails quietly. Keys start with `fg.client.`. No token, phone or code is ever written. */
export function readItem(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeItem(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // The choice holds for this screen only.
  }
}
