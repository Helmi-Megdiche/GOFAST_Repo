"use client";

import { useTranslations } from "next-intl";
import { Icon, Ltr } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { alertTarget } from "@/lib/live";
import { useLiveAlerts } from "./live";

/**
 * The alerts that arrive while the person works (`alert.created`, R303, R701...): newest first, at most five, each dismissable, in a
 * polite live region that is always in the page so a screen reader hears the new one. The text is one catalog key per kind.
 */
export function AlertTray() {
  const t = useTranslations("backoffice.shell.alerts");
  const { alerts, dismiss } = useLiveAlerts();
  return (
    <div role="status" aria-label={t("label")} className="flex flex-col gap-2 empty:hidden">
      {alerts.map((alert) => {
        const target = alertTarget(alert);
        return (
          <div
            key={alert.alert_id}
            className="flex items-start gap-2.5 rounded-lg bg-warning-light px-3.5 py-3 text-sm text-alert-warning"
          >
            <Icon name="warn" className="mt-px" />
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <p>
                {t.rich(`kind.${alert.kind}`, {
                  n: () => <Ltr mono>{alert.tracking_number ?? "–"}</Ltr>,
                })}
              </p>
              {target ? (
                <Link
                  href={target as never}
                  className="w-fit rounded-sm font-semibold underline focus-visible:outline-2 focus-visible:outline-offset-2"
                >
                  {alert.order_id ? t("openOrder") : t("openDriver")}
                </Link>
              ) : null}
            </div>
            <button
              type="button"
              aria-label={t("dismiss")}
              onClick={() => dismiss(alert.alert_id)}
              className="flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2"
            >
              <Icon name="x" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
