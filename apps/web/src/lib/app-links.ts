/** The Android app has not every screen of the website: it says which paths it has. The website says nothing. */
let known: ((path: string) => boolean) | null = null;

export function setKnownPaths(next: ((path: string) => boolean) | null): void {
  known = next;
}

export const canLink = (path: string): boolean => known?.(path) ?? true;
