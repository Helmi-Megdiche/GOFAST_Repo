"use client";

import { useEffect, useRef, useSyncExternalStore } from "react";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";
import { Button, Container } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { isBannerReopened, readConsent, subscribeConsent } from "@/lib/analytics/consent";
import {
  ANALYTICS_ON,
  resetTracked,
  setConsent,
  stopMatomo,
  trackPage,
} from "@/lib/analytics/matomo";

/** The server and the first client render know no choice yet: no banner, so no hydration mismatch. */
function useConsent() {
  return useSyncExternalStore(
    subscribeConsent,
    () => readConsent(),
    () => "unknown" as const,
  );
}

function useReopened() {
  return useSyncExternalStore(subscribeConsent, isBannerReopened, () => false);
}

/**
 * FE-09. Mounted in the site and order layouts only. Measures the page when the visitor has
 * accepted (page views and the order funnel), and shows the cookie banner until a choice is stored
 * or when the footer link reopens it. Renders nothing when the build flag is off.
 */
export function AnalyticsConsent() {
  if (!ANALYTICS_ON) return null;
  return <Active />;
}

function Active() {
  const t = useTranslations("cookies");
  const consent = useConsent();
  const reopened = useReopened();
  const pathname = usePathname();
  const region = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (consent !== "accepted") {
      resetTracked();
      stopMatomo();
      return;
    }
    trackPage(pathname);
  }, [consent, pathname]);

  // Only a click on "Gérer les cookies" moves the focus: the banner on a first visit never takes it.
  useEffect(() => {
    if (reopened) region.current?.focus();
  }, [reopened]);

  if (consent === "unknown" || (consent !== "none" && !reopened)) return null;

  function choose(accepted: boolean) {
    const wasReopened = reopened;
    setConsent(accepted);
    if (wasReopened) document.getElementById("manage-cookies")?.focus();
  }

  return (
    <div
      ref={region}
      role="region"
      aria-label={t("label")}
      tabIndex={-1}
      className="fixed inset-x-0 bottom-0 z-40 border-t border-line bg-surface py-4 shadow-card focus:outline-2 focus:outline-offset-2 focus:outline-orange-dark"
    >
      <Container className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-sm text-ink">
          {t("text")}{" "}
          <Link href="/legal/cookies" className="font-semibold underline">
            {t("more")}
          </Link>
        </p>
        <div className="flex gap-3">
          <Button variant="secondary" className="flex-1 sm:flex-none" onClick={() => choose(true)}>
            {t("accept")}
          </Button>
          <Button variant="secondary" className="flex-1 sm:flex-none" onClick={() => choose(false)}>
            {t("refuse")}
          </Button>
        </div>
      </Container>
    </div>
  );
}
