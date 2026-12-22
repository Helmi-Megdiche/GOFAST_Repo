import { useEffect, useState, useSyncExternalStore } from "react";
import { Capacitor } from "@capacitor/core";
import { useTranslations } from "use-intl";
import { Button, Icon } from "@fastgo/ui";
import { alertSound } from "@/lib/alert-sound";

/** Android app: how long the sound may take to start by itself before the button is offered. */
const NATIVE_WAIT_MS = 1000;

/**
 * The one-time "Activer le son" button of AL03 and AL04. A browser blocks audio until the user has tapped: this tap allows it for
 * the rest of the session. It is not shown once audio is allowed, or when the device cannot play sound at all. The Android app may
 * play with no tap, so it allows the sound by itself and offers the button only if that did not work.
 */
export function EnableSound() {
  const t = useTranslations("driverApp.sound");
  const sound = alertSound();
  const { status, unlocked } = useSyncExternalStore(sound.subscribe, sound.getSnapshot);
  const [waiting, setWaiting] = useState(() => Capacitor.isNativePlatform());

  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    void sound.unlock();
    const timer = setTimeout(() => setWaiting(false), NATIVE_WAIT_MS);
    return () => clearTimeout(timer);
  }, [sound]);

  if (unlocked || waiting || status === "unsupported") return null;
  return (
    <Button variant="ghost" fullWidth onClick={() => void sound.unlock()}>
      <Icon name="bell" size="sm" />
      {t("enable")}
    </Button>
  );
}
