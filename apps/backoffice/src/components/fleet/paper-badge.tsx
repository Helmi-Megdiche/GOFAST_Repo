import { useLocale, useTranslations } from "next-intl";
import { formatDate, type Locale } from "@fastgo/i18n";
import { Badge, type BadgeTone } from "@fastgo/ui";
import { dateOnlyToInstant } from "@/lib/dates";
import type { PaperLevel, VehiclePaper } from "@/lib/vehicles";

const TONE: Record<PaperLevel["kind"], BadgeTone> = {
  valid: "success",
  soon: "warning",
  urgent: "danger",
  expired: "danger",
  missing: "danger",
};

/** The badge of one paper of a vehicle (A27): while far from its end, the month it ends. The words say the state, never the colour alone. */
export function VehiclePaperBadge({ paper, level }: { paper: VehiclePaper; level: PaperLevel }) {
  const t = useTranslations("backoffice.fleet.paper");
  const locale = useLocale() as Locale;
  return (
    <Badge tone={TONE[level.kind]}>
      {level.kind === "valid" ? (
        <span className="inline-block first-letter:uppercase">
          {formatDate(dateOnlyToInstant(level.until), locale, "mediumMonth")}
        </span>
      ) : level.kind === "soon" || level.kind === "urgent" ? (
        t(`${paper}.ends`, { days: level.days })
      ) : (
        t(`${paper}.${level.kind}`)
      )}
    </Badge>
  );
}
