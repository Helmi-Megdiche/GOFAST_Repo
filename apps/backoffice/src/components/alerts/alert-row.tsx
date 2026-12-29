"use client";

import { useLocale, useTranslations } from "next-intl";
import { formatDate, type Locale } from "@fastgo/i18n";
import type { BackofficeRole } from "@fastgo/domain";
import { Alert, Button, Icon, Ltr, type IconName } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { alertFamily, type AlertFamily, type AlertRefusal, type StaffAlert } from "@/lib/alerts";
import { todayTunis } from "@/lib/dates";
import { alertNames, alertNumber, alertTarget } from "@/lib/live";
import { OPEN_ALERT } from "../alert-tray";
import { DateTime, Name } from "../format";
import { useAlertSentence } from "./alert-sentence";

export const FAMILY: Record<AlertFamily, { icon: IconName; tint: string }> = {
  delivery: { icon: "truck", tint: "bg-warning-light text-alert-warning" },
  cash: { icon: "cash", tint: "bg-success-light text-alert-success" },
  invoice: { icon: "rcpt", tint: "bg-info-light text-info-dark" },
  order: { icon: "box", tint: "bg-orange-light text-orange-dark" },
  claim: { icon: "msg", tint: "bg-warning-light text-alert-warning" },
  vehicle: { icon: "shield", tint: "bg-warning-light text-alert-warning" },
  system: { icon: "msg", tint: "bg-warning-light text-alert-warning" },
};

/** The name of each alert for its link and button: its sentence and time, ranked where two read alike (#342). */
export function useAlertNames(items: readonly StaffAlert[]): Map<string, string> {
  const t = useTranslations("backoffice.shell.alerts");
  const locale = useLocale() as Locale;
  const sentenceOf = useAlertSentence();
  return alertNames(
    items.map((a) => ({ alert_id: a.id, created_at: a.created_at, alert: a })),
    ({ alert }) => {
      const sentence = sentenceOf.text(alert);
      return t("named", { text: sentence, time: formatDate(alert.created_at, locale, "time") });
    },
    (text, rank) => t("ranked", { text, rank }),
  );
}

export function AlertRow({
  alert,
  name,
  role,
  busy,
  problem,
  onStep,
}: {
  alert: StaffAlert;
  name: string;
  role: BackofficeRole | null;
  busy: boolean;
  problem: AlertRefusal | "unavailable" | undefined;
  onStep: () => void;
}) {
  const t = useTranslations("backoffice.alerts");
  const tray = useTranslations("backoffice.shell.alerts");
  const sentenceOf = useAlertSentence();
  const open = alert.state === "open";
  const family = FAMILY[alertFamily(alert.kind)];
  const target = role ? alertTarget({ ...alert, driver_id: alert.driver?.id ?? null }, role) : null;
  const time = () => <DateTime value={alert.created_at} style="time" />;
  const rule = () => <Ltr mono>{alert.rule}</Ltr>;
  // The day is the group's; the time of the handling alone would mislead on another day.
  const handledTime = () => (
    <DateTime
      value={alert.handled_at!}
      style={
        todayTunis(new Date(alert.handled_at!)) === todayTunis(new Date(alert.created_at))
          ? "time"
          : "dateTime"
      }
    />
  );
  // Only what a person handled can be opened again: what the server closed is over.
  const step = open || alert.handled_by !== null;
  return (
    <li
      data-alert={alert.id}
      className="flex flex-col gap-3 px-4 py-4 lg:flex-row lg:items-center lg:gap-6 lg:px-5"
    >
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <span
          aria-hidden="true"
          className={`flex size-10 shrink-0 items-center justify-center rounded-full ${
            open ? family.tint : "bg-fill text-muted"
          }`}
        >
          <Icon name={family.icon} />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <p className={open ? "text-sm font-semibold" : "text-sm text-muted"}>
            {sentenceOf.rich(alert, <Ltr mono>{alertNumber(alert)}</Ltr>)}
          </p>
          <p className="text-xs text-muted">
            {alert.driver
              ? t.rich("metaDriver", {
                  time,
                  rule,
                  driver: () => <Name>{alert.driver!.name}</Name>,
                })
              : t.rich("meta", { time, rule })}
          </p>
          {!open && alert.handled_at ? (
            <p className="text-xs text-muted">
              {alert.handled_by
                ? t.rich("handledBy", {
                    name: () => <Name>{alert.handled_by!.name}</Name>,
                    time: handledTime,
                  })
                : t.rich("settledItself", { time: handledTime })}
            </p>
          ) : null}
          {problem ? <Alert tone="error">{t(`problem.${problem}`)}</Alert> : null}
        </div>
      </div>
      {/* Two columns at 1440, so the links and the buttons line up from row to row. */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 ps-[52px] lg:grid lg:grid-cols-[13rem_13rem] lg:ps-0">
        {target ? (
          <Link
            href={target.path as never}
            aria-label={tray(`${OPEN_ALERT[target.kind]}For`, { text: name })}
            className="inline-flex min-h-11 items-center rounded-sm text-sm font-semibold text-orange-dark underline focus-visible:outline-2 focus-visible:outline-offset-2 lg:justify-self-end"
          >
            {tray(OPEN_ALERT[target.kind])}
          </Link>
        ) : (
          <span className="hidden lg:block" />
        )}
        {step ? (
          <Button
            size="sm"
            variant={open ? "secondary" : "ghost"}
            aria-label={t(open ? "handleFor" : "reopenFor", { text: name })}
            aria-disabled={busy || undefined}
            aria-busy={busy || undefined}
            onClick={() => {
              if (!busy) onStep();
            }}
            className="h-11 lg:justify-self-end"
          >
            {t(open ? "handle" : "reopen")}
          </Button>
        ) : null}
      </div>
    </li>
  );
}
