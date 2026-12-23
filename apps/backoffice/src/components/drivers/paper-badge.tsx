import { useTranslations } from "next-intl";
import { Badge, type BadgeTone } from "@fastgo/ui";
import type { PaperKind, PaperStatus } from "@/lib/drivers";

// Green while valid, amber when it ends soon or has no date, red once ended. The words say it too, never the colour alone.
const TONE: Record<PaperStatus["kind"], BadgeTone> = {
  ok: "success",
  ends: "warning",
  expired: "danger",
  missing: "warning",
};

/** The badge of one paper (`paperStatus`). Each paper has its own words (their gender differs). */
export function PaperBadge({ paper, status }: { paper: PaperKind; status: PaperStatus }) {
  const t = useTranslations("backoffice.drivers.papers");
  return (
    <Badge tone={TONE[status.kind]}>
      {status.kind === "ends"
        ? t(`${paper}.ends`, { days: status.days })
        : t(`${paper}.${status.kind}`)}
    </Badge>
  );
}
