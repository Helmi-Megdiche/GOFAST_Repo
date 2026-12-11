import { useSyncExternalStore } from "react";
import { useTranslations } from "use-intl";
import { Button, Icon } from "@fastgo/ui";
import { alertSound } from "@/lib/alert-sound";

/**
 * The one-time "Activer le son" button of AL03 and AL04. A browser blocks audio until the user has tapped: this tap allows it for
 * the rest of the session. It is not shown once audio is allowed, or when the device cannot play sound at all.
 */
export function EnableSound() {
  const t = useTranslations("driverApp.sound");
  const sound = alertSound();
  const { status, unlocked } = useSyncExternalStore(sound.subscribe, sound.getSnapshot);
  if (unlocked || status === "unsupported") return null;
  return (
    <Button variant="ghost" fullWidth onClick={() => void sound.unlock()}>
      <Icon name="bell" size="sm" />
      {t("enable")}
    </Button>
  );
}
