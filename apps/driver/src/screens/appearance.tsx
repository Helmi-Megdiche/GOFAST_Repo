import { Link, useLocation } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { chooseTheme, Icon, RadioCard, THEME_CHOICES, useTheme } from "@fastgo/ui";

/** AL21 (ESP-07): light, dark, or what the phone says. Applied and kept at the tap: the mockup has no save button. */
export function AppearanceScreen() {
  const t = useTranslations("theme");
  const locale = useLocale();
  const { choice } = useTheme();
  const state = useLocation().state as { from?: string } | null;
  const from =
    typeof state?.from === "string" && state.from.startsWith(`/${locale}/`)
      ? state.from
      : `/${locale}`;
  const details = { auto: t("autoPhone"), light: undefined, dark: t("darkNight") };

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
      <main id="main" className="flex flex-1 flex-col px-4 py-4">
        <fieldset className="flex flex-col gap-3 border-0 p-0">
          <legend className="sr-only">{t("title")}</legend>
          {THEME_CHOICES.map((value) => (
            <RadioCard
              key={value}
              name="theme"
              value={value}
              checked={choice === value}
              onChange={() => chooseTheme(value)}
              title={t(value)}
              description={details[value]}
            />
          ))}
        </fieldset>
      </main>
    </div>
  );
}
