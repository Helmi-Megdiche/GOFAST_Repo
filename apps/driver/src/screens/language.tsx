import { useState } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Button, Icon, RadioCard } from "@fastgo/ui";
import { localeDir, switcherOrder, type Locale } from "@fastgo/i18n";
import { withLocale, writeStoredLocale } from "@/lib/locale";

/** Where the person came from (profile or sign-in), kept in the router state: a path, never a PIN or a code. */
type FromState = { from?: string } | null;

/** AL22: the language choice. Reached from the profile and, before sign-in, from AL01. */
export function LanguageScreen() {
  const t = useTranslations("driverApp.language");
  const current = useLocale();
  const navigate = useNavigate();
  const location = useLocation();
  const [selected, setSelected] = useState<Locale>(current);
  const state = location.state as FromState;
  const from =
    typeof state?.from === "string" && state.from.startsWith(`/${current}/`)
      ? state.from
      : `/${current}`;

  return (
    <div className="mx-auto flex min-h-dvh w-full max-w-xl flex-col bg-surface pt-[var(--inset-top)]">
      <header className="flex min-h-16 items-center gap-2 px-2">
        <Link
          to={from}
          aria-label={t("back")}
          className="inline-flex size-12 items-center justify-center rounded-full text-ink"
        >
          <Icon name="al" />
        </Link>
        <h1 className="text-xl font-semibold">{t("title")}</h1>
      </header>
      <main id="main" className="flex flex-1 flex-col gap-3 px-4 py-4">
        <p className="text-muted">{t("intro")}</p>
        <fieldset className="flex flex-col gap-3 border-0 p-0">
          <legend className="sr-only">{t("title")}</legend>
          {switcherOrder.map((code) => (
            <div key={code} dir={localeDir(code)}>
              <RadioCard
                name="locale"
                value={code}
                checked={selected === code}
                onChange={() => setSelected(code)}
                title={<span lang={code}>{t(`options.${code}`)}</span>}
              />
            </div>
          ))}
        </fieldset>
        <p className="text-xs text-muted">{t("rtlHint")}</p>
      </main>
      <footer className="flex-none border-t border-line px-4 pt-3 pb-[calc(1rem+var(--inset-bottom))]">
        <Button
          size="lg"
          fullWidth
          onClick={() => {
            writeStoredLocale(selected);
            navigate(withLocale(from, selected));
          }}
        >
          {t("save")}
        </Button>
      </footer>
    </div>
  );
}
