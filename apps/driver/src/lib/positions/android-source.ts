import { DutyPosition, PhonePermissions } from "../native-plugins";
import type { DutyPositionPlugin, PhonePermissionsPlugin } from "../native-plugins";
import { ANDROID_INTERVAL_MS } from "./constants";
import type { PositionSample, PositionSource } from "./source";

export type AndroidPlugins = {
  duty: DutyPositionPlugin;
  permissions: Pick<PhonePermissionsPlugin, "check" | "request">;
};

/**
 * The Android app: a foreground service reads the position, so it goes on with the screen locked (LIV-02). The notification text is
 * the app's language. A start that did not work (no permission, app not on the screen) is tried again when the app shows again.
 */
export function createAndroidPositionSource(
  notification: { title: string; body: string },
  plugins: AndroidPlugins = { duty: DutyPosition, permissions: PhonePermissions },
): PositionSource {
  return {
    start(onSample, onError) {
      let stopped = false;
      let running = false;
      let beginning = false;
      let asked = false;
      const handles = [
        plugins.duty.addListener("position", (data) => {
          if (stopped) return;
          running = true;
          onSample(data as PositionSample);
        }),
        plugins.duty.addListener("unavailable", () => {
          if (stopped) return;
          running = false;
          onError("unavailable");
        }),
      ];

      // Every await is followed by the stopped check: an old run must never start, stop or feed a newer one.
      async function begin() {
        if (stopped || running || beginning) return;
        beginning = true;
        try {
          let { location } = await plugins.permissions.check();
          if (stopped) return;
          if (location === "ask" && !asked) {
            asked = true;
            ({ location } = await plugins.permissions.request({ name: "location" }));
            if (stopped) return;
          }
          if (location !== "granted" && location !== "approximate") return onError("denied");
          // Set before the call: an "unavailable" event may arrive before the answer and must win.
          running = true;
          await plugins.duty.start({ ...notification, intervalMs: ANDROID_INTERVAL_MS });
        } catch (error) {
          running = false;
          if (stopped) return;
          onError((error as { code?: string }).code === "DENIED" ? "denied" : "unavailable");
        } finally {
          beginning = false;
        }
      }

      const onVisibility = () => {
        if (document.visibilityState === "visible") void begin();
      };
      document.addEventListener("visibilitychange", onVisibility);
      void begin();

      return () => {
        stopped = true;
        document.removeEventListener("visibilitychange", onVisibility);
        for (const handle of handles) void handle.then((h) => h.remove()).catch(() => undefined);
        void plugins.duty.stop().catch(() => undefined);
      };
    },
  };
}
