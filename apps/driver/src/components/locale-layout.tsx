import { useLayoutEffect } from "react";
import { Outlet, useParams } from "react-router";
import { IntlProvider } from "use-intl";
import { isLocale, localeDir, type Locale } from "@fastgo/i18n";
import { messages } from "@fastgo/i18n/driver";
import { readStoredLocale } from "@/lib/locale";
import { NotFoundScreen } from "@/screens/not-found";
import { SkipLink } from "./skip-link";

/**
 * The one place that sets <html lang dir> (on every navigation) and the intl context.
 * An unknown first segment (/de/x, /profil) is a localized not-found screen in the last chosen language.
 */
export function LocaleLayout() {
  const { locale: param } = useParams();
  const known = isLocale(param);
  const locale: Locale = known ? param : readStoredLocale();

  useLayoutEffect(() => {
    document.documentElement.lang = locale;
    document.documentElement.dir = localeDir(locale);
  }, [locale]);

  return (
    <IntlProvider locale={locale} messages={messages[locale]} timeZone="Africa/Tunis">
      <SkipLink />
      {known ? <Outlet /> : <NotFoundScreen />}
    </IntlProvider>
  );
}
