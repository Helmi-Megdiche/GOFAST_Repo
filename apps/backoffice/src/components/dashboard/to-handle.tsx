import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Icon } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { duration, minutesSince, type Dashboard } from "@/lib/dashboard";
import { pathOf } from "@/lib/nav";
import { useAlertCount } from "../alerts/alert-count";
import { n, useMayOpen } from "./parts";

/** The height of the band with one row of counts, which the calm line and the skeleton keep too. */
const HEIGHT = "min-h-24";
const b = (chunks: ReactNode) => <b className="font-display text-md">{n(chunks)}</b>;

type Item = { key: string; text: ReactNode; href: string | null };

export function ToHandleSkeleton() {
  return (
    <div
      aria-hidden
      data-testid="handle-skeleton"
      className={`${HEIGHT} animate-pulse rounded-xl border border-line bg-fill motion-reduce:animate-none`}
    />
  );
}

/**
 * A01: what waits for someone, one amber band of counts, each a link to its list (only for a role that may open it; the text stays for the
 * others). A count at 0 is not shown. A count the API cannot compute yet is said so below, never counted as 0.
 */
export function ToHandle({ data }: { data: Dashboard }) {
  const t = useTranslations("backoffice.dashboard.handle");
  const may = useMayOpen();
  const h = data.to_handle;
  // The number on the bell, from the same read (RA7).
  const { count: openAlerts } = useAlertCount();
  const to = (slug: string, query = "") => (may(slug) ? `${pathOf(slug)}${query}` : null);
  const since = h.unassigned.oldest_waiting_since;
  const items: Item[] = [];
  const add = (key: string, amount: number | null, href: string | null, text: ReactNode) => {
    if (amount) items.push({ key, href, text });
  };
  add(
    "unassigned",
    h.unassigned.count,
    to("dispatch"),
    <>
      <span>{t.rich("unassigned", { count: h.unassigned.count, b })}</span>
      {since ? (
        <span className="text-muted">
          {t.rich("since", { ...duration(minutesSince(since, data.generated_at)), n })}
        </span>
      ) : null}
    </>,
  );
  add(
    "incidents",
    h.open_incidents,
    to("incidents"),
    <span>{t.rich("incidents", { count: h.open_incidents, b })}</span>,
  );
  add(
    "unconfirmed",
    h.unconfirmed_too_long,
    to("a-confirmer"),
    <span>{t.rich("unconfirmed", { count: h.unconfirmed_too_long ?? 0, b })}</span>,
  );
  add(
    "claims",
    h.critical_claims,
    to("reclamations", "?priorite=critical"),
    <span>{t.rich("claims", { count: h.critical_claims ?? 0, b })}</span>,
  );
  add(
    "alerts",
    openAlerts,
    "/alertes",
    <span>{t.rich("alerts", { count: openAlerts ?? 0, n: b })}</span>,
  );
  const unknown = [
    h.unconfirmed_too_long === null ? ("unconfirmedUnknown" as const) : null,
    h.critical_claims === null ? ("claimsUnknown" as const) : null,
  ].filter((key) => key !== null);
  const box =
    "flex min-h-11 items-center gap-2 rounded-lg border border-line bg-surface px-3 text-sm";
  return (
    <section aria-labelledby="handle-title" className="flex flex-col gap-1">
      <div
        className={`${HEIGHT} flex flex-col justify-center gap-2 rounded-xl border px-4 py-2 ${
          items.length ? "border-warning bg-warning-light" : "border-line bg-surface"
        }`}
      >
        <h2
          id="handle-title"
          className={
            items.length
              ? "flex items-center gap-2 text-base font-semibold text-warning"
              : "sr-only"
          }
        >
          {items.length ? <Icon name="warn" size="sm" /> : null}
          {t("title")}
        </h2>
        {items.length ? (
          <ul className="flex flex-wrap gap-2">
            {items.map((item) => (
              <li key={item.key} className="flex max-sm:w-full">
                {item.href ? (
                  <Link href={item.href} className={`${box} w-full text-ink hover:bg-fill`}>
                    <span className="flex flex-wrap items-center gap-x-2">{item.text}</span>
                    <Icon name="cr" size="sm" className="ms-auto" />
                  </Link>
                ) : (
                  <span className={`${box} w-full flex-wrap`}>{item.text}</span>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-muted">{t(unknown.length ? "calmKnown" : "calm")}</p>
        )}
      </div>
      {unknown.map((key) => (
        <p key={key} className="text-xs text-muted">
          {t(key)}
        </p>
      ))}
    </section>
  );
}
