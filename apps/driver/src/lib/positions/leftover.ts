import { Capacitor } from "@capacitor/core";
import { DutyPosition, type DutyPositionPlugin } from "../native-plugins";

/** A reloaded page must not leave the service of the page before running: it starts again when the duty is read (LIV-02). */
export function stopLeftoverDutyService(plugin: Pick<DutyPositionPlugin, "stop"> = DutyPosition) {
  if (Capacitor.getPlatform() !== "android") return;
  void plugin.stop().catch(() => undefined);
}
