"use client";

import { useSyncExternalStore } from "react";
import { useTranslations } from "next-intl";
import { Card } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { installEnv, isInstalledApp, STANDALONE_QUERY } from "@/lib/pwa/standalone";

function subscribe(onChange: () => void) {
  const query = window.matchMedia?.(STANDALONE_QUERY);
  query?.addEventListener?.("change", onChange);
  return () => query?.removeEventListener?.("change", onChange);
}

const shouldShow = () => !isInstalledApp(installEnv(window));

/**
 * C01 part G (FE-13): invites to add GOFAST to the home screen. Hidden inside the installed app.
 * It renders nothing on the server and on the first client render (the server snapshot is false),
 * then decides after mount, so the installed app never flashes the banner. It reads no data.
 */
export function InstallBanner() {
  const t = useTranslations("account.home");
  const show = useSyncExternalStore(subscribe, shouldShow, () => false);
  if (!show) return null;

  // The named region exists only while the banner does: no empty landmark inside the installed app.
  return (
    <section data-slot="installBanner" aria-label={t("slots.installBanner")}>
      <Card as="div" className="flex flex-col gap-1">
        <h3 className="text-h4">{t("install.title")}</h3>
        <p className="text-sm text-muted">{t("install.text")}</p>
        <Link href="/installer" className="py-1 text-sm font-semibold text-orange-dark">
          {t("install.link")}
        </Link>
      </Card>
    </section>
  );
}
