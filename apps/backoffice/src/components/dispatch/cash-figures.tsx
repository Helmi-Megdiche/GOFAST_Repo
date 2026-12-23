"use client";

import { useTranslations } from "next-intl";
import { Icon } from "@fastgo/ui";
import { cashTotal, type DriverCash } from "@/lib/dispatch";
import { Money } from "../format";

/**
 * R304 D8: the driver's cash against the ceiling of the order's segment. The card says the excess in a sentence, under a bar that only
 * draws the figures; the confirm step of an approval lists it as one more figure.
 */
export function CashFigures({ cash, confirm = false }: { cash: DriverCash; confirm?: boolean }) {
  const t = useTranslations("backoffice.dispatch.drivers.cash");
  const approval = useTranslations("backoffice.dispatch.confirm");
  const total = cashTotal(cash);
  const excess = total - cash.ceiling_millimes;
  const over = excess > 0;
  const scale = Math.max(total, cash.ceiling_millimes, 1);
  const share = (millimes: number) => ({ width: `${(millimes / scale) * 100}%` });
  return (
    <div
      role="group"
      aria-label={t("label")}
      className={`flex flex-col gap-2 rounded-lg border p-3 text-sm ${
        over ? "border-danger-border bg-danger-tint" : "border-line bg-surface"
      }`}
    >
      <dl className="flex flex-col gap-1">
        <Row term={t("held")} millimes={cash.held_millimes} />
        <Row term={t("committed")} millimes={cash.committed_millimes} />
        <Row term={t("mission")} millimes={cash.to_collect_millimes} />
        <Row term={t("total")} millimes={total} strong />
        <Row
          term={t(cash.segment === "b2b" ? "ceilingB2b" : "ceilingB2c")}
          millimes={cash.ceiling_millimes}
        />
        {confirm && over ? <Row term={approval("excess")} millimes={excess} danger /> : null}
      </dl>
      {confirm ? null : (
        // A flex row follows the page direction: it fills from the right in Arabic.
        <div aria-hidden="true" className="flex h-1.5 gap-0.5 overflow-hidden rounded-full bg-fill">
          <span
            className={over ? "bg-muted" : "bg-success"}
            style={share(Math.min(total, cash.ceiling_millimes))}
          />
          {over ? <span className="flex-1 bg-danger" /> : null}
        </div>
      )}
      {!confirm && over ? (
        <p className="flex items-start gap-1.5 font-semibold text-danger">
          <Icon name="warn" size="sm" className="mt-0.5" />
          <span>{t.rich("over", { amount: () => <Money millimes={excess} /> })}</span>
        </p>
      ) : null}
    </div>
  );
}

function Row({
  term,
  millimes,
  strong,
  danger,
}: {
  term: string;
  millimes: number;
  strong?: boolean;
  danger?: boolean;
}) {
  return (
    <div
      className={`flex flex-wrap items-baseline justify-between gap-x-3 ${
        strong ? "border-t border-line pt-1 font-semibold" : ""
      } ${danger ? "font-semibold text-danger" : ""}`}
    >
      <dt className={strong || danger ? "" : "text-muted"}>{term}</dt>
      <dd className="ms-auto tabular-nums">
        <Money millimes={millimes} />
      </dd>
    </div>
  );
}
