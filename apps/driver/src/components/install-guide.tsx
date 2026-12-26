import { useState } from "react";
import { useTranslations } from "use-intl";
import { Button } from "@fastgo/ui";
import { isInstalledApp } from "@/lib/installed";
import { phonePlatform } from "@/lib/platform";
import { DarkFrame } from "@/screens/dark-frame";

const STEPS = ["share", "home", "add"] as const;

/** "Continuer sans installer" was pressed: not asked again until the app is loaded again. */
let skipped = false;

/**
 * ZC2 (mockup IP01): an iPhone keeps the storage of a home-screen app apart from Safari's, so a driver who registers in Safari would
 * have to register again. In Safari on an iPhone the steps come before the number. `due` is false everywhere else.
 */
export function useInstallGuide(): { due: boolean; skip(): void } {
  const [due, setDue] = useState(() => !skipped && phonePlatform() === "ios" && !isInstalledApp());
  return {
    due,
    skip: () => {
      skipped = true;
      setDue(false);
    },
  };
}

export function InstallGuide({ onSkip }: { onSkip: () => void }) {
  const t = useTranslations("driverApp.install");
  const steps = useTranslations("install");
  return (
    <DarkFrame>
      <div className="flex flex-1 flex-col gap-4">
        <h1 className="text-xl font-semibold">{t("title")}</h1>
        <p className="text-on-inverse-muted">{t("body")}</p>
        <ol className="flex flex-col gap-4">
          {STEPS.map((step, index) => (
            <li key={step} className="flex items-start gap-3">
              <span
                aria-hidden="true"
                className="flex size-8 flex-none items-center justify-center rounded-full bg-surface font-semibold text-ink"
              >
                {index + 1}
              </span>
              <span className="flex flex-col">
                <span className="font-semibold">{steps(`iphone.${step}`)}</span>
                <span className="text-sm text-on-inverse-muted">{steps(`iphone.${step}Hint`)}</span>
              </span>
            </li>
          ))}
        </ol>
        <Button variant="secondary" size="lg" className="mt-auto" onClick={onSkip}>
          {steps("continue")}
        </Button>
      </div>
    </DarkFrame>
  );
}
