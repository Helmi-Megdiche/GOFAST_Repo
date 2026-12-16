import { Capacitor } from "@capacitor/core";

/** R305: an iPhone (or iPad) driver, in Safari or the installed PWA: the position stops when the app leaves the screen. */
export function isIphoneApp(): boolean {
  if (Capacitor.isNativePlatform()) return false;
  if (typeof navigator === "undefined") return false;
  const standalone = (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return /iPhone|iPad|iPod/.test(navigator.userAgent) || standalone;
}
