"use client";

import { useTranslations } from "next-intl";
import { Ltr } from "@fastgo/ui";
import type { RoundRefusal } from "@/lib/rounds";

/** A refusal that names one stop: its place, its tracking number and why. */
export function useStopRefusal() {
  const t = useTranslations("backoffice.rounds");
  return (tracking: string, position: number, refusal: RoundRefusal) =>
    t.rich("stopRefusal", {
      position,
      code: () => <Ltr mono>{tracking}</Ltr>,
      reason: () => t(`refusals.${refusal}`),
    });
}
