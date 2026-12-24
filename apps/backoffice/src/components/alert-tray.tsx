"use client";

import type { ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Icon, Ltr } from "@fastgo/ui";
import { formatDate, type Locale } from "@fastgo/i18n";
import { Link } from "@/i18n/navigation";
import { isBackofficeRole } from "@fastgo/domain";
import { alertNames, alertNumber, alertTarget, type LiveAlert } from "@/lib/live";
import { useLiveAlerts } from "./live";
import { useSession } from "./session";

export const OPEN_ALERT = {
  order: "openOrder",
  driver: "openDriver",
  parcels: "openParcels",
  cash: "openCash",
  invoices: "openInvoices",
  claim: "openClaim",
} as const;

/**
 * The alerts that arrive while the person works (`alert.created`, R303, R701...): newest first, at most five, each dismissable, in a
 * polite live region that is always in the page so a screen reader hears the new one. The text is one catalog key per kind, with the time
 * of the alert (#342).
 */
export function AlertTray() {
  const t = useTranslations("backoffice.shell.alerts");
  const { alerts, dismiss } = useLiveAlerts();
  const locale = useLocale() as Locale;
  const { state } = useSession();
  const role =
    state.phase === "ready" && state.me && isBackofficeRole(state.me.role) ? state.me.role : null;
  const time = (alert: LiveAlert) => formatDate(alert.created_at, locale, "time");
  // The kind sentence as plain text and the time: the name of each button and link, unique among the alerts.
  const names = alertNames(
    alerts,
    (alert) => {
      const sentence = ([] as ReactNode[])
        .concat(t.rich(`kind.${alert.kind}`, { n: () => alertNumber(alert) }))
        .join("");
      return t("named", { text: sentence, time: time(alert) });
    },
    (text, rank) => t("ranked", { text, rank }),
  );
  // The live region is always in the page (and visible, just empty) so a screen reader hears what is added; the named list exists only
  // when there is something in it.
  return (
    <div role="status" className="flex flex-col gap-2">
      {alerts.length ? (
        <ul aria-label={t("label")} className="flex flex-col gap-2">
          {alerts.map((alert) => {
            const target = role ? alertTarget(alert, role) : null;
            const text = names.get(alert.alert_id) ?? "";
            return (
              <li
                key={alert.alert_id}
                className="flex items-start gap-2.5 rounded-lg bg-warning-light px-3.5 py-3 text-sm text-alert-warning"
              >
                <Icon name="warn" className="mt-px" />
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <p>
                    {t.rich(`kind.${alert.kind}`, {
                      n: () => <Ltr mono>{alertNumber(alert)}</Ltr>,
                    })}
                  </p>
                  <time dateTime={alert.created_at} dir="ltr" className="w-fit text-2xs">
                    {time(alert)}
                  </time>
                  {target ? (
                    <Link
                      href={target.path as never}
                      aria-label={t(`${OPEN_ALERT[target.kind]}For`, { text })}
                      className="w-fit rounded-sm font-semibold underline focus-visible:outline-2 focus-visible:outline-offset-2"
                    >
                      {t(OPEN_ALERT[target.kind])}
                    </Link>
                  ) : null}
                </div>
                <button
                  type="button"
                  aria-label={t("dismissFor", { text })}
                  onClick={() => dismiss(alert.alert_id)}
                  className="flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2"
                >
                  <Icon name="x" />
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
