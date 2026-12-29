"use client";

import type { ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Card, cn, KeyValue } from "@fastgo/ui";
import { Money } from "@/components/money";
import { EXAMPLE_PRICE_ROWS } from "@/lib/data/fixtures/pricing";
import { type LineAmount, type PriceLine } from "@fastgo/domain";
import { exampleMakeQuote } from "@/lib/order/example-data";
import type { DraftQuote, OrderDraft } from "@/lib/order/draft";
import { priceRows, totalLabel, zoneName } from "@/lib/order/funnel";
import { lowestFromPrice } from "@/lib/order/quotes";
import { PromoCodeText } from "./promo-code";
import { useAppChrome, useInBar } from "./step-chrome";
import { useCatalog } from "./use-catalog";
import { quoteMinutes } from "@/lib/order/quote-minutes";

/** Lowest example total, shown as "Dès …" once the delivery address is known (W12, W13). */
function lowestExample(zone: string): number {
  let lowest = Number.POSITIVE_INFINITY;
  for (const service of Object.keys(EXAMPLE_PRICE_ROWS) as (keyof typeof EXAMPLE_PRICE_ROWS)[]) {
    for (const parcelType of Object.keys(
      EXAMPLE_PRICE_ROWS[service],
    ) as (keyof (typeof EXAMPLE_PRICE_ROWS)["standard"])[]) {
      const total = exampleMakeQuote(
        {
          service,
          parcelType,
          parcels: [{ weightG: 1_000 }],
          fragile: false,
          packaging: false,
          zone,
          from: "",
          to: "",
        },
        0,
        "preview",
      ).totalMillimes;
      lowest = Math.min(lowest, total);
    }
  }
  return lowest;
}

/** O2, a phone on the website: what the price is, and the price, which fades when it changes. */
function BarAmount({ label, millimes }: { label: string; millimes: number }) {
  return (
    <p className="flex flex-col">
      <span className="text-2xs text-muted">{label}</span>
      <span key={millimes} className="animate-fade text-xl leading-tight font-bold">
        <Money millimes={millimes} />
      </span>
    </p>
  );
}

/** The app's one row (APP-03), and what the website's bar shows: the lowest price, or nothing. Never an invented amount. */
function FromRow({ of }: { of?: number }) {
  const t = useTranslations("order.price");
  const { api, catalog } = useCatalog();
  const bar = useInBar();
  // The mock's example prices do not depend on the zone.
  const from = of ?? (api ? (catalog ? lowestFromPrice(catalog) : null) : lowestExample("A"));
  if (from == null) return null;
  if (bar) return <BarAmount label={t("fromLabel")} millimes={from} />;
  return (
    <p className="flex items-baseline justify-between gap-3">
      <span className="text-sm text-muted">{t("fromLabel")}</span>
      <span className="font-bold">
        <Money millimes={from} />
      </span>
    </p>
  );
}

/** WD6: from where to where, under the price of steps 2 to 4 (the fifth has them in its own card). */
function Route({ draft }: { draft: OrderDraft }) {
  const t = useTranslations("order.review");
  const address = useTranslations("order.address");
  const ends = [
    { key: "pickup", text: draft.sender.address.text, dot: "bg-ink" },
    { key: "dropoff", text: draft.recipient.address.text, dot: "bg-orange" },
  ] as const;
  return (
    <dl className="flex flex-col gap-1 text-sm">
      {ends.map((end) => (
        <div key={end.key} className="flex items-center gap-2">
          <dt className={cn("size-2 shrink-0 rounded-full", end.dot)}>
            <span className="sr-only">{t(end.key)}</span>
          </dt>
          {/* A pin alone has no text. dir: a long address is cut at its own end, in either script. */}
          <dd dir="auto" className="truncate">
            {end.text || address("pinText")}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** `quoting`: the step asks its own prices, so the bar shows none until they are there. */
export function PricePending({ quoting = false }: { quoting?: boolean }) {
  const t = useTranslations("order.price");
  const app = useAppChrome();
  const bar = useInBar();
  if (bar && quoting) return null;
  if (app || bar) return <FromRow />;
  return (
    <Card as="aside" aria-label={t("title")} className="flex flex-col gap-2">
      <h2 className="text-h4">{t("title")}</h2>
      <p className="text-sm text-muted">{t("pending")}</p>
    </Card>
  );
}

export function PriceProvisional({ zone, draft }: { zone: string; draft: OrderDraft }) {
  const t = useTranslations("order.price");
  const { api, catalog } = useCatalog();
  // Api: the catalog's lowest "from" price, and no amount at all when it names none.
  const from = api ? (catalog ? lowestFromPrice(catalog) : null) : lowestExample(zone);
  const app = useAppChrome();
  const bar = useInBar();
  if (app || bar) return <FromRow of={from ?? undefined} />;
  return (
    <Card as="aside" aria-label={t("provisional")} className="flex flex-col gap-2">
      <h2 className="text-h4">{t("provisional")}</h2>
      {from != null ? (
        <p className="font-display text-[30px] leading-tight font-bold">
          {t.rich("from", { amount: () => <Money millimes={from} /> })}
        </p>
      ) : null}
      <Route draft={draft} />
      <p className="text-2xs text-muted">{t(api ? "provisionalNoteApi" : "provisionalNote")}</p>
    </Card>
  );
}

/** W14 before an offer is chosen: the lowest of the prices on its cards (O1). */
export function PriceFrom({ millimes, draft }: { millimes: number; draft: OrderDraft }) {
  const t = useTranslations("order.price");
  const app = useAppChrome();
  const bar = useInBar();
  if (app || bar) return <FromRow of={millimes} />;
  return (
    <Card as="aside" aria-label={t("title")} className="flex flex-col gap-2">
      <h2 className="text-h4">{t("title")}</h2>
      <p className="font-display text-[30px] leading-tight font-bold">
        {t.rich("from", { amount: () => <Money millimes={millimes} /> })}
      </p>
      <Route draft={draft} />
    </Card>
  );
}

/** The total at the end of the price lines. Smaller in the app: at the phone's largest text size it must fit in any font. */
export function TotalAmount({ millimes, app }: { millimes: number; app: boolean }) {
  return (
    <span
      className={cn(
        "font-display leading-tight font-bold",
        app ? "ms-auto min-w-0 text-end text-xl wrap-anywhere" : "text-[30px]",
      )}
    >
      <Money millimes={millimes} breakable={app} />
    </span>
  );
}

export function PriceTotal({ quote, draft }: { quote: DraftQuote; draft: OrderDraft }) {
  const t = useTranslations("order.price");
  const bar = useInBar();
  if (useAppChrome())
    return (
      <p className="flex flex-wrap items-baseline justify-between gap-x-3">
        <span className="text-sm text-muted">{t(totalLabel(quote))}</span>
        <span className="ms-auto min-w-0 text-end font-display text-2xl font-bold wrap-anywhere">
          <Money millimes={quote.totalMillimes} breakable />
        </span>
      </p>
    );
  if (bar) return <BarAmount label={t(totalLabel(quote))} millimes={quote.totalMillimes} />;
  return (
    <Card as="aside" aria-label={t("title")} className="flex flex-col gap-2">
      <h2 className="text-h4">{t("title")}</h2>
      <p className="font-display text-[30px] leading-tight font-bold">
        <Money millimes={quote.totalMillimes} />
      </p>
      <Route draft={draft} />
      {quote.api?.promoCode && quote.lines.discount ? (
        <p className="flex flex-wrap justify-between gap-x-3 text-sm">
          <span className="text-muted">
            {t.rich("discountWithCode", {
              code: () => <PromoCodeText code={quote.api!.promoCode!} />,
            })}
          </span>
          <Money millimes={quote.lines.discount.totalMillimes} />
        </p>
      ) : null}
      <p className="text-2xs text-muted">
        {t(quote.api ? "guaranteePlain" : "guarantee", { minutes: quoteMinutes(quote) })}
      </p>
    </Card>
  );
}

/**
 * Unit price and count of a per-parcel line ("2,500 × 3"), or "weight differs by parcel" when the
 * parcels do not cost the same. Nothing for a line that is charged once.
 */
function PriceLineCount({ line }: { line: LineAmount }) {
  const t = useTranslations("order.price");
  if (line.count < 2) return null;
  return (
    <span className="block text-2xs text-muted" data-testid="price-line-count">
      {line.unitMillimes == null
        ? t("mixedWeights")
        : t.rich("unitTimes", {
            unit: () => <Money millimes={line.unitMillimes ?? 0} />,
            count: line.count,
          })}
    </span>
  );
}

/** R204: every line, even at 0,000, then the total. R207: surcharge name and ceiling. */
export function PriceLines({ quote, serviceName }: { quote: DraftQuote; serviceName: string }) {
  const t = useTranslations("order.price");
  const p = useTranslations("placeholders");
  const locale = useLocale();
  const { catalog } = useCatalog();
  const api = quote.api;
  // The mock's zone is a letter; the API's is the délégation of the quote.
  const zone = api
    ? zoneName(catalog, api.arrivalZoneId, locale, api.arrivalZoneName)
    : quote.input.zone;
  const ceilingOf = (millimes: number | null): ReactNode =>
    millimes == null ? p("ceiling") : <Money millimes={millimes} />;

  const terms: Record<PriceLine, ReactNode> = {
    base: t("lines.base", { service: serviceName, zone }),
    distance: t("lines.distance"),
    weight: t("lines.weight"),
    options: t("lines.options"),
    packaging: t("lines.packaging"),
    // Shown when no surcharge is in the price; else one row per surcharge below.
    surcharge: t("lines.noSurcharge"),
    discount: api?.promoCode
      ? t.rich("discountWithCode", { code: () => <PromoCodeText code={api.promoCode!} /> })
      : t("lines.discount"),
    vat: t("lines.vat"),
    stamp: t("lines.stamp"),
  };

  return (
    <KeyValue
      items={priceRows(quote).flatMap(
        ({ kind, amount }): { term: ReactNode; value: ReactNode }[] => {
          // R207: every surcharge of the price on its own row, with its name, amount and ceiling.
          if (kind === "surcharge" && quote.surcharges.length > 0)
            return quote.surcharges.map((item) => ({
              term: t.rich("lines.surcharge", {
                name: t(`surchargeNames.${item.code}`),
                ceiling: () => ceilingOf(item.ceilingMillimes),
              }),
              value: <Money millimes={item.amountMillimes} />,
            }));
          return [
            {
              term: (
                <>
                  {terms[kind]}
                  {amount ? <PriceLineCount line={amount} /> : null}
                </>
              ),
              value: amount ? <Money millimes={amount.totalMillimes} /> : p("price"),
            },
          ];
        },
      )}
    />
  );
}
