import { registerPlugin } from "@capacitor/core";

/** `AlertVibrationPlugin.java`, in the Android app only. */
type AlertVibration = {
  vibrate(options: { pattern: number[] }): Promise<void>;
  cancel(): Promise<void>;
};

/**
 * `navigator.vibrate` for the Android app (LIV-03, GH-449). The WebView refuses the web one until the driver has touched the app, and
 * Android drops it when touch feedback is off; an alert must vibrate anyway. Same argument as the web API: on, off, on... in ms, or
 * `0` to stop. A refusal is silent, never an error.
 */
export function createNativeVibrate(
  plugin: AlertVibration = registerPlugin<AlertVibration>("AlertVibration"),
) {
  return (pattern: number | number[]): boolean => {
    const done = pattern === 0 ? plugin.cancel() : plugin.vibrate({ pattern: [pattern].flat() });
    done.catch(() => undefined);
    return true;
  };
}
