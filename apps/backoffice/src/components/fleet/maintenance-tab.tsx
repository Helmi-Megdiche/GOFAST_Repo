"use client";

import { useState } from "react";
import { useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import {
  Button,
  Card,
  Field,
  Input,
  Select,
  Table,
  TBody,
  Td,
  Textarea,
  Th,
  THead,
  Tr,
} from "@fastgo/ui";
import type { ListAnswer } from "@/lib/answers";
import { todayTunis } from "@/lib/dates";
import { createDocumentKeys } from "@/lib/documents";
import {
  maintenanceSearch,
  parseMaintenanceFilters,
  type MaintenanceFilters,
} from "@/lib/fleet-view";
import { changedFields, type FleetErrors } from "@/lib/fleet-write";
import {
  createMaintenance,
  fetchMaintenance,
  maintenanceBody,
  maintenanceForm,
  removeMaintenance,
  updateMaintenance,
  type Maintenance,
  type MaintenanceChange,
  type MaintenanceForm,
} from "@/lib/maintenance";
import type { Vehicle } from "@/lib/vehicles";
import { ConfirmDialog } from "../confirm-dialog";
import { MoreFooter, usePagedList } from "../list";
import { ViewChips } from "../merchants/shared";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useCheckList } from "../use-check-list";
import { FormDialog, useFieldError, useFleetWrite } from "./form-dialog";
import {
  MaintenanceBadge,
  Notice,
  VehicleCell,
  VehicleOptions,
  When,
  useVehicleChoices,
} from "./parts";
import { useAddressFilters } from "../use-address-filters";

type Editing = { item: Maintenance | null; mode: "edit" | "done" } | null;
type Done = "added" | "saved" | "removed";

/** A27, tab Entretiens (GES-07): the maintenance to do, the most urgent first, and the done ones. */
export function MaintenanceTab({
  writes,
  adding,
  onCloseAdd,
  onHeld,
  onChanged,
}: {
  writes: boolean;
  adding: boolean;
  onCloseAdd: () => void;
  /** No new form may open for now. */
  onHeld: (held: boolean) => void;
  /** The vehicles (next maintenance, mileage, the banner) are read again. */
  onChanged: () => void;
}) {
  const t = useTranslations("backoffice.fleet.maintenance");
  const fleet = useTranslations("backoffice.fleet");
  const params = useSearchParams();
  const [filters, move] = useAddressFilters(
    parseMaintenanceFilters(new URLSearchParams(params.toString())),
    maintenanceSearch,
  );
  const choices = useVehicleChoices(true);
  const state = filters.done ? ("done" as const) : ("todo" as const);
  const query = { state, ...(filters.vehicle ? { vehicle_id: filters.vehicle } : {}) };
  const { answer, reload, refresh } = useRead(
    (client) => fetchMaintenance(client, query),
    `maintenance ${JSON.stringify(query)}`,
  );
  const [keys] = useState(() => createDocumentKeys());
  const [editing, setEditing] = useState<Editing>(null);
  const [removing, setRemoving] = useState<Maintenance | null>(null);
  const [done, setDone] = useState<{ what: Done; seq: number } | null>(null);
  const said = (what: Done) => {
    setDone((d) => ({ what, seq: (d?.seq ?? 0) + 1 }));
    refresh();
    onChanged();
  };
  const go = (next: MaintenanceFilters) => {
    setDone(null);
    move(next);
  };
  const { check } = useCheckList({
    read: answer?.status === "ok",
    reload,
    onHeld,
  });
  if (answer?.status === "forbidden") return <ForbiddenPage />;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <Notice seq={done?.seq ?? 0} text={done ? t(done.what) : null} />
      <div className="flex flex-wrap items-end justify-between gap-3">
        <ViewChips
          label={t("viewsLabel")}
          views={["todo", "done"] as const}
          current={state}
          text={(v) => t(`views.${v}`)}
          onPick={(v) => go({ ...filters, done: v === "done" })}
        />
        <Field label={t("vehicle")} className="w-full sm:max-w-xs">
          <Select
            value={filters.vehicle}
            onChange={(e) => go({ ...filters, vehicle: e.target.value })}
          >
            <option value="">{t("allVehicles")}</option>
            <VehicleOptions vehicles={choices.vehicles} />
          </Select>
        </Field>
      </div>
      {answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : answer.status !== "ok" ? (
        <ReadError message={t("error")} retry={fleet("retry")} onRetry={reload} />
      ) : (
        <Card flush className="flex flex-col">
          <MaintenanceTable
            answer={answer}
            query={query}
            writes={writes}
            onEdit={(item, mode) => {
              setDone(null);
              setEditing({ item, mode });
            }}
            onRemove={(item) => {
              setDone(null);
              setRemoving(item);
            }}
          />
        </Card>
      )}
      {writes && (adding || editing) ? (
        <MaintenanceDialog
          item={editing?.item ?? null}
          mode={editing?.mode ?? "edit"}
          vehicleId={filters.vehicle}
          vehicles={choices.vehicles}
          keys={keys}
          onClose={(stale, lost, isDone) => {
            setEditing(null);
            onCloseAdd();
            if (stale) {
              // The done ones have a view of their own.
              if (lost) check(() => go({ vehicle: "", done: isDone }));
              else refresh();
              onChanged();
            }
          }}
          onSaved={() => {
            const added = !editing?.item;
            setEditing(null);
            onCloseAdd();
            said(added ? "added" : "saved");
          }}
        />
      ) : null}
      {removing ? (
        <RemoveMaintenance
          item={removing}
          onClose={(stale) => {
            setRemoving(null);
            if (stale) {
              refresh();
              onChanged();
            }
          }}
          onRemoved={() => {
            setRemoving(null);
            said("removed");
          }}
        />
      ) : null}
    </div>
  );
}

function MaintenanceTable({
  answer,
  query,
  writes,
  onEdit,
  onRemove,
}: {
  answer: Extract<ListAnswer<Maintenance>, { status: "ok" }>;
  query: { state: "todo" | "done"; vehicle_id?: string };
  writes: boolean;
  onEdit: (item: Maintenance, mode: "edit" | "done") => void;
  onRemove: (item: Maintenance) => void;
}) {
  const t = useTranslations("backoffice.fleet.maintenance");
  const actions = useTranslations("backoffice.fleet.actions");
  const paged = usePagedList<Maintenance>(answer, (client, cursor) =>
    fetchMaintenance(client, query, cursor),
  );
  const done = query.state === "done";
  return (
    <>
      {paged.items.length === 0 ? (
        <p className="p-5 text-muted">{t(done ? "emptyDone" : "empty")}</p>
      ) : (
        <Table label={t("caption")} caption={t("caption")} stacked>
          <THead>
            <Tr>
              <Th>{t("columns.vehicle")}</Th>
              <Th>{t("columns.work")}</Th>
              <Th>{t(done ? "columns.done" : "columns.due")}</Th>
              <Th>{t("columns.state")}</Th>
              {writes ? (
                <Th>
                  <span className="sr-only">{t("columns.actions")}</span>
                </Th>
              ) : null}
            </Tr>
          </THead>
          <TBody>
            {paged.items.map((item) => (
              <Tr key={item.id}>
                <Td label={t("columns.vehicle")}>
                  <VehicleCell vehicle={item.vehicle} />
                </Td>
                <Td label={t("columns.work")}>
                  <span className="inline-flex min-w-0 flex-col">
                    <bdi className="font-medium break-words">{item.work}</bdi>
                    {item.note ? (
                      <bdi className="text-2xs break-words text-muted">{item.note}</bdi>
                    ) : null}
                  </span>
                </Td>
                <Td label={t(done ? "columns.done" : "columns.due")}>
                  <When
                    day={done ? item.done_on : item.due_on}
                    km={done ? item.done_km : item.due_km}
                  />
                </Td>
                <Td label={t("columns.state")}>
                  <MaintenanceBadge state={item.state} />
                </Td>
                {writes ? (
                  <Td alignEnd>
                    <span className="flex flex-wrap justify-end gap-2">
                      {done ? null : (
                        <Button
                          size="sm"
                          variant="secondary"
                          aria-label={t("markDoneOf", { work: item.work })}
                          onClick={() => onEdit(item, "done")}
                        >
                          {t("markDone")}
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={t("editOf", { work: item.work })}
                        onClick={() => onEdit(item, "edit")}
                      >
                        {actions("edit")}
                      </Button>
                      <Button
                        size="sm"
                        variant="danger"
                        aria-label={t("removeOf", { work: item.work })}
                        onClick={() => onRemove(item)}
                      >
                        {actions("remove")}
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
    </>
  );
}

/** Add, correct, or mark done (`mode`): PATCH sends only what changed; a POST keeps its key while its answer is not known. */
function MaintenanceDialog({
  item,
  mode,
  vehicleId,
  vehicles,
  keys,
  onClose,
  onSaved,
}: {
  item: Maintenance | null;
  mode: "edit" | "done";
  /** The vehicle filtered on: proposed for a new one. */
  vehicleId: string;
  vehicles: Vehicle[] | null;
  keys: ReturnType<typeof createDocumentKeys>;
  /** `lost`: a creation whose answer never came, so the list is read again in sight. */
  onClose: (stale: boolean, lost: boolean, isDone: boolean) => void;
  onSaved: () => void;
}) {
  const t = useTranslations("backoffice.fleet.maintenance");
  const actions = useTranslations("backoffice.fleet.actions");
  const locale = useLocale() as Locale;
  const [today] = useState(() => todayTunis());
  const [form, setForm] = useState<MaintenanceForm>(() => {
    const start = maintenanceForm(item, locale);
    if (mode === "done") return { ...start, done_on: today };
    return item ? start : { ...start, vehicle_id: vehicleId };
  });
  const write = useFleetWrite();
  const locked = !item && write.unsure;
  const said = useFieldError(write.errors);
  const change = (next: Partial<MaintenanceForm>) => {
    setForm((f) => ({ ...f, ...next }));
    write.clear();
  };

  async function submit(incomplete: FleetErrors) {
    const made = maintenanceBody(form, locale, today);
    const errors: FleetErrors = { ...("errors" in made ? made.errors : {}), ...incomplete };
    if (mode === "done" && !form.done_on && !errors.done_on) errors.done_on = "dayRequired";
    if ("errors" in made || Object.keys(errors).length) return write.setErrors(errors);
    let answer;
    if (item) {
      const before = maintenanceBody(maintenanceForm(item, locale), locale, today);
      const changes = changedFields<MaintenanceChange>(
        "body" in before ? before.body : {},
        made.body,
      );
      if (changes === null) return onClose(false, false, false);
      answer = await write.run((client) => updateMaintenance(client, item.id, changes));
    } else {
      const fingerprint = JSON.stringify(made.body);
      answer = await write.run((client) =>
        createMaintenance(client, made.body, keys.forAttempt(fingerprint)),
      );
      if (answer && (!("failed" in answer) || answer.failed === "refused")) keys.done(fingerprint);
    }
    if (answer && !("failed" in answer)) onSaved();
  }

  const doneFields = (
    <>
      <Field
        label={t("doneOn")}
        hint={mode === "done" ? undefined : t("doneHint")}
        required={mode === "done"}
        error={said("done_on")}
      >
        <Input
          type="date"
          name="done_on"
          max={today}
          dir="ltr"
          value={form.done_on}
          onChange={(e) => change({ done_on: e.target.value })}
        />
      </Field>
      <Field label={t("doneKm")} error={said("done_km")}>
        <Input
          inputMode="numeric"
          dir="ltr"
          autoComplete="off"
          value={form.done_km}
          onChange={(e) => change({ done_km: e.target.value })}
        />
      </Field>
    </>
  );

  return (
    <FormDialog
      title={mode === "done" ? t("doneTitle") : t(item ? "editTitle" : "add")}
      submit={mode === "done" ? t("markDone") : actions(item ? "save" : "add")}
      sending={actions("sending")}
      cancel={actions("cancel")}
      busy={write.busy}
      locked={locked}
      errors={write.errors}
      problem={write.problem}
      onSubmit={(incomplete) => void submit(incomplete)}
      onClose={() => onClose(write.stale.current, locked, form.done_on !== "")}
      wide={mode !== "done"}
    >
      {mode === "done" && item ? (
        <>
          <p className="text-ink">
            <bdi className="font-semibold">{item.work}</bdi>
          </p>
          {doneFields}
        </>
      ) : (
        <div className="grid items-start gap-4 sm:grid-cols-2">
          <Field label={t("vehicle")} required error={said("vehicle_id")}>
            <Select
              value={form.vehicle_id}
              onChange={(e) => change({ vehicle_id: e.target.value })}
            >
              <option value="" disabled>
                {t("choose")}
              </option>
              <VehicleOptions vehicles={vehicles} current={item?.vehicle} />
            </Select>
          </Field>
          <Field label={t("work")} hint={t("workHint")} required error={said("work")}>
            <Input
              dir="auto"
              autoComplete="off"
              maxLength={120}
              value={form.work}
              onChange={(e) => change({ work: e.target.value })}
            />
          </Field>
          <Field label={t("dueOn")} hint={t("dueHint")} error={said("due_on")}>
            <Input
              type="date"
              name="due_on"
              max="9999-12-31"
              dir="ltr"
              value={form.due_on}
              onChange={(e) => change({ due_on: e.target.value })}
            />
          </Field>
          <Field label={t("dueKm")} error={said("due_km")}>
            <Input
              inputMode="numeric"
              dir="ltr"
              autoComplete="off"
              value={form.due_km}
              onChange={(e) => change({ due_km: e.target.value })}
            />
          </Field>
          {doneFields}
          <Field label={t("note")} error={said("note")} className="sm:col-span-2">
            <Textarea
              rows={2}
              dir="auto"
              maxLength={500}
              value={form.note}
              onChange={(e) => change({ note: e.target.value })}
            />
          </Field>
        </div>
      )}
    </FormDialog>
  );
}

function RemoveMaintenance({
  item,
  onClose,
  onRemoved,
}: {
  item: Maintenance;
  onClose: (stale: boolean) => void;
  onRemoved: () => void;
}) {
  const t = useTranslations("backoffice.fleet.maintenance");
  const actions = useTranslations("backoffice.fleet.actions");
  const errors = useTranslations("backoffice.fleet.errors");
  const write = useFleetWrite();
  async function confirm() {
    const answer = await write.run((client) => removeMaintenance(client, item.id));
    if (answer && !("failed" in answer)) onRemoved();
  }
  return (
    <ConfirmDialog
      destructive
      open
      title={t("removeTitle")}
      confirm={actions("remove")}
      cancel={actions("cancel")}
      sending={actions("removing")}
      busy={write.busy}
      error={write.problem ? errors(write.problem) : null}
      onConfirm={() => void confirm()}
      onClose={() => onClose(write.stale.current)}
    >
      <p className="font-semibold text-ink">
        <bdi>{item.work}</bdi>
      </p>
      <p>{t("removeText")}</p>
    </ConfirmDialog>
  );
}
