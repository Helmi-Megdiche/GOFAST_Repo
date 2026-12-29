"use client";

import { useTranslations } from "next-intl";
import { cn } from "@fastgo/ui";
import { reopenBanner } from "@/lib/analytics/consent";
import { ANALYTICS_ON } from "@/lib/analytics/matomo";

/** FE-09: footer button that shows the cookie banner again. Nothing when the analytics flag is off. */
export function ManageCookies({
  className = "text-on-inverse-muted hover:underline",
}: {
  className?: string;
}) {
  const t = useTranslations("cookies");
  if (!ANALYTICS_ON) return null;
  return (
    <button
      type="button"
      id="manage-cookies"
      onClick={reopenBanner}
      className={cn("cursor-pointer text-start", className)}
    >
      {t("manage")}
    </button>
  );
}
