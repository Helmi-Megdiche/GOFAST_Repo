"use client";

import { useTranslations } from "next-intl";
import { cn, Icon, type IconName } from "@fastgo/ui";
import { Link, usePathname } from "@/i18n/navigation";
import { profilePort } from "@/lib/data";
import { featureAvailable } from "./feature-available";
import { isCurrent } from "./space-nav-items";

type Tab = {
  key: "home" | "orders" | "invoices" | "account" | "new" | "menu";
  href: string;
  icon: IconName;
};

/** The merchant's four are the same for every role; the pages of the role are behind "Menu". */
const TABS: Record<"customer" | "merchant", Tab[]> = {
  customer: [
    { key: "home", href: "/compte", icon: "home" },
    { key: "orders", href: "/compte/commandes", icon: "list" },
    { key: "invoices", href: "/compte/factures", icon: "rcpt" },
    { key: "account", href: "/compte/profil", icon: "user" },
  ],
  merchant: [
    { key: "home", href: "/pro", icon: "home" },
    { key: "orders", href: "/pro/commandes", icon: "list" },
    { key: "new", href: "/commander", icon: "plus" },
    { key: "menu", href: "/pro/menu", icon: "menu" },
  ],
};

/** L3 (AC05): a space's main pages at the bottom of a phone, in place of the menu above the page. */
export function SpaceTabs({ kind }: { kind: "customer" | "merchant" }) {
  const t = useTranslations("account.nav");
  const pathname = usePathname();
  const tabs = TABS[kind].filter(
    (tab) => tab.key !== "invoices" || featureAvailable(profilePort(), "invoices"),
  );
  // An order's or an invoice's page is under its list; any other page is behind the last tab.
  const at =
    tabs.find((tab) => isCurrent(kind, tab.href, pathname)) ??
    tabs.find((tab) => tab.key !== "home" && pathname.startsWith(`${tab.href}/`)) ??
    tabs.at(-1);
  return (
    <nav
      aria-label={t("label")}
      className="space-tabs fixed inset-x-0 bottom-0 z-30 flex border-t border-line bg-surface pb-[env(safe-area-inset-bottom)] md:hidden"
    >
      {tabs.map((tab) => (
        <Link
          key={tab.key}
          href={tab.href}
          aria-current={tab !== at ? undefined : pathname === tab.href ? "page" : "true"}
          className="group flex min-h-14 min-w-0 flex-1 flex-col items-center justify-center gap-0.5 px-1 text-2xs font-medium text-muted aria-[current]:font-semibold aria-[current]:text-ink"
        >
          <span
            className={cn(
              "flex h-7 w-14 items-center justify-center rounded-full transition-colors",
              tab.key === "new" ? "bg-orange text-navy" : "group-aria-[current]:bg-orange-light",
            )}
          >
            <Icon name={tab.icon} />
          </span>
          {t(tab.key)}
        </Link>
      ))}
    </nav>
  );
}
