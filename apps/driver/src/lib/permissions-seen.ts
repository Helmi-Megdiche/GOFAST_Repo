import { Capacitor } from "@capacitor/core";
import { isIphoneApp } from "./positions/platform";
import { readItem, writeItem } from "./storage";

export const PERMISSIONS_SEEN_KEY = "fg.driver.permissionsSeen";

// Also in memory: with storage blocked the home screen must not send the driver back for ever.
let seen = false;

export function permissionsSeen(): boolean {
  return seen || readItem(PERMISSIONS_SEEN_KEY) === "1";
}

export function markPermissionsSeen(): void {
  seen = true;
  writeItem(PERMISSIONS_SEEN_KEY, "1");
}

/** AL02 and IP03 are shown once on the Android app and on an iPhone; other browsers are never sent there. */
export function needsPermissionsScreen(): boolean {
  return (Capacitor.getPlatform() === "android" || isIphoneApp()) && !permissionsSeen();
}
