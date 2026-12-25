"use client";

import { useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Alert, Button, Checkbox, Dialog, Field, Input } from "@fastgo/ui";
import { setWeeklyHours, zoneParts, type WeeklyHoursAnswer, type Zone } from "@/lib/drivers";
import {
  formFromShifts,
  hoursProblems,
  shiftsOf,
  type DayForm,
  type DriverPlanning,
  type HoursProblems,
  type WeeklyShift,
} from "@/lib/planning";
import { ConfirmDialog } from "../confirm-dialog";
import { useSession } from "../session";
import { useLeaveGuard } from "../zones/use-leave-guard";

type Outcome =
  Exclude<WeeklyHoursAnswer["status"], "ok" | "unauthorized" | "refused" | "accessClosed"> | "form";

/**
 * The weekly hours of a driver (LIV-11, Logistique and Admin): the whole week is sent. A lost answer keeps the form and says so (replay by
 * state: saving again is safe). Closing with changes asks first. Mounted only while open.
 */
export function HoursDialog({
  driverId,
  shifts,
  profileZones,
  zones,
  onSaved,
  onAccessClosed,
  onClose,
}: {
  driverId: string;
  shifts: WeeklyShift[];
  profileZones: string[];
  zones: Zone[];
  onSaved: (planning: DriverPlanning) => void;
  /** ZB3: the access was closed in the meantime, nothing was saved. */
  onAccessClosed: () => void;
  /** `stale`: an answer was lost, so the card may not show what the server holds. */
  onClose: (stale: boolean) => void;
}) {
  const t = useTranslations("backoffice.drivers.detail.planning.form");
  const weekdays = useTranslations("backoffice.rounds.recurring.days.long");
  const zoneText = useTranslations("backoffice.drivers.zone");
  const locale = useLocale() as Locale;
  const { client, reload } = useSession();
  // The week as it was when the dialog opened: a live re-read does not move what is being typed.
  const [opened] = useState(() => formFromShifts(shifts));
  const [form, setForm] = useState(opened);
  const [problems, setProblems] = useState<HoursProblems>({});
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [busy, setBusy] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const lost = useRef(false);
  const fields = useRef<HTMLDivElement>(null);
  const dirty = JSON.stringify(shiftsOf(form)) !== JSON.stringify(shiftsOf(opened));
  // #537: the browser's Back, held while the week has changes. Links and the sign-out button are out of reach behind the dialog.
  const back = useRef<(() => void) | null>(null);
  useLeaveGuard(
    dirty,
    (go) => {
      back.current = go;
      setLeaving(true);
    },
    () => {},
  );
  useEffect(() => {
    if (attempt > 0) fields.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [attempt]);

  const change = (weekday: number, next: Partial<DayForm>) => {
    setForm((f) => f.map((d) => (d.weekday === weekday ? { ...d, ...next } : d)));
    setProblems((p) => ({ ...p, [weekday]: undefined }));
    setOutcome(null);
  };
  const refuse = (found: HoursProblems) => {
    setProblems(found);
    setAttempt((n) => n + 1);
  };

  async function submit() {
    setOutcome(null);
    const found = hoursProblems(form);
    if (Object.keys(found).length > 0) return refuse(found);
    setProblems({});
    setBusy(true);
    const answer = await setWeeklyHours(client, driverId, shiftsOf(form));
    setBusy(false);
    switch (answer.status) {
      case "ok":
        return onSaved(answer.planning);
      case "unauthorized":
        return reload();
      case "accessClosed":
        return onAccessClosed();
      case "refused":
        return Object.keys(answer.days).length > 0 ? refuse(answer.days) : setOutcome("form");
      default:
        if (answer.status === "unsure") lost.current = true;
        setOutcome(answer.status);
    }
  }

  // The zones of the profile, and any zone a day still holds so that it can be unticked.
  const byId = new Map(zones.map((z) => [z.id, z]));
  const offered = (day: DayForm) => [...new Set([...profileZones, ...day.zones])];
  const zoneLabel = (id: string) => {
    const zone = byId.get(id);
    return zone
      ? zoneText(zone.active ? "label" : "labelInactive", zoneParts(zone, locale))
      : zoneText("unknown");
  };

  return (
    <>
      <Dialog
        open={!leaving}
        wide
        locked={busy}
        onClose={() => {
          // Closed because the confirmation took its place.
          if (leaving) return;
          if (dirty) setLeaving(true);
          else onClose(lost.current);
        }}
        title={t("title")}
        actions={
          <>
            <Button type="submit" variant="ghost" disabled={busy}>
              {t("cancel")}
            </Button>
            <Button onClick={() => void submit()} disabled={busy} aria-busy={busy}>
              {busy ? t("saving") : t("save")}
            </Button>
          </>
        }
      >
        <p>{t("hint")}</p>
        <div ref={fields} className="mt-4 flex flex-col gap-3 text-start text-ink">
          {profileZones.length === 0 ? <Alert tone="info">{t("noProfileZone")}</Alert> : null}
          <fieldset
            disabled={busy}
            className="-mx-1 flex max-h-[55vh] min-w-0 flex-col divide-y divide-row-line overflow-y-auto px-1"
          >
            {form.map((day) => {
              const problem = problems[day.weekday];
              return (
                <fieldset key={day.weekday} data-weekday={day.weekday} className="min-w-0 py-3">
                  <legend className="sr-only">{weekdays(String(day.weekday) as "1")}</legend>
                  <div className="grid items-start gap-3 sm:grid-cols-[7rem_17rem_1fr] sm:gap-4">
                    <div className="flex flex-wrap items-center justify-between gap-2 sm:flex-col sm:items-start">
                      <span aria-hidden="true" className="text-sm font-semibold">
                        {weekdays(String(day.weekday) as "1")}
                      </span>
                      <Checkbox
                        label={t("works")}
                        checked={day.works}
                        onChange={(e) => change(day.weekday, { works: e.target.checked })}
                      />
                    </div>
                    {day.works ? (
                      <>
                        <div className="grid grid-cols-2 items-start gap-3">
                          <Field
                            label={t("start")}
                            error={problem === "missing" && !day.start ? t("missing") : undefined}
                          >
                            <Input
                              type="time"
                              dir="ltr"
                              value={day.start}
                              onChange={(e) => change(day.weekday, { start: e.target.value })}
                            />
                          </Field>
                          <Field
                            label={t("end")}
                            error={
                              problem === "order"
                                ? t("order")
                                : problem === "missing" && day.start
                                  ? t("missing")
                                  : undefined
                            }
                          >
                            <Input
                              type="time"
                              dir="ltr"
                              value={day.end}
                              onChange={(e) => change(day.weekday, { end: e.target.value })}
                            />
                          </Field>
                        </div>
                        {offered(day).length > 0 ? (
                          <fieldset
                            className="flex min-w-0 flex-col gap-2"
                            aria-describedby={
                              problem === "zones" ? `zones-${day.weekday}-error` : undefined
                            }
                          >
                            <legend className="mb-1 text-xs font-medium">{t("zones")}</legend>
                            <div className="flex flex-col gap-2">
                              {offered(day).map((id) => (
                                <Checkbox
                                  key={id}
                                  label={zoneLabel(id)}
                                  aria-invalid={problem === "zones" ? true : undefined}
                                  checked={day.zones.includes(id)}
                                  onChange={(e) =>
                                    change(day.weekday, {
                                      zones: e.target.checked
                                        ? [...day.zones, id]
                                        : day.zones.filter((z) => z !== id),
                                    })
                                  }
                                />
                              ))}
                            </div>
                            {problem === "zones" ? (
                              <p
                                id={`zones-${day.weekday}-error`}
                                className="text-2xs font-medium text-danger"
                              >
                                {t("notADriverZone")}
                              </p>
                            ) : null}
                          </fieldset>
                        ) : null}
                      </>
                    ) : null}
                  </div>
                </fieldset>
              );
            })}
          </fieldset>
          {outcome ? <Alert tone="error">{t(`errors.${outcome}`)}</Alert> : null}
        </div>
      </Dialog>
      <ConfirmDialog
        open={leaving}
        title={t("leave.title")}
        confirm={t("leave.confirm")}
        cancel={t("leave.keep")}
        sending={t("leave.confirm")}
        busy={false}
        error={null}
        onConfirm={() => {
          back.current?.();
          onClose(lost.current);
        }}
        onClose={() => {
          back.current = null;
          setLeaving(false);
        }}
      >
        <p>{t("leave.text")}</p>
      </ConfirmDialog>
    </>
  );
}
