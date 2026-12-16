import { useTranslations } from "next-intl";
import { Badge, type BadgeTone } from "@fastgo/ui";
import { ceilingMark, type CashSession, type CashStatus } from "@/lib/cash";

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

/** The ceiling mark of an open session in the list (R701): near the ceiling or at it; nothing otherwise. */
export function CeilingMark({ session }: { session: Pick<CashSession, "ceilings"> }) {
  const t = useTranslations("backoffice.cash.panel");
  const mark = ceilingMark(session);
  if (!mark) return null;
  return (
    <Badge tone={mark === "reached" ? "danger" : "warning"} icon="warn">
      <span data-ceiling={mark}>{mark === "reached" ? t("stateReached") : t("stateWarn")}</span>
    </Badge>
  );
}
