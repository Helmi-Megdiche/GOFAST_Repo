import { App } from "@capacitor/app";
import { Capacitor } from "@capacitor/core";

export type BackActions = {
  /** A modal alert that must be answered is open: Back does nothing (like Escape). The driver app's AL05 offer. */
  alertOpen?(): boolean;
  /** There is a screen to go back to inside the app. */
  canGoBack(): boolean;
  goBack(): void;
};

/**
 * The Android Back button (the `backButton` event of `@capacitor/app`; without a listener the plugin does nothing and the OS closes
 * the app). An open alert: nothing. A previous screen: go back one screen. Otherwise minimize the app: in the driver app, leaving with
 * Back while on duty must not end the position (LIV-02). Only in the native app: the
 * browser and the iPhone PWA keep their own Back. Returns the function that removes the listener.
 */
export function installAndroidBack(actions: BackActions): () => void {
  if (!Capacitor.isNativePlatform()) return () => undefined;
  const handle = App.addListener("backButton", () => {
    if (actions.alertOpen?.()) return;
    if (actions.canGoBack()) actions.goBack();
    else void App.minimizeApp();
  });
  return () => void handle.then((h) => h.remove());
}
