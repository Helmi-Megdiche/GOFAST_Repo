"use client";

import { useLayoutEffect, useSyncExternalStore } from "react";
import { useTranslations } from "next-intl";
import { motionStopped, stopMotion, subscribeMotion, watchMotion } from "@/lib/motion";

/** Once, inside `<html>`, like ThemeSync: a change of language makes a new `<html>`, which drops what the first script wrote. */
export function MotionSync(): null {
  useLayoutEffect(() => watchMotion(), []);
  return null;
}

/** Stops the moving background, or starts it again (WCAG 2.2.2). Not shown to a visitor whose device asks for less motion. */
export function MotionToggle() {
  const t = useTranslations("footer");
  const stopped = useSyncExternalStore(subscribeMotion, motionStopped, () => false);
  return (
    <label className="inline-flex min-h-6 cursor-pointer items-center gap-2 motion-reduce:hidden noscript:hidden">
      <input
        type="checkbox"
        checked={stopped}
        onChange={(event) => stopMotion(event.target.checked)}
        className="size-4 accent-orange"
      />
      {t("stopMotion")}
    </label>
  );
}
