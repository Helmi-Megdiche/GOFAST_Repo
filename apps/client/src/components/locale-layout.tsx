import { useLayoutEffect } from "react";
import { Outlet, useParams } from "react-router";
import { IntlProvider } from "use-intl";
import { isLocale, localeDir, type Locale } from "@fastgo/i18n";
import { messages } from "@fastgo/i18n/client";
import { AnswerLost } from "@/components/answer-lost";
import { readStoredLocale } from "~/lib/locale";
import { NotFoundScreen } from "~/screens/not-found";
import { PushBridge } from "./push-bridge";
import { SkipLink } from "./skip-link";
import { Splash } from "./splash";

/** The one place that sets <html lang dir> and the intl context, for the app's screens and the website's. */
export function LocaleLayout({ ready }: { ready: boolean }) {
  const { locale: param } = useParams();
  const known = isLocale(param);
  const locale: Locale = known ? param : readStoredLocale();

  useLayoutEffect(() => {
    document.documentElement.lang = locale;
    document.documentElement.dir = localeDir(locale);
  }, [locale]);

  return (
    <IntlProvider locale={locale} messages={messages[locale]} timeZone="Africa/Tunis">
      {ready ? (
        <>
          <SkipLink />
          <PushBridge />
          {known ? <Outlet /> : <NotFoundScreen />}
        </>
      ) : (
        <Splash />
      )}
      <AnswerLost />
    </IntlProvider>
  );
}
