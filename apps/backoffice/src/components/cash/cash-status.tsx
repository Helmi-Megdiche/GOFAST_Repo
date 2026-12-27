import { useTranslations } from "next-intl";
import { Badge, type BadgeTone } from "@fastgo/ui";
import {
  ceilingMark,
  isUnconfirmed,
  type CashSession,
  type CashStatusKey,
  type Unanswered,
} from "@/lib/cash";

const TONE: Record<CashStatusKey, BadgeTone> = {
  open: "neutral",
  declared: "warning",
  counted: "info",
  gapPending: "danger",
  escalated: "danger",
  closed: "success",
  late: "danger",
  unanswered: "warning",
};

/**
 * The state of a session (R701 to R705), from `cashStatusKey`. A late session (`late` from the API: `open` or `declared` past its handover
 * time, R304) says so, and that the COD is blocked, in place of its state; the API never marks any other state late.
 */
export function CashStatusBadge({ status }: { status: CashStatusKey }) {
  const t = useTranslations("backoffice.cash.status");
  return (
    <Badge
      tone={TONE[status]}
      icon={
        status === "closed"
          ? "check"
          : status === "late" || status === "unanswered" || status === "gapPending"
            ? "warn"
            : undefined
      }
    >
      {t(status)}
    </Badge>
  );
}

/**
 * A gap decided because the driver had not answered in time (GH-466): shown with the decision, also after a late answer. WA8: a count with no
 * gap the server closed for the same cause has nothing decided: it is only not confirmed.
 */
export function WithoutDriverMark({ session }: { session: Unanswered }) {
  const t = useTranslations("backoffice.cash.panel");
  return (
    <Badge tone="warning" icon="warn" className="rounded-lg! whitespace-normal! [&>svg]:shrink-0">
      {t(isUnconfirmed(session) ? "unconfirmed" : "settledWithoutDriver")}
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
