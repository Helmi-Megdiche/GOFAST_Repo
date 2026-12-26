import { Capacitor } from "@capacitor/core";

/**
 * True when the web app was opened from the home screen (ZC2): `navigator.standalone` on an iPhone, `display-mode: standalone`
 * elsewhere. The Android app is not one: it has its own storage and no service worker.
 */
export function isInstalledApp(): boolean {
  if (Capacitor.isNativePlatform()) return false;
  if ((navigator as Navigator & { standalone?: boolean }).standalone === true) return true;
  return window.matchMedia?.("(display-mode: standalone)").matches === true;
}
