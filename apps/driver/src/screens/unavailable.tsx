import { useEffect, useRef, useState, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import type { Locale } from "@fastgo/i18n";
import { Alert, Button, Checkbox } from "@fastgo/ui";
import { BackHeader, CARD, Loaded } from "@/components/activity-parts";
import { useSession } from "@/components/require-session";
import { formatDay } from "@/lib/calendar";
import { activityPort, type ActivityRefusal, type Planning } from "@/lib/data";
import { markSaved, trackSave } from "@/lib/planning-saved";
import { useActivity } from "@/lib/use-activity";

/** `planning/indisponibilite` (LIV-11): the days of the 14 the driver cannot work. The whole list is sent. */
export function UnavailableScreen() {
  const t = useTranslations("driverApp.unavailable");
  const locale = useLocale();
  const { load, reload } = useActivity("unavailable", () => activityPort().planning());
  // The driver's own choices, once they touched a box. Kept here so that a refresh or a failure never loses them.
  const [picked, setPicked] = useState<ReadonlySet<string> | null>(null);
  const [failure, setFailure] = useState<ActivityRefusal | null>(null);
  const [sending, setSending] = useState(false);

  return (
    <div className="flex flex-1 flex-col">
      <BackHeader to={`/${locale}/planning`} busy={sending}>
        {t("title")}
      </BackHeader>
      <Loaded load={load} reload={reload}>
        {(planning) => (
          <Form
            planning={planning}
            picked={picked}
            setPicked={setPicked}
            failure={failure}
            setFailure={setFailure}
            sending={sending}
            setSending={setSending}
            reload={reload}
          />
        )}
      </Loaded>
    </div>
  );
}

function Form({
  planning,
  picked,
  setPicked,
  failure,
  setFailure,
  sending,
  setSending,
  reload,
}: {
  planning: Planning;
  picked: ReadonlySet<string> | null;
  setPicked: (days: ReadonlySet<string>) => void;
  failure: ActivityRefusal | null;
  setFailure: (reason: ActivityRefusal | null) => void;
  sending: boolean;
  setSending: (sending: boolean) => void;
  reload: () => Promise<void>;
}) {
  const t = useTranslations("driverApp.unavailable");
  const locale = useLocale() as Locale;
  const navigate = useNavigate();
  const { driverId } = useSession();
  // The phone's own Back can leave the screen while the answer is awaited: a late answer then moves nobody.
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);
  const chosen = picked ?? new Set(planning.days.filter((d) => d.unavailable).map((d) => d.day));

  async function save(event?: FormEvent) {
    event?.preventDefault();
    if (sending) return;
    setSending(true);
    setFailure(null);
    // Only the days still in the planning are sent: a day that rolled out of it is dropped.
    const days = planning.days.filter((d) => chosen.has(d.day)).map((d) => d.day);
    const result = await trackSave(
      activityPort()
        .setUnavailableDays(days)
        .catch(() => ({ ok: false, reason: "unavailable" }) as const),
    );
    if (!here.current) return;
    if (result.ok) {
      markSaved(driverId);
      const idx = (window.history.state as { idx?: number } | null)?.idx ?? 0;
      if (idx > 0) void navigate(-1);
      else void navigate(`/${locale}/planning`, { replace: true });
      return;
    }
    setPicked(chosen);
    setFailure(result.reason);
    setSending(false);
    // The day rolled over: read the days again; the choices still in range stay.
    if (result.reason === "outOfRange") await reload();
  }

  return (
    <form className="flex flex-col gap-4 px-4 py-4" onSubmit={(e) => void save(e)}>
      <p className="text-muted">{t("intro")}</p>
      <fieldset disabled={sending} className={`${CARD} m-0 divide-y divide-line p-0`}>
        <legend className="sr-only">{t("legend")}</legend>
        {planning.days.map((day) => (
          <Checkbox
            key={day.day}
            // The whole row is the label: a large target.
            className="[&_input]:size-6 [&_label]:min-h-14 [&_label]:cursor-pointer [&_label]:items-center [&_label]:px-4 [&_label]:text-base"
            label={formatDay(day.day, locale)}
            checked={chosen.has(day.day)}
            onChange={(event) => {
              const next = new Set(chosen);
              if (event.target.checked) next.add(day.day);
              else next.delete(day.day);
              setPicked(next);
            }}
          />
        ))}
      </fieldset>
      {failure === null ? null : (
        <div className="flex flex-col gap-2">
          <Alert tone="error" className="text-start">
            {failure === "offline"
              ? t("offline")
              : failure === "outOfRange"
                ? t("outOfRange")
                : t("error")}
          </Alert>
          <Button type="button" variant="secondary" disabled={sending} onClick={() => void save()}>
            {t("retry")}
          </Button>
        </div>
      )}
      <Button type="submit" size="lg" fullWidth disabled={sending}>
        {sending ? t("saving") : t("save")}
      </Button>
    </form>
  );
}
