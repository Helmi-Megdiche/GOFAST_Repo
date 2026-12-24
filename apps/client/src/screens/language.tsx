import { useState } from "react";
import { useNavigate } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { localeDir, switcherOrder, type Locale } from "@fastgo/i18n";
import { Button, RadioCard } from "@fastgo/ui";
import { profilePort } from "@/lib/data";
import { FOOTER, SCREEN, ScreenHeader } from "~/components/screen-header";
import { writeStoredLocale } from "~/lib/locale";

/** AC23: the language of the app, saved on the account too when signed in (R902), as on the website. */
export function LanguageScreen() {
  const t = useTranslations();
  const current = useLocale();
  const navigate = useNavigate();
  const [selected, setSelected] = useState<Locale>(current);

  function save() {
    writeStoredLocale(selected);
    void profilePort().saveLocaleIfSignedIn(selected);
    void navigate(`/${selected}/compte`, { replace: true });
  }

  return (
    <div className={SCREEN}>
      <ScreenHeader title={t("profile.language.title")} />
      <main id="main" className="flex flex-1 flex-col gap-3 px-4 py-4">
        <p className="text-muted">{t("clientApp.language.intro")}</p>
        <fieldset className="flex flex-col gap-3 border-0 p-0">
          <legend className="sr-only">{t("profile.language.title")}</legend>
          {switcherOrder.map((code) => (
            <div key={code} dir={localeDir(code)}>
              <RadioCard
                name="locale"
                value={code}
                checked={selected === code}
                onChange={() => setSelected(code)}
                title={<span lang={code}>{t(`profile.language.names.${code}`)}</span>}
                className="min-h-14 items-center"
              />
            </div>
          ))}
        </fieldset>
        <p className="text-xs text-muted">{t("driverApp.language.rtlHint")}</p>
      </main>
      <div className={`${FOOTER} border-t border-line`}>
        <Button size="lg" fullWidth onClick={save}>
          {t("driverApp.language.save")}
        </Button>
      </div>
    </div>
  );
}
