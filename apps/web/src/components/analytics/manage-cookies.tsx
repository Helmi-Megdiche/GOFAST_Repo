"use client";

import { useTranslations } from "next-intl";
import { reopenBanner } from "@/lib/analytics/consent";
import { ANALYTICS_ON } from "@/lib/analytics/matomo";

/** FE-09: footer button that shows the cookie banner again. Nothing when the analytics flag is off. */
export function ManageCookies() {
  const t = useTranslations("cookies");
  if (!ANALYTICS_ON) return null;
  return (
    <button
      type="button"
      id="manage-cookies"
      onClick={reopenBanner}
      className="cursor-pointer text-start text-on-inverse-muted hover:underline"
    >
      {t("manage")}
    </button>
  );
}
