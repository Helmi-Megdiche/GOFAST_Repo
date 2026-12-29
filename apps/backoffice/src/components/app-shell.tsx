"use client";

import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Button, cn, Icon, Logo, NavGroup, NavItem, Sidebar, UserMenu } from "@fastgo/ui";
import { Link, usePathname, useRouter } from "@/i18n/navigation";
import { canCreateOrder } from "@/lib/phone-order";
import { searchScope } from "@/lib/top-search";
import { groupsFor, pathOf, type ShellRole } from "@/lib/nav";
import { AlertBell } from "./alerts/alert-bell";
import { AlertCountProvider } from "./alerts/alert-count";
import { AlertTray } from "./alert-tray";
import { LiveProvider } from "./live";
import { LocaleSwitcher } from "./locale-switcher";
import { SignOutFailed } from "./guard-pages";
import { useSession } from "./session";
import { ThemeToggle } from "./theme-toggle";
import { TopSearch } from "./top-search";

/**
 * The shell of every back-office page (A01): the sidebar of the role (only what its DR rows allow, with no count badges: no read gives
 * them all), the top bar (search, new order, language, light or dark, bell, person), and `<main id="main">`.
 */
export function AppShell({
  role,
  name,
  children,
}: {
  role: ShellRole;
  name: string;
  children: ReactNode;
}) {
  const t = useTranslations("backoffice");
  const pathname = usePathname();
  const router = useRouter();
  const { signOut, signOutFailed } = useSession();

  // hr has HR and the documents only (DR36, DR31): the bell, the alerts and the live channel are not its to read, so they are not there
  // to call them.
  const alerted = role !== "hr";
  const scope = searchScope(role);
  const person = { name, roleLabel: t(`roles.${role}`), label: t("shell.user") };
  const signOutButton = (
    <Button
      size="sm"
      variant="secondary"
      data-sign-out
      onClick={() => {
        void signOut().then((done) => {
          if (done) router.replace("/connexion");
        });
      }}
    >
      {t("shell.signOut")}
    </Button>
  );
  const shell = (
    <div className="min-h-screen bg-page md:flex">
      <Sidebar
        label={t("shell.navLabel")}
        logo={<Logo variant="on-dark" className="h-8 w-auto" />}
        menuLabel={t("shell.menu")}
        closeLabel={t("shell.closeMenu")}
        footer={
          <UserMenu {...person}>
            <div className="flex items-center justify-between gap-2">
              <LocaleSwitcher />
              <ThemeToggle />
            </div>
            {signOutButton}
          </UserMenu>
        }
      >
        {groupsFor(role).map((group) => (
          <NavGroup key={group.key} label={t(`nav.groups.${group.key}`)}>
            {group.items.map((item) => (
              <NavItem
                key={item.id}
                as={Link}
                href={pathOf(item.slug)}
                icon={item.icon}
                current={
                  pathname === pathOf(item.slug) || pathname.startsWith(`${pathOf(item.slug)}/`)
                }
              >
                {t(`nav.items.${item.label}`)}
              </NavItem>
            ))}
          </NavGroup>
        ))}
      </Sidebar>
      <div className="flex min-w-0 flex-1 flex-col">
        {/* A01: the same line on every page. On a phone the search and the bell; the rest is in the drawer. */}
        <header
          className={cn(
            "flex h-14 flex-none items-center gap-3 border-b border-line bg-surface px-4 md:sticky md:top-0 md:z-40 md:px-6",
            !scope && !alerted && "max-md:hidden",
          )}
        >
          {scope ? <TopSearch key={pathname} scope={scope} /> : null}
          <div className="ms-auto flex flex-none items-center gap-2">
            {role !== "hr" && canCreateOrder(role) ? (
              <Button
                as={Link}
                href="/commandes/nouvelle"
                size="sm"
                aria-label={t("orders.phoneOrder.newOrder")}
                className="max-md:hidden"
              >
                <Icon name="plus" />
                <span className="max-lg:hidden">{t("orders.phoneOrder.newOrder")}</span>
              </Button>
            ) : null}
            <div className="flex items-center gap-2 max-md:hidden">
              <LocaleSwitcher variant="on-light" />
              <ThemeToggle onLight />
            </div>
            {alerted ? <AlertBell /> : null}
            <UserMenu {...person} inBar className="max-md:hidden">
              {signOutButton}
            </UserMenu>
          </div>
        </header>
        <main id="main" className="flex min-w-0 flex-1 flex-col gap-6 p-4 md:p-6">
          {alerted ? <AlertTray /> : null}
          {signOutFailed ? <SignOutFailed /> : null}
          {children}
        </main>
      </div>
    </div>
  );
  return alerted ? (
    <LiveProvider>
      <AlertCountProvider>{shell}</AlertCountProvider>
    </LiveProvider>
  ) : (
    shell
  );
}
