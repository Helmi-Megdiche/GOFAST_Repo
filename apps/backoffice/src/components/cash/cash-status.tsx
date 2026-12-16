import { useTranslations } from "next-intl";
import { Badge, type BadgeTone } from "@fastgo/ui";
import type { CashSession, CashStatus } from "@/lib/cash";

const TONE: Record<CashStatus, BadgeTone> = {
  open: "neutral",
  declared: "warning",
  counted: "info",
  gapPending: "danger",
  escalated: "danger",
  closed: "success",
};

/**
 * The state of a session (R701 to R705). A late session (`late` from the API: `open` or `declared` past its handover time, R304)
 * says so, and that the COD is blocked, in place of its state; the API never marks any other state late.
 */
export function CashStatusBadge({ session }: { session: Pick<CashSession, "status" | "late"> }) {
  const t = useTranslations("backoffice.cash.status");
  if (session.late)
    return (
      <Badge tone="danger" icon="warn">
        {t("late")}
      </Badge>
    );
  return (
    <Badge
      tone={TONE[session.status]}
      icon={
        session.status === "closed" ? "check" : session.status === "gapPending" ? "warn" : undefined
      }
    >
      {t(session.status)}
    </Badge>
  );
}
