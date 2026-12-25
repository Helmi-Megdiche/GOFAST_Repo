import { useLocation, useNavigate } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { localeDir, switcherOrder } from "@fastgo/i18n";
import { Button, cn } from "@fastgo/ui";
import { Heading } from "~/components/heading";
import { UNDER_CLOCK } from "~/components/screen-header";
import { setWelcomed, withLocale, writeStoredLocale } from "~/lib/locale";
import { useStatusBarOnNavy } from "~/lib/status-bar";

/** AC02, at the first launch. */
export function WelcomeScreen() {
  const t = useTranslations("clientApp.welcome");
  const languages = useTranslations("profile.language");
  const current = useLocale();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  useStatusBarOnNavy();

  const leave = (path: string) => {
    setWelcomed();
    // Replaced: Back never returns here.
    void navigate(`/${current}${path}`, { replace: true });
  };

  return (
    <main
      id="main"
      className={cn(
        "mx-auto flex min-h-dvh w-full max-w-xl flex-col justify-end gap-5 bg-inverse px-6 pt-[calc(1.5rem+var(--inset-top))] pb-[calc(1rem+var(--inset-bottom))] text-on-inverse",
        UNDER_CLOCK,
      )}
    >
      <div aria-hidden="true" className="flex w-16 flex-col items-center gap-1.5">
        <span className="h-1 w-full rounded-full bg-orange" />
        <span className="ms-4 h-1 w-10 rounded-full bg-white" />
        <span className="me-3 h-1 w-12 rounded-full bg-info" />
      </div>
      <Heading className="text-d2">{t("title")}</Heading>
      <p className="text-on-inverse-muted">{t("text")}</p>
      <Button size="lg" fullWidth onClick={() => leave("/connexion")}>
        {t("start")}
      </Button>
      <Button size="lg" fullWidth variant="inverse" onClick={() => leave("")}>
        {t("browse")}
      </Button>
      <div role="group" aria-label={languages("title")} className="flex justify-center gap-2 pt-2">
        {switcherOrder.map((locale) => (
          <button
            key={locale}
            type="button"
            lang={locale}
            dir={localeDir(locale)}
            aria-pressed={locale === current}
            onClick={() => {
              writeStoredLocale(locale);
              void navigate(withLocale(pathname, locale), { replace: true });
            }}
            className={cn(
              "h-12 min-w-12 cursor-pointer px-3 text-sm font-semibold",
              locale === current && "underline decoration-orange decoration-2 underline-offset-8",
            )}
          >
            {languages(`names.${locale}`)}
          </button>
        ))}
      </div>
    </main>
  );
}
