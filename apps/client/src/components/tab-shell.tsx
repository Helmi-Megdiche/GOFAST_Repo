import { NavLink, Outlet } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { cn, Icon, type IconName } from "@fastgo/ui";

/** The bottom tabs. */
const TABS: {
  to: string;
  icon: IconName;
  label:
    "common.home" | "account.nav.orders" | "clientApp.tabs.invoices" | "clientApp.tabs.account";
}[] = [
  { to: "", icon: "home", label: "common.home" },
  { to: "compte/commandes", icon: "list", label: "account.nav.orders" },
  { to: "compte/factures", icon: "rcpt", label: "clientApp.tabs.invoices" },
  { to: "compte", icon: "user", label: "clientApp.tabs.account" },
];

export function TabShell() {
  const t = useTranslations();
  const locale = useLocale();
  return (
    <div className="flex min-h-dvh flex-col bg-page">
      <main id="main" className="mx-auto flex w-full max-w-xl flex-1 flex-col">
        <Outlet />
      </main>
      <nav
        aria-label={t("driverApp.tabs.label")}
        className="sticky bottom-0 z-30 grid flex-none auto-cols-fr grid-flow-col border-t border-line bg-surface pb-[var(--inset-bottom)]"
      >
        {TABS.map((tab) => (
          <NavLink
            key={tab.label}
            to={tab.to === "" ? `/${locale}` : `/${locale}/${tab.to}`}
            end
            className="group flex h-18 flex-col items-center justify-center gap-1 text-xs font-medium text-muted aria-[current=page]:font-semibold aria-[current=page]:text-ink"
          >
            <span
              className={cn(
                "flex h-8 w-16 items-center justify-center rounded-full",
                "group-aria-[current=page]:bg-orange-light",
              )}
            >
              <Icon name={tab.icon} />
            </span>
            {t(tab.label)}
          </NavLink>
        ))}
      </nav>
    </div>
  );
}
