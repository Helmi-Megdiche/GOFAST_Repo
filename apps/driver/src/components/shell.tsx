import { useLayoutEffect, useState } from "react";
import { NavLink, Outlet, useLocation, useMatch, useNavigationType } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Icon, Logo, cn, type IconName } from "@fastgo/ui";
import { ChatNotice } from "@/components/chat-notice";
import { ChatProvider } from "@/components/chat-provider";
import { MissionsProvider } from "@/components/missions-provider";
import { OfferAlerts } from "@/components/offer-alert";
import { PositionTracker } from "@/components/position-tracker";
import { TitleSlot } from "@/components/title-bar";
import { UnsavedWarning } from "@/components/unsaved-warning";

const TABS: { to: string; icon: IconName; label: "missions" | "cash" | "history" | "profile" }[] = [
  { to: "missions", icon: "list", label: "missions" },
  { to: "caisse", icon: "cash", label: "cash" },
  { to: "historique", icon: "clock", label: "history" },
  { to: "profil", icon: "user", label: "profile" },
];

/** AL03 / AL20 chrome: top bar with the title of the screen (`TitleBar`, DR2), the screen, and the bottom tab bar (list, caisse, historique, profil only: the step screens AL06 to AL08, `missions/:id` and below, the planning and its sub-screen, have no tab bar in the mockups, and it would cover their submit button). Both bars stick, so the navy top bar (inset included) always covers the transparent Android status bar. "Historique" takes the mockup's name "Gains" once earnings exist (XA12). */
export function Shell() {
  return (
    <MissionsProvider>
      <ChatProvider>
        <PositionTracker>
          <ShellFrame />
          <OfferAlerts />
        </PositionTracker>
      </ChatProvider>
    </MissionsProvider>
  );
}

function ShellFrame() {
  const t = useTranslations("driverApp");
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const { pathname } = useLocation();
  const back = useNavigationType() === "POP";
  // A screen opens at its top; the phone's Back finds the list where it was.
  useLayoutEffect(() => {
    if (!back) window.scrollTo(0, 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname]);
  const locale = useLocale();
  const inMission = useMatch("/:locale/missions/:id/*") !== null;
  const inHandover = useMatch("/:locale/caisse/remise/:id") !== null;
  // AL02 / IP03 have their own button at the bottom and no tab bar.
  const inPermissions = useMatch("/:locale/autorisations") !== null;
  // AL19 has no tab bar in the mockup, and neither has its step screen.
  const inPlanning = useMatch("/:locale/planning/*") !== null;
  // The PIN change and the help have their own full-screen frame, with no bar. They stay under the providers above: a driver on duty
  // keeps sending positions and still gets an offer there.
  const inPin = useMatch("/:locale/profil/code-pin") !== null;
  const inHelp = useMatch("/:locale/profil/aide") !== null;
  const isStep = inMission || inHandover || inPermissions || inPlanning;
  if (inPin || inHelp) return <Outlet />;
  return (
    <TitleSlot value={slot}>
      <div className="flex min-h-dvh flex-col bg-page">
        <header className="sticky top-0 z-30 flex min-h-[calc(3.5rem+var(--inset-top))] flex-none items-center bg-inverse pt-[var(--inset-top)] shadow-[inset_0_-1px_0_var(--fg-inverse-edge)]">
          <div
            ref={setSlot}
            className="peer mx-auto flex w-full max-w-xl text-on-inverse empty:hidden"
          />
          <Logo
            variant="on-dark"
            alt={t("logoAlt")}
            className="mx-4 h-8 peer-[:not(:empty)]:hidden"
          />
        </header>
        <main id="main" className="mx-auto flex w-full max-w-xl flex-1 flex-col">
          <UnsavedWarning />
          <ChatNotice />
          <Outlet />
        </main>
        {/* One row of four equal tabs while every name fits its quarter; with a large text size, two rows of two equal tabs, so that no
          name is shrunk or cut and no target gets narrower (as apps/client does). A name still wider than its half wraps between words. */}
        {!isStep && (
          <nav
            aria-label={t("tabs.label")}
            className="sticky bottom-0 z-30 flex flex-none flex-wrap border-t border-line bg-surface pb-[var(--inset-bottom)]"
          >
            {[TABS.slice(0, 2), TABS.slice(2)].map((pair) => (
              <div
                key={pair[0]!.to}
                className="grid min-w-[50%] grow basis-[max-content] grid-cols-2"
              >
                {pair.map((tab) => (
                  <NavLink
                    key={tab.to}
                    to={`/${locale}/${tab.to}`}
                    className="group flex min-h-20 flex-col items-center justify-center gap-1 text-center text-xs font-medium text-muted aria-[current=page]:font-semibold aria-[current=page]:text-ink"
                  >
                    <span
                      className={cn(
                        "flex h-8 w-16 items-center justify-center rounded-full",
                        "group-aria-[current=page]:bg-orange-light",
                      )}
                    >
                      <Icon name={tab.icon} />
                    </span>
                    {t(`tabs.${tab.label}`)}
                  </NavLink>
                ))}
              </div>
            ))}
          </nav>
        )}
      </div>
    </TitleSlot>
  );
}
