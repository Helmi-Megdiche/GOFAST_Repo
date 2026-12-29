"use client";

import { useId } from "react";
import { useTranslations } from "next-intl";
import { Button, Icon, Ltr, Select } from "@fastgo/ui";
import { LONG_WAIT_MINUTES, waitedMinutes, waitTone } from "@/lib/dispatch-columns";
import { SERVICES, withFilters } from "@/lib/dispatch-filters";
import { ltrNumber } from "../../format";
import { AutoDispatchLine } from "../auto-pause";
import type { Dispatch } from "../use-dispatch";
import { ViewSwitch } from "../view-switch";

/** The head of the three columns: everything above them on as few lines as the width allows. */
export function Head({ d }: { d: Dispatch }) {
  const t = useTranslations("backoffice.dispatch");
  const nav = useTranslations("backoffice.nav.items");
  const offers = useTranslations("offers");
  const zoneId = useId();
  const serviceId = useId();
  const queue = d.answer?.status === "ok" ? d.answer.queue : null;
  // Only the orders of this page of the queue: the others are not read, and the sentence says so.
  const late = queue
    ? queue.items.filter((i) => waitTone(waitedMinutes(i.waiting_since, d.now)) === "late").length
    : 0;
  const select = "h-9! w-full! ps-2.5! pe-7! text-sm! sm:w-40!";

  return (
    // Two lines: the first one rises beside the bell (globals.css, `data-dispatch-head`).
    <div data-dispatch-head className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h1 className="text-d3">{nav("dispatch")}</h1>
        {queue ? (
          <p className="text-sm text-muted">
            {t.rich("counts", {
              n: ltrNumber,
              waiting: queue.counts.waiting,
              onRun: queue.counts.drivers_on_run,
              available: queue.counts.drivers_available,
            })}
          </p>
        ) : null}
        <div role="group" aria-label={t("filters.label")} className="flex flex-wrap gap-2">
          <label htmlFor={zoneId} className="sr-only">
            {t("filters.zone")}
          </label>
          <Select
            id={zoneId}
            className={select}
            value={d.filters.zone ?? ""}
            onChange={(e) => d.go(withFilters(d.filters, { zone: e.target.value || null }))}
          >
            <option value="">{t("filters.zoneAll")}</option>
            {Object.entries(d.zoneOptions).map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </Select>
          <label htmlFor={serviceId} className="sr-only">
            {t("filters.service")}
          </label>
          <Select
            id={serviceId}
            className={select}
            value={d.filters.service ?? ""}
            onChange={(e) =>
              d.go(
                withFilters(d.filters, {
                  service: SERVICES.find((s) => s === e.target.value) ?? null,
                }),
              )
            }
          >
            <option value="">{t("filters.serviceAll")}</option>
            {SERVICES.map((s) => (
              <option key={s} value={s}>
                {offers(`${s}.name`)}
              </option>
            ))}
          </Select>
        </div>
        <div className="ms-auto">
          <ViewSwitch view="columns" />
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        {late > 0 ? (
          <p className="flex items-center gap-2 rounded-md bg-warning-light px-3 py-1.5 text-sm font-medium text-alert-warning">
            <Icon name="warn" size="sm" />
            <span>
              {t.rich("longWait", {
                n: (chunks) => <Ltr>{chunks}</Ltr>,
                count: late,
                minutes: LONG_WAIT_MINUTES,
              })}
            </span>
          </p>
        ) : null}
        <div className="ms-auto flex flex-wrap items-center gap-x-3 gap-y-2">
          {queue && !d.autoPause.pause ? (
            <AutoDispatchLine
              short
              minutes={queue.auto_dispatch_lead_minutes}
              running={d.autoPause.running}
              onPause={d.canAssign ? d.autoPause.start : null}
            />
          ) : null}
          <Button size="sm" variant="secondary" onClick={d.refreshAll}>
            {t("refresh")}
          </Button>
        </div>
      </div>
    </div>
  );
}
