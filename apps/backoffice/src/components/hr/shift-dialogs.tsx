"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Field, Input } from "@fastgo/ui";
import { todayTunis } from "@/lib/dates";
import {
  createShift,
  endShift,
  shiftBody,
  shiftEnd,
  type ShiftForm,
  type StaffErrors,
  type StaffShift,
} from "@/lib/staff";
import { tunisDay } from "@/lib/tunis-time";
import { DateOnly, DateTime, Name } from "../format";
import { HrDialog, PersonSearch, useErrorOf, useHrWrite, type Person } from "./shared";

/** A time of Tunis, and its day when it is not the day of the clocking (a night shift). */
export function When({ value, withDay }: { value: string; withDay: boolean }) {
  return (
    <span className="inline-flex flex-col group-data-stacked/table:@max-[600px]:items-end">
      <DateTime value={value} style="time" />
      {withDay ? (
        <span className="text-2xs whitespace-nowrap text-muted">
          <DateOnly value={tunisDay(value)} style="mediumDate" />
        </span>
      ) : null}
    </span>
  );
}

export function AddShift({
  person: given,
  onClose,
  onAdded,
}: {
  person: Person | null;
  onClose: (stale: boolean) => void;
  onAdded: () => void;
}) {
  const t = useTranslations("backoffice.hr.clocking.form");
  const write = useHrWrite();
  const errorOf = useErrorOf(write.errors);
  const [person, setPerson] = useState<Person | null>(given);
  const [form, setForm] = useState<Omit<ShiftForm, "person">>(() => ({
    day: todayTunis(),
    start: "",
    endDay: "",
    end: "",
  }));
  const change = (next: Partial<typeof form>) => {
    setForm((f) => ({ ...f, ...next }));
    write.clear();
  };
  const submit = async (incomplete: StaffErrors) => {
    const made = shiftBody({ ...form, person: person?.id ?? null });
    if ("errors" in made || Object.keys(incomplete).length > 0) {
      write.setErrors({ ...("errors" in made ? made.errors : {}), ...incomplete });
      return;
    }
    if (await write.run((client) => createShift(client, made.body))) onAdded();
  };
  return (
    <HrDialog
      title={t("title")}
      submit={t("submit")}
      busy={write.busy}
      errors={write.errors}
      problem={write.problem}
      onSubmit={(incomplete) => void submit(incomplete)}
      onClose={() => onClose(write.stale.current)}
    >
      <PersonSearch
        person={person}
        error={errorOf("staff_file_id")}
        onChange={(next) => {
          setPerson(next);
          write.clear();
        }}
      />
      <div className="grid min-w-0 items-start gap-4 sm:grid-cols-2">
        <Field label={t("day")} error={errorOf("day")} required>
          <Input
            type="date"
            name="day"
            dir="ltr"
            max={todayTunis()}
            value={form.day}
            onChange={(e) => change({ day: e.target.value })}
          />
        </Field>
        <Field label={t("start")} hint={t("tunis")} error={errorOf("started_at")} required>
          <Input
            type="time"
            name="started_at"
            dir="ltr"
            value={form.start}
            onChange={(e) => change({ start: e.target.value })}
          />
        </Field>
        <Field label={t("endDay")} error={errorOf("end_day")}>
          <Input
            type="date"
            name="end_day"
            dir="ltr"
            max={todayTunis()}
            value={form.endDay || form.day}
            onChange={(e) => change({ endDay: e.target.value })}
          />
        </Field>
        <Field label={t("end")} hint={t("endHint")} error={errorOf("ended_at")}>
          <Input
            type="time"
            name="ended_at"
            dir="ltr"
            value={form.end}
            onChange={(e) => change({ end: e.target.value })}
          />
        </Field>
      </div>
    </HrDialog>
  );
}

/** "Fin de journée": the end of an open clocking, by default on its own day. */
export function EndShift({
  shift,
  onClose,
  onEnded,
}: {
  shift: StaffShift;
  onClose: (stale: boolean) => void;
  onEnded: () => void;
}) {
  const t = useTranslations("backoffice.hr.clocking.form");
  const write = useHrWrite();
  const errorOf = useErrorOf(write.errors);
  const [day, setDay] = useState(shift.work_day);
  const [time, setTime] = useState("");
  const submit = async (incomplete: StaffErrors) => {
    const made = shiftEnd(shift.started_at, day, time);
    if ("errors" in made || Object.keys(incomplete).length > 0) {
      write.setErrors({ ...("errors" in made ? made.errors : {}), ...incomplete });
      return;
    }
    if (await write.run((client) => endShift(client, shift.id, made.ended_at))) onEnded();
  };
  return (
    <HrDialog
      title={t("endTitle")}
      submit={t("submit")}
      busy={write.busy}
      errors={write.errors}
      problem={write.problem}
      onSubmit={(incomplete) => void submit(incomplete)}
      onClose={() => onClose(write.stale.current)}
    >
      <p className="font-semibold text-ink">
        {t.rich("since", {
          name: () => <Name>{shift.staff.name}</Name>,
          start: () => <DateTime value={shift.started_at} />,
        })}
      </p>
      <div className="grid min-w-0 items-start gap-4 sm:grid-cols-2">
        <Field label={t("endDay")} error={errorOf("end_day")} required>
          <Input
            type="date"
            name="end_day"
            dir="ltr"
            min={shift.work_day}
            max={todayTunis()}
            value={day}
            onChange={(e) => {
              setDay(e.target.value);
              write.clear();
            }}
          />
        </Field>
        <Field label={t("end")} hint={t("tunis")} error={errorOf("ended_at")} required>
          <Input
            type="time"
            name="ended_at"
            dir="ltr"
            value={time}
            onChange={(e) => {
              setTime(e.target.value);
              write.clear();
            }}
          />
        </Field>
      </div>
    </HrDialog>
  );
}
