import { useTranslations } from "next-intl";
import { Badge, type BadgeTone } from "@fastgo/ui";
import type { PaperState } from "@/lib/drivers";

// `ok` is green; `expired` and `missing` both block assignment (R302), so both are alarming, `missing` a notch lower.
const TONE: Record<PaperState, BadgeTone> = {
  ok: "success",
  expired: "danger",
  missing: "warning",
};

/** The state of one paper as the API gives it (no date is compared in the browser). */
export function PaperBadge({ state }: { state: PaperState }) {
  const t = useTranslations("backoffice.drivers.papers");
  return <Badge tone={TONE[state]}>{t(state)}</Badge>;
}
