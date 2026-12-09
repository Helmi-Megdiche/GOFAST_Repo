import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "use-intl";
import { Alert, Button, Icon } from "@fastgo/ui";
import { useSession } from "@/components/require-session";
import { dutyPort, type DutyState } from "@/lib/data";

/** AL03 (LIV-02), the Missions tab: greeting, duty state, the switch. No location and no permission prompt in D0. */
export function HomeScreen() {
  const t = useTranslations("driverApp");
  const { driverId, firstName } = useSession();
  const [duty, setDuty] = useState<DutyState | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let current = true;
    dutyPort()
      .get(driverId)
      .then((state) => {
        if (current) setDuty(state);
      })
      .catch(() => {
        if (current) setFailed(true);
      });
    return () => {
      current = false;
    };
  }, [driverId]);

  const toggle = useCallback(async () => {
    if (duty === null) return;
    setBusy(true);
    setFailed(false);
    try {
      setDuty(await dutyPort().set(driverId, !duty.onDuty));
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }, [duty, driverId]);

  const onDuty = duty?.onDuty === true;

  return (
    <div className="flex flex-1 flex-col">
      <h1 className="bg-surface px-4 py-4 text-xl font-semibold">
        {t("home.greeting", { name: firstName })}
      </h1>
      <section
        aria-busy={duty === null && !failed}
        className="flex flex-1 flex-col items-center justify-center gap-4 px-4 py-8 text-center"
      >
        {duty === null ? (
          failed ? (
            <Alert tone="error" className="w-full text-start">
              {t("genericError")}
            </Alert>
          ) : (
            <p role="status" className="text-muted">
              {t("loading")}
            </p>
          )
        ) : (
          <>
            <span className="flex size-24 items-center justify-center rounded-full bg-fill">
              <Icon name="bike" size="xl" />
            </span>
            <h2 className="font-display text-xl font-semibold">
              {onDuty ? t("home.onTitle") : t("home.offTitle")}
            </h2>
            <p className="text-muted">{onDuty ? t("home.onBody") : t("home.offBody")}</p>
            {onDuty ? (
              <p className="w-full rounded-lg bg-surface px-4 py-3 text-sm text-muted">
                {t("home.missionsSoon")}
              </p>
            ) : null}
            {failed ? (
              <Alert tone="error" className="w-full text-start">
                {t("genericError")}
              </Alert>
            ) : null}
          </>
        )}
      </section>
      <div className="flex-none border-t border-line bg-surface px-4 pt-3 pb-4">
        <Button
          size="lg"
          fullWidth
          variant={onDuty ? "secondary" : "primary"}
          disabled={duty === null || busy}
          onClick={() => void toggle()}
        >
          {onDuty ? t("home.goOff") : t("home.goOn")}
        </Button>
      </div>
    </div>
  );
}
