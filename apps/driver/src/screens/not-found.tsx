import { Link } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Logo } from "@fastgo/ui";

export function NotFoundScreen() {
  const t = useTranslations("driverApp");
  const locale = useLocale();
  return (
    <main
      id="main"
      className="mx-auto flex min-h-dvh w-full max-w-xl flex-col items-center justify-center gap-4 bg-page px-6 pt-[var(--inset-top)] pb-[var(--inset-bottom)] text-center"
    >
      <Logo variant="on-light" alt={t("logoAlt")} className="mb-4 h-9" />
      <h1 className="font-display text-xl font-semibold">{t("notFound.title")}</h1>
      <p className="text-muted">{t("notFound.body")}</p>
      <Link
        to={`/${locale}`}
        className="inline-flex h-12 items-center justify-center rounded-lg bg-orange px-6 font-semibold text-navy-deep no-underline"
      >
        {t("notFound.home")}
      </Link>
    </main>
  );
}
