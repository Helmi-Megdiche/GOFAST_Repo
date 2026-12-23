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
export function CashStatusBadge({
  session,
  unanswered = false,
}: {
  session: Pick<CashSession, "status" | "late">;
  /** A `counted` gap the driver left without an answer past the delay (`answerOverdue`). */
  unanswered?: boolean;
}) {
  const t = useTranslations("backoffice.cash.status");
  if (session.late)
    return (
      <Badge tone="danger" icon="warn">
        {t("late")}
      </Badge>
    );
  if (unanswered)
    return (
      <Badge tone="warning" icon="warn">
        {t("unanswered")}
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

/** A gap decided because the driver had not answered in time (GH-466): shown with the decision, also after a late answer. */
export function WithoutDriverMark() {
  const t = useTranslations("backoffice.cash.panel");
  return (
    <Badge tone="warning" icon="warn" className="rounded-lg! whitespace-normal! [&>svg]:shrink-0">
      {t("settledWithoutDriver")}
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
