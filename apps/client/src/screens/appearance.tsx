import { useTranslations } from "use-intl";
import { chooseTheme, RadioCard, THEME_CHOICES, useTheme } from "@fastgo/ui";
import { SCREEN, ScreenHeader } from "~/components/screen-header";

/** AC22 (ESP-07): applied and kept at the tap, as the mockup has no save button. */
export function AppearanceScreen() {
  const t = useTranslations("theme");
  const { choice } = useTheme();
  // Only "automatic" needs a word (AC22); the driver app's line under "dark" is about driving.
  const details = { auto: t("autoPhone"), light: undefined, dark: undefined };
  return (
    <div className={SCREEN}>
      <ScreenHeader title={t("title")} />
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
              className="min-h-14 items-center"
            />
          ))}
        </fieldset>
      </main>
    </div>
  );
}
