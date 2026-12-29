"use client";

import { useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { formatDateParts, type Locale } from "@fastgo/i18n";
import {
  Badge,
  Button,
  Card,
  Field,
  Ltr,
  Select,
  Table,
  TBody,
  Td,
  Th,
  THead,
  Tr,
} from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import type { ListAnswer } from "@/lib/answers";
import { dateOnlyToInstant, todayTunis } from "@/lib/dates";
import {
  fetchHours,
  fetchShifts,
  fetchStaffFile,
  removeShift,
  type StaffHoursRow,
  type StaffShift,
} from "@/lib/staff";
import { monthBounds, monthChoices, openBefore, tunisDay } from "@/lib/tunis-time";
import { ConfirmDialog } from "../confirm-dialog";
import { Notice } from "../fleet/parts";
import { DateOnly, DateTime, Name } from "../format";
import { MoreFooter, usePagedList } from "../list";
import { HIDE_EMPTY, LINK } from "../merchants/shared";
import { Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useSession } from "../session";
import { Hours, useHrWrite, type Person } from "./shared";
import { AddShift, EndShift, When } from "./shift-dialogs";

/**
 * A26, tab Pointage: the clockings still open from before the month, if any, then the hours of each person in a month of Africa/Tunis, then
 * its clockings. The month and one person's id are in the
 * address, never a name. RH adds, ends and removes; a closed clocking is not edited.
 */
export function ClockingTab({
  writes,
  month,
  person,
  onMonth,
  onPerson,
  adding,
  onCloseAdd,
}: {
  writes: boolean;
  month: string;
  person: string | null;
  onMonth: (month: string) => void;
  onPerson: (id: string | null) => void;
  adding: boolean;
  onCloseAdd: () => void;
}) {
  const t = useTranslations("backoffice.hr");
  const locale = useLocale() as Locale;
  const bounds = monthBounds(month);
  const hours = useRead((client) => fetchHours(client, bounds), `hr:hours ${month}`);
  const query = { ...bounds, ...(person ? { staff_file_id: person } : {}) };
  const shifts = useRead(
    (client) => fetchShifts(client, query),
    `hr:shifts ${month} ${person ?? ""}`,
  );
  // A forgotten end would otherwise be seen only by going back to its month.
  const openQuery = {
    ...openBefore(month),
    open: true,
    ...(person ? { staff_file_id: person } : {}),
  };
  const earlier = useRead(
    (client) => fetchShifts(client, openQuery),
    `hr:open-before ${month} ${person ?? ""}`,
  );
  const [said, setSaid] = useState({ text: "", seq: 0 });
  const changed = (text: string | null) => {
    if (text) setSaid((s) => ({ text, seq: s.seq + 1 }));
    hours.reload();
    shifts.reload();
    earlier.reload();
  };
  const carried =
    (hours.answer?.status === "ok"
      ? hours.answer.items.find((row) => row.staff.id === person)?.staff.name
      : undefined) ??
    (shifts.answer?.status === "ok" && person
      ? shifts.answer.items.find((shift) => shift.staff.id === person)?.staff.name
      : undefined);
  // With no clocking that month the hours do not name the person: their file does (read, so written in the audit log). Never in the address.
  const { client } = useSession();
  const [fromFile, setFromFile] = useState<Person | null>(null);
  const unnamed =
    person !== null &&
    !carried &&
    hours.answer !== null &&
    shifts.answer !== null &&
    fromFile?.id !== person;
  useEffect(() => {
    if (!unnamed) return;
    let live = true;
    void fetchStaffFile(client, person).then((read) => {
      if (live && read.status === "ok") setFromFile({ id: person, name: read.item.full_name });
    });
    return () => {
      live = false;
    };
  }, [client, person, unnamed]);
  const name = carried ?? (fromFile?.id === person ? fromFile?.name : undefined);
  const monthName = (value: string) =>
    formatDateParts(dateOnlyToInstant(`${value}-01`), locale, "month")
      .map((part) => part.text)
      .join("");

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <Field label={t("clocking.month")} className="w-full max-w-60">
        <Select value={month} onChange={(e) => onMonth(e.target.value)}>
          {monthChoices(month, todayTunis()).map((value) => (
            <option key={value} value={value}>
              {monthName(value)}
            </option>
          ))}
        </Select>
      </Field>
      <Notice text={said.text} seq={said.seq} />

      {earlier.answer === null ||
      (earlier.answer.status === "ok" && earlier.answer.items.length === 0) ? null : (
        <Card flush as="section" aria-labelledby="open-before-title" className="flex flex-col">
          <h2 id="open-before-title" className="px-5 pt-4 pb-2 text-h4">
            {t("clocking.leftOpenTitle")}
          </h2>
          {earlier.answer.status !== "ok" ? (
            <div className="px-5 pb-4">
              <ReadError message={t("error")} retry={t("retry")} onRetry={earlier.reload} />
            </div>
          ) : (
            <ShiftList
              answer={earlier.answer}
              query={openQuery}
              label={t("clocking.leftOpenTitle")}
              writes={writes}
              showPerson={!person}
              onChanged={changed}
            />
          )}
        </Card>
      )}

      <Card flush as="section" aria-labelledby="hours-title" className="flex flex-col">
        <h2 id="hours-title" className="px-5 pt-4 pb-2 text-h4">
          {t("clocking.hoursTitle")}
        </h2>
        {hours.answer === null ? (
          <div className="px-5 pb-4">
            <Loading>{t("loading")}</Loading>
          </div>
        ) : hours.answer.status !== "ok" ? (
          <div className="px-5 pb-4">
            <ReadError message={t("error")} retry={t("retry")} onRetry={hours.reload} />
          </div>
        ) : (
          <HoursTable rows={hours.answer.items} person={person} onPerson={onPerson} />
        )}
      </Card>

      <Card flush as="section" aria-labelledby="shifts-title" className="flex flex-col">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-5 pt-4 pb-2">
          <h2 id="shifts-title" className="text-h4">
            {!person
              ? t("clocking.listTitle")
              : name
                ? t.rich("clocking.listTitleOf", { name: () => <Name>{name}</Name> })
                : t("clocking.listTitleOne")}
          </h2>
          {person ? (
            <Button size="sm" variant="secondary" onClick={() => onPerson(null)}>
              {t("clocking.everyone")}
            </Button>
          ) : null}
        </div>
        {shifts.answer === null ? (
          <div className="px-5 pb-4">
            <Loading>{t("loading")}</Loading>
          </div>
        ) : shifts.answer.status !== "ok" ? (
          <div className="px-5 pb-4">
            <ReadError message={t("error")} retry={t("retry")} onRetry={shifts.reload} />
          </div>
        ) : (
          <ShiftList
            answer={shifts.answer}
            query={query}
            label={t("clocking.listTitle")}
            writes={writes}
            showPerson={!person}
            onChanged={changed}
          />
        )}
      </Card>
      {adding ? (
        <AddShift
          person={person && name ? { id: person, name } : null}
          onClose={(stale) => {
            onCloseAdd();
            if (stale) changed(null);
          }}
          onAdded={() => {
            onCloseAdd();
            changed(t("clocking.added"));
          }}
        />
      ) : null}
    </div>
  );
}

function HoursTable({
  rows,
  person,
  onPerson,
}: {
  rows: StaffHoursRow[];
  person: string | null;
  onPerson: (id: string | null) => void;
}) {
  const t = useTranslations("backoffice.hr.clocking");
  if (rows.length === 0) return <p className="px-5 pb-4 text-muted">{t("hoursEmpty")}</p>;
  return (
    <Table label={t("hoursTitle")} caption={t("hoursTitle")} stacked>
      <THead>
        <Tr>
          <Th>{t("hoursColumns.name")}</Th>
          <Th alignEnd>{t("hoursColumns.days")}</Th>
          <Th alignEnd>{t("hoursColumns.hours")}</Th>
          <Th>{t("hoursColumns.open")}</Th>
        </Tr>
      </THead>
      <TBody>
        {rows.map((row) => (
          <Tr key={row.staff.id} tone={row.staff.id === person ? "highlight" : "default"}>
            <Td label={t("hoursColumns.name")}>
              <button
                type="button"
                className={`cursor-pointer ${LINK}`}
                aria-pressed={row.staff.id === person}
                aria-label={t("showOf", { name: row.staff.name })}
                onClick={() => onPerson(row.staff.id)}
              >
                <Name>{row.staff.name}</Name>
              </button>
            </Td>
            <Td label={t("hoursColumns.days")} alignEnd>
              <Ltr>{row.days}</Ltr>
            </Td>
            <Td label={t("hoursColumns.hours")} alignEnd>
              <Hours minutes={row.minutes} />
            </Td>
            {/* No label on an empty cell: it then takes no line on a phone. */}
            <Td label={row.open > 0 ? t("hoursColumns.open") : undefined} className={HIDE_EMPTY}>
              {row.open > 0 ? <Badge tone="warning">{t("stillAtWork")}</Badge> : null}
            </Td>
          </Tr>
        ))}
      </TBody>
    </Table>
  );
}

function ShiftList({
  answer,
  query,
  label,
  writes,
  showPerson,
  onChanged,
}: {
  answer: Extract<ListAnswer<StaffShift>, { status: "ok" }>;
  query: Parameters<typeof fetchShifts>[1];
  label: string;
  writes: boolean;
  showPerson: boolean;
  onChanged: (said: string | null) => void;
}) {
  const t = useTranslations("backoffice.hr.clocking");
  const paged = usePagedList<StaffShift>(answer, (client, cursor) =>
    fetchShifts(client, query, cursor),
  );
  const [ending, setEnding] = useState<StaffShift | null>(null);
  const [removing, setRemoving] = useState<StaffShift | null>(null);
  return (
    <>
      {paged.items.length === 0 ? (
        <p className="px-5 pb-4 text-muted">{t("empty")}</p>
      ) : (
        <Table label={label} caption={label} stacked>
          <THead>
            <Tr>
              {showPerson ? <Th>{t("columns.person")}</Th> : null}
              <Th>{t("columns.day")}</Th>
              <Th>{t("columns.start")}</Th>
              <Th>{t("columns.end")}</Th>
              <Th alignEnd>{t("columns.duration")}</Th>
              {writes ? (
                <Th>
                  <span className="sr-only">{t("columns.actions")}</span>
                </Th>
              ) : null}
            </Tr>
          </THead>
          <TBody>
            {paged.items.map((shift) => (
              <Tr key={shift.id}>
                {showPerson ? (
                  <Td label={t("columns.person")}>
                    <Link href={`/rh/${shift.staff.id}`} className={LINK}>
                      <Name>{shift.staff.name}</Name>
                    </Link>
                  </Td>
                ) : null}
                <Td label={t("columns.day")} className="whitespace-nowrap">
                  <DateOnly value={shift.work_day} style="mediumDate" />
                </Td>
                <Td label={t("columns.start")}>
                  <DateTime value={shift.started_at} style="time" />
                </Td>
                <Td label={t("columns.end")}>
                  {shift.ended_at === null ? (
                    <Badge tone="warning">{t("stillAtWork")}</Badge>
                  ) : (
                    <When
                      value={shift.ended_at}
                      withDay={tunisDay(shift.ended_at) !== shift.work_day}
                    />
                  )}
                </Td>
                <Td label={t("columns.duration")} alignEnd>
                  {shift.minutes === null ? (
                    <span className="text-muted" aria-hidden="true">
                      –
                    </span>
                  ) : (
                    <Hours minutes={shift.minutes} />
                  )}
                </Td>
                {writes ? (
                  <Td alignEnd>
                    <span className="flex flex-wrap justify-end gap-2">
                      {shift.ended_at === null ? (
                        <Button
                          size="sm"
                          variant="secondary"
                          aria-label={t("endOf", { name: shift.staff.name })}
                          onClick={() => setEnding(shift)}
                        >
                          {t("end")}
                        </Button>
                      ) : null}
                      <Button
                        size="sm"
                        variant="danger"
                        aria-label={t("removeOf", { name: shift.staff.name })}
                        onClick={() => setRemoving(shift)}
                      >
                        {t("remove")}
                      </Button>
                    </span>
                  </Td>
                ) : null}
              </Tr>
            ))}
          </TBody>
        </Table>
      )}
      <MoreFooter
        count={paged.items.length}
        hasMore={paged.hasMore}
        busy={paged.busy}
        failed={paged.failed}
        onMore={() => void paged.more()}
      />
      {ending ? (
        <EndShift
          shift={ending}
          onClose={(stale) => {
            setEnding(null);
            if (stale) onChanged(null);
          }}
          onEnded={() => {
            setEnding(null);
            onChanged(t("ended"));
          }}
        />
      ) : null}
      {removing ? (
        <RemoveShift
          shift={removing}
          onClose={(stale) => {
            setRemoving(null);
            if (stale) onChanged(null);
          }}
          onRemoved={() => {
            setRemoving(null);
            onChanged(t("removed"));
          }}
        />
      ) : null}
    </>
  );
}

function RemoveShift({
  shift,
  onClose,
  onRemoved,
}: {
  shift: StaffShift;
  onClose: (stale: boolean) => void;
  onRemoved: () => void;
}) {
  const t = useTranslations("backoffice.hr.clocking");
  const failures = useTranslations("backoffice.hr.failures");
  const write = useHrWrite();
  const person: Person = shift.staff;
  return (
    <ConfirmDialog
      destructive
      open
      title={t("removeTitle")}
      confirm={t("removeConfirm")}
      cancel={t("back")}
      sending={t("removeConfirm")}
      busy={write.busy}
      error={write.problem ? failures(write.problem) : null}
      onConfirm={() =>
        void write
          .run((client) => removeShift(client, shift.id))
          .then((done) => done && onRemoved())
      }
      onClose={() => onClose(write.stale.current)}
    >
      <p className="font-semibold text-ink">
        <Name>{person.name}</Name> · <DateOnly value={shift.work_day} style="mediumDate" /> ·{" "}
        <DateTime value={shift.started_at} style="time" />
      </p>
      <p>{t("removeText")}</p>
    </ConfirmDialog>
  );
}
