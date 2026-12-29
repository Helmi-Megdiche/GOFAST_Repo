"use client";

import { useTranslations } from "next-intl";
import { Icon } from "@fastgo/ui";
import { Link, usePathname } from "@/i18n/navigation";
import { ltrNumber } from "../format";
import { useAlertCount } from "./alert-count";

/**
 * The bell of the top bar (A01), the way to /alertes. The pill sits over the corner of the icon, so nothing moves
 * when the number arrives. The accessible name says the whole number; the pill stops at 99+.
 */
export function AlertBell() {
  const t = useTranslations("backoffice.shell.bell");
  const { count } = useAlertCount();
  const current = usePathname() === "/alertes";
  const shown = count !== null && count > 0;
  return (
    <div className="relative">
      <Link
        href="/alertes"
        aria-current={current ? "page" : undefined}
        aria-label={shown ? t("label", { count }) : t("none")}
        className="flex size-11 items-center justify-center rounded-full border border-transparent text-ink hover:bg-fill focus-visible:outline-2 focus-visible:outline-offset-2 aria-[current=page]:border-selected-edge aria-[current=page]:bg-selected aria-[current=page]:text-on-selected"
      >
        <Icon name="bell" />
      </Link>
      {/* Beside the link, not inside it: a count is no part of the label ("99+" against the whole number in the name). */}
      {shown ? (
        <span
          aria-hidden="true"
          data-bell-count
          className="pointer-events-none absolute end-0 top-0 flex h-5 min-w-5 items-center justify-center rounded-full bg-orange px-1 text-2xs font-bold text-navy-deep"
        >
          {count > 99 ? t.rich("over", { n: ltrNumber }) : ltrNumber(count)}
        </span>
      ) : null}
    </div>
  );
}
