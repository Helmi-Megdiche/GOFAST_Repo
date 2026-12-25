import { useLocale, useTranslations } from "use-intl";
import { Button, cn, Logo } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { Heading } from "~/components/heading";
import { UNDER_CLOCK } from "~/components/screen-header";

export function NotFoundScreen() {
  const t = useTranslations("driverApp");
  const locale = useLocale();
  return (
    <main
      key={locale}
      id="main"
      className={cn(
        "mx-auto flex min-h-dvh w-full max-w-xl flex-col items-center justify-center gap-4 bg-page px-6 pt-[var(--inset-top)] pb-[var(--inset-bottom)] text-center",
        UNDER_CLOCK,
      )}
    >
      <Logo variant="on-light" alt={t("logoAlt")} className="mb-4 h-9 max-w-full" />
      <Heading className="font-display text-xl font-semibold">{t("notFound.title")}</Heading>
      <p className="text-muted">{t("notFound.body")}</p>
      <Button as={Link} href="/" size="lg">
        {t("notFound.home")}
      </Button>
    </main>
  );
}
