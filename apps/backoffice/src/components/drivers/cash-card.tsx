"use client";

import type { ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import { isBackofficeRole, type BackofficeRole } from "@fastgo/domain";
import { formatMillimes, type Locale } from "@fastgo/i18n";
import { Badge, Card } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { fetchDriverCash, meterPercent, type DriverCash } from "@/lib/drivers";
import { CASH_ALERT_KINDS, sameId, type StaffAlertKind } from "@/lib/live";
import { canOpen, pathOf } from "@/lib/nav";
import { DateTime, Money } from "../format";
import { Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useSession } from "../session";

// Colour by state, always with the words beside it.
const FILL = { ok: "bg-success", warn: "bg-warning", reached: "bg-danger" } as const;
const TEXT = { ok: "text-muted", warn: "text-warning", reached: "text-danger" } as const;

/** A13 "Caisse" (BO-11, DR27, R304, R701, R703): the cash held now against the ceilings, the handover, and the gaps of the last 30 days. */
export function CashCard({ driverId }: { driverId: string }) {
  const t = useTranslations("backoffice.drivers.detail.cash");
  const { state } = useSession();
  const role = state.phase === "ready" && state.me ? state.me.role : null;
  const { answer, reload } = useRead(
    (client) => fetchDriverCash(client, driverId),
    `cash:${driverId}`,
    ["alert.created", "mission.status"],
    // A mission event does not name its driver; of the alerts, only the cash ones of this driver count.
    (name, data) =>
      name !== "alert.created" ||
      (CASH_ALERT_KINDS.includes(data.kind as StaffAlertKind) && sameId(data.driver_id, driverId)),
  );
  if (answer?.status === "forbidden") return null;
  return (
    <Card as="section" aria-labelledby="cash-title" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="cash-title" className="text-h4">
          {t("title")}
        </h2>
        {isBackofficeRole(role) && canOpen(role as BackofficeRole, "caisses") ? (
          <Link href={pathOf("caisses")} className="text-sm font-semibold text-orange-dark">
            {t("link")}
          </Link>
        ) : null}
      </div>
      {answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : answer.status !== "ok" ? (
        <ReadError message={t("error")} retry={t("retry")} onRetry={reload} />
      ) : (
        <Position cash={answer.data} />
      )}
    </Card>
  );
}

function Position({ cash }: { cash: DriverCash }) {
  const t = useTranslations("backoffice.drivers.detail.cash");
  const panel = useTranslations("backoffice.cash.panel");
  const status = useTranslations("backoffice.cash.status");
  const locale = useLocale() as Locale;
  const segments = [
    {
      key: "b2b",
      label: panel("segmentB2b"),
      ceiling: cash.ceilings.b2b,
      committed: cash.committed.b2b_millimes,
    },
    {
      key: "b2c",
      label: panel("segmentB2c"),
      ceiling: cash.ceilings.b2c,
      committed: cash.committed.b2c_millimes,
    },
  ] as const;
  const stateLabel = {
    ok: panel("stateOk"),
    warn: panel("stateWarn"),
    reached: panel("stateReached"),
  } as const;
  const { missing_millimes: missing, extra_millimes: extra } = cash.gaps;
  return (
    <>
      <ul className="flex flex-col gap-3">
        {segments.map(({ key, label, ceiling, committed }) => {
          const percent = meterPercent(ceiling.held_millimes, ceiling.ceiling_millimes);
          return (
            <li
              key={key}
              data-segment={key}
              data-state={ceiling.state}
              className="flex flex-col gap-1.5"
            >
              <span className="flex flex-wrap items-baseline justify-between gap-x-3 text-sm">
                <span className="font-medium">{label}</span>
                <span className="tabular-nums">
                  {t.rich("of", {
                    held: () => <Money millimes={ceiling.held_millimes} />,
                    ceiling: () => <Money millimes={ceiling.ceiling_millimes} />,
                  })}
                </span>
              </span>
              <span
                role="meter"
                aria-label={label}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent}
                aria-valuetext={t("meterText", {
                  held: formatMillimes(ceiling.held_millimes, locale),
                  ceiling: formatMillimes(ceiling.ceiling_millimes, locale),
                  state: stateLabel[ceiling.state],
                })}
                className="block h-1.5 overflow-hidden rounded-full bg-neutral-light"
              >
                <span
                  className={`block h-full rounded-full ${FILL[ceiling.state]}`}
                  style={{ width: `${percent}%` }}
                />
              </span>
              <span className="flex flex-wrap items-baseline justify-between gap-x-3 text-2xs">
                <span className={TEXT[ceiling.state]}>{stateLabel[ceiling.state]}</span>
                {committed > 0 ? (
                  <span className="text-muted">
                    {t.rich("committed", { amount: () => <Money millimes={committed} /> })}
                  </span>
                ) : null}
              </span>
            </li>
          );
        })}
      </ul>
      <dl className="flex flex-col divide-y divide-row-line border-t border-row-line text-sm">
        <Line term={t("handover")}>
          {cash.late ? (
            <Badge tone="danger" icon="warn">
              {status("late")}
            </Badge>
          ) : cash.handover_due_at ? (
            <span className="font-medium">
              {t.rich("due", { date: () => <DateTime value={cash.handover_due_at!} /> })}
            </span>
          ) : (
            <span className="text-muted">{t("nothingDue")}</span>
          )}
        </Line>
        <Line term={t("gaps")}>
          {missing === 0 && extra === 0 ? (
            <>
              <span className="font-medium">
                <Money millimes={0} />
              </span>
              <span className="text-2xs text-muted">{t("noGap")}</span>
            </>
          ) : (
            <>
              {missing > 0 ? (
                <span className="font-medium text-danger">
                  {t.rich("missing", { amount: () => <Money millimes={missing} /> })}
                </span>
              ) : null}
              {extra > 0 ? (
                <span className="font-medium">
                  {t.rich("extra", { amount: () => <Money millimes={extra} /> })}
                </span>
              ) : null}
            </>
          )}
        </Line>
      </dl>
    </>
  );
}

function Line({ term, children }: { term: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1 py-2.5 last:pb-0">
      <dt className="text-muted">{term}</dt>
      <dd className="flex flex-col items-end text-end">{children}</dd>
    </div>
  );
}
