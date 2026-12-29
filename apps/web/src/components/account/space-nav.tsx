"use client";

import { useTranslations } from "next-intl";
import { cn, Icon } from "@fastgo/ui";
import { Link, usePathname } from "@/i18n/navigation";
import { profilePort } from "@/lib/data";
import { featureAvailable } from "./feature-available";
import { useSession } from "@/lib/data/use-session";
import { isCurrent, visibleNav } from "./space-nav-items";

/**
 * Nav of a space: only entries whose page exists, and for the role of the person signed in. `look` (WD1):
 * a menu beside the page with icons (merchants), one line above it, or the links of the navy header (C01).
 */
export function SpaceNav({
  kind,
  look,
  className,
}: {
  kind: "customer" | "merchant";
  look: "side" | "line" | "header";
  className?: string;
}) {
  const t = useTranslations("account.nav");
  const pathname = usePathname();
  // The role lives in the browser session: null on the server, so the server HTML is the same.
  const role = useSession()?.role ?? null;
  const port = profilePort();

  return (
    <nav aria-label={t("label")} className={className}>
      <ul
        className={cn(
          "flex gap-1",
          look === "side" && "flex-col",
          look === "header" && "max-lg:gap-0",
        )}
      >
        {visibleNav(kind, role, (feature) => featureAvailable(port, feature)).map((entry) => (
          <li key={entry.key}>
            <Link
              href={entry.href}
              aria-current={isCurrent(kind, entry.href, pathname) ? "page" : undefined}
              className={
                look === "header"
                  ? "inline-flex min-h-10 items-center rounded-md px-2 text-sm lg:px-2.5 font-medium whitespace-nowrap text-on-inverse hover:bg-white/10 aria-[current=page]:bg-white aria-[current=page]:text-navy"
                  : cn(
                      "flex min-h-11 items-center gap-3 rounded-md px-3 font-semibold text-ink hover:bg-fill aria-[current=page]:bg-fill",
                      look === "side" && "[&>svg]:text-muted aria-[current=page]:[&>svg]:text-ink",
                    )
              }
            >
              {look === "side" ? <Icon name={entry.icon} /> : null}
              {t(entry.key)}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}
