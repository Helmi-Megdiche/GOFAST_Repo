import type { ReactNode } from "react";
import { useLocale, useTranslations } from "use-intl";
import { Link, useLocation } from "react-router";
import { Logo } from "@fastgo/ui";

/**
 * The navy full-height chrome of AL01 and its unknown-device twin: language link, logo, content. `back` takes the place of the language
 * link (the PIN steps of the first launch: leaving them for another screen would forget what was typed).
 */
export function DarkFrame({ children, back }: { children: ReactNode; back?: ReactNode }) {
  const t = useTranslations("driverApp");
  const locale = useLocale();
  const { pathname, search } = useLocation();
  return (
    <main
      id="main"
      data-inverse
      className="mx-auto flex min-h-dvh w-full max-w-xl flex-col gap-5 bg-inverse px-6 pt-[calc(1rem+var(--inset-top))] pb-[calc(1.5rem+var(--inset-bottom))] text-on-inverse"
    >
      {back ?? (
        <Link
          to={`/${locale}/langue`}
          state={{ from: `${pathname}${search}` }}
          className="inline-flex h-11 items-center self-end rounded-sm px-2 text-sm font-medium text-on-inverse underline"
        >
          {t("language.title")}
        </Link>
      )}
      <Logo variant="on-dark" alt={t("logoAlt")} className="mx-auto mb-2 h-9" />
      {children}
    </main>
  );
}
