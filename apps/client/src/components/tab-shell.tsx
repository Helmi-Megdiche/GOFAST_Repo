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
      {/* One row of four equal tabs while the names fit; with a large text size, two rows of two. */}
      <nav
        aria-label={t("driverApp.tabs.label")}
        className="sticky bottom-0 z-30 flex flex-none flex-wrap border-t border-line bg-surface pb-[var(--inset-bottom)]"
      >
        {[TABS.slice(0, 2), TABS.slice(2)].map((pair) => (
          <div key={pair[0]!.label} className="flex min-w-max flex-1 basis-0">
            {pair.map((tab) => (
              <NavLink
                key={tab.label}
                to={tab.to === "" ? `/${locale}` : `/${locale}/${tab.to}`}
                end
                className="group flex min-h-18 min-w-max flex-1 basis-0 flex-col items-center justify-center gap-1 px-1 py-1 text-xs font-medium text-muted aria-[current=page]:font-semibold aria-[current=page]:text-ink"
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
          </div>
        ))}
      </nav>
    </div>
  );
}
