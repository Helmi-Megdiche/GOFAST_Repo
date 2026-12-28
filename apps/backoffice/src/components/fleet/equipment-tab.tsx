"use client";

import { useState } from "react";
import { useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { EQUIPMENT_CONDITIONS, equipmentCanBeHeld, type EquipmentCondition } from "@fastgo/domain";
import {
  Badge,
  Button,
  Card,
  Field,
  Input,
  Ltr,
  Select,
  Table,
  TBody,
  Td,
  Textarea,
  Th,
  THead,
  Tr,
  type BadgeTone,
} from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import type { ListAnswer } from "@/lib/answers";
import { createDocumentKeys } from "@/lib/documents";
import { fetchAllDrivers, type DriverItem } from "@/lib/drivers";
import {
  createEquipment,
  equipmentBody,
  equipmentForm,
  fetchEquipment,
  updateEquipment,
  type Equipment,
  type EquipmentChange,
  type EquipmentForm,
  type Holder,
} from "@/lib/equipment";
import {
  EQUIPMENT_SEARCH_MAX,
  equipmentSearch,
  parseEquipmentFilters,
  type EquipmentFilters,
} from "@/lib/fleet-view";
import { changedFields, type FleetErrors } from "@/lib/fleet-write";
import type { Vehicle } from "@/lib/vehicles";
import { Name } from "../format";
import { MoreFooter, usePagedList } from "../list";
import { LINK } from "../merchants/shared";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useCheckList } from "../use-check-list";
import { FormDialog, useFieldError, useFleetWrite } from "./form-dialog";
import { Notice, VehicleCell, VehicleOptions, useVehicleChoices } from "./parts";
import { useAddressFilters } from "../use-address-filters";
import { useSearchField } from "../use-search-field";

const TONE: Record<EquipmentCondition, BadgeTone> = {
  good: "success",
  toRepair: "warning",
  lost: "danger",
  retired: "neutral",
};

/** A27, tab Matériel (GES-07): who holds what, and in which condition. */
export function EquipmentTab({
  writes,
  adding,
  onCloseAdd,
  onHeld,
}: {
  writes: boolean;
  adding: boolean;
  onCloseAdd: () => void;
  /** No new form may open for now. */
  onHeld: (held: boolean) => void;
}) {
  const t = useTranslations("backoffice.fleet.equipment");
  const fleet = useTranslations("backoffice.fleet");
  const documents = useTranslations("backoffice.documents");
  const params = useSearchParams();
  const [filters, move] = useAddressFilters(
    parseEquipmentFilters(new URLSearchParams(params.toString())),
    equipmentSearch,
  );
  const [done, setDone] = useState<{ what: "added" | "saved"; seq: number } | null>(null);
  const go = (next: EquipmentFilters, how: "push" | "replace" = "push") => {
    setDone(null);
    move(next, how);
  };
  const field = useSearchField(filters.q, (q) => go({ ...filters, q }, "replace"));
  // What the list on screen answers: the search waits for the typing to stop.
  const read = { ...filters, q: field.settled };
  const choices = useVehicleChoices(true);
  const drivers = useRead((client) => fetchAllDrivers(client), "fleet:drivers");
  const driverList = drivers.answer?.status === "ok" ? drivers.answer.drivers : null;
  const { answer, reload, refresh } = useRead(
    (client) => fetchEquipment(client, read),
    `equipment ${JSON.stringify(read)}`,
  );
  const [keys] = useState(() => createDocumentKeys());
  const [editing, setEditing] = useState<Equipment | null>(null);

  const filtered = Boolean(read.condition || read.vehicle || read.driver || read.q);
  const { check } = useCheckList({
    read: answer?.status === "ok",
    reload,
    clear: filtered ? () => go(parseEquipmentFilters(new URLSearchParams())) : undefined,
    onHeld,
  });
  if (answer?.status === "forbidden") return <ForbiddenPage />;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <Notice seq={done?.seq ?? 0} text={done ? t(done.what) : null} />
      <div
        role="group"
        aria-label={t("filtersLabel")}
        className="grid items-end gap-3 sm:grid-cols-2 lg:grid-cols-4"
      >
        <Field label={t("search")}>
          <Input
            type="search"
            dir="auto"
            autoComplete="off"
            maxLength={EQUIPMENT_SEARCH_MAX}
            value={field.text}
            onChange={(e) => field.type(e.target.value)}
          />
        </Field>
        <Field label={t("condition")}>
          <Select
            value={filters.condition}
            onChange={(e) => {
              go({
                ...filters,
                q: field.settle(),
                condition: e.target.value as EquipmentFilters["condition"],
              });
            }}
          >
            <option value="">{t("allConditions")}</option>
            {EQUIPMENT_CONDITIONS.map((c) => (
              <option key={c} value={c}>
                {t(`conditions.${c}`)}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t("driver")}>
          <Select
            value={filters.driver}
            onChange={(e) => {
              go({ ...filters, q: field.settle(), driver: e.target.value });
            }}
          >
            <option value="">{t("allDrivers")}</option>
            {(driverList ?? []).map((d) => (
              <option key={d.driver_id} value={d.driver_id}>
                {d.name || documents("noName")}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t("vehicle")}>
          <Select
            value={filters.vehicle}
            onChange={(e) => {
              go({ ...filters, q: field.settle(), vehicle: e.target.value });
            }}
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
          <EquipmentTable
            answer={answer}
            filters={read}
            filtered={filtered}
            writes={writes}
            onEdit={(item) => {
              setDone(null);
              setEditing(item);
            }}
          />
        </Card>
      )}
      {writes && (adding || editing) ? (
        <EquipmentDialog
          item={editing}
          vehicles={choices.vehicles}
          drivers={driverList}
          driversFailed={drivers.answer !== null && drivers.answer.status !== "ok"}
          keys={keys}
          onClose={(stale, lost) => {
            setEditing(null);
            onCloseAdd();
            if (stale) (lost ? check : refresh)();
          }}
          onSaved={() => {
            const what = editing ? "saved" : "added";
            setEditing(null);
            onCloseAdd();
            setDone((d) => ({ what, seq: (d?.seq ?? 0) + 1 }));
            refresh();
          }}
        />
      ) : null}
    </div>
  );
}

function EquipmentTable({
  answer,
  filters,
  filtered,
  writes,
  onEdit,
}: {
  answer: Extract<ListAnswer<Equipment>, { status: "ok" }>;
  filters: EquipmentFilters;
  filtered: boolean;
  writes: boolean;
  onEdit: (item: Equipment) => void;
}) {
  const t = useTranslations("backoffice.fleet.equipment");
  const actions = useTranslations("backoffice.fleet.actions");
  const documents = useTranslations("backoffice.documents");
  const paged = usePagedList<Equipment>(answer, (client, cursor) =>
    fetchEquipment(client, filters, cursor),
  );
  return (
    <>
      {paged.items.length === 0 ? (
        <p className="p-5 text-muted">{t(filtered ? "emptyFiltered" : "empty")}</p>
      ) : (
        <Table label={t("caption")} caption={t("caption")} stacked>
          <THead>
            <Tr>
              <Th>{t("columns.name")}</Th>
              <Th>{t("columns.reference")}</Th>
              <Th>{t("columns.holder")}</Th>
              <Th>{t("columns.condition")}</Th>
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
                <Td label={t("columns.name")}>
                  <span className="inline-flex min-w-0 flex-col">
                    <bdi className="font-medium break-words">{item.name}</bdi>
                    {item.note ? (
                      <bdi className="text-2xs break-words text-muted">{item.note}</bdi>
                    ) : null}
                  </span>
                </Td>
                <Td label={t("columns.reference")}>
                  {item.reference ? (
                    <Ltr mono className="break-all">
                      {item.reference}
                    </Ltr>
                  ) : (
                    <span className="text-muted">{t("noReference")}</span>
                  )}
                </Td>
                <Td label={t("columns.holder")}>
                  {item.driver ? (
                    <Link href={`/livreurs/${item.driver.id}`} className={LINK}>
                      <Name>{item.driver.name || documents("noName")}</Name>
                    </Link>
                  ) : item.vehicle ? (
                    <VehicleCell vehicle={item.vehicle} />
                  ) : (
                    <span className="text-muted">{t("nobody")}</span>
                  )}
                </Td>
                <Td label={t("columns.condition")}>
                  <Badge tone={TONE[item.condition]}>{t(`conditions.${item.condition}`)}</Badge>
                </Td>
                {writes ? (
                  <Td alignEnd>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={t("editOf", { name: item.name })}
                      onClick={() => onEdit(item)}
                    >
                      {actions("edit")}
                    </Button>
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

function EquipmentDialog({
  item,
  vehicles,
  drivers,
  driversFailed,
  keys,
  onClose,
  onSaved,
}: {
  item: Equipment | null;
  vehicles: Vehicle[] | null;
  drivers: DriverItem[] | null;
  driversFailed: boolean;
  keys: ReturnType<typeof createDocumentKeys>;
  /** `lost`: a creation whose answer never came, so the list is read again in sight. */
  onClose: (stale: boolean, lost: boolean) => void;
  onSaved: () => void;
}) {
  const t = useTranslations("backoffice.fleet.equipment");
  const actions = useTranslations("backoffice.fleet.actions");
  const documents = useTranslations("backoffice.documents");
  const rtl = useLocale() === "ar";
  const apart = (text: string) => (rtl ? `\u2068${text}\u2069` : text);
  const [form, setForm] = useState<EquipmentForm>(() => equipmentForm(item));
  const write = useFleetWrite();
  const locked = !item && write.unsure;
  const said = useFieldError(write.errors);
  const held = equipmentCanBeHeld(form.condition);
  const change = (next: Partial<EquipmentForm>) => {
    setForm((f) => ({ ...f, ...next }));
    write.clear();
  };

  async function submit(incomplete: FleetErrors) {
    const made = equipmentBody(form);
    if ("errors" in made) return write.setErrors({ ...made.errors, ...incomplete });
    let answer;
    if (item) {
      const before = equipmentBody(equipmentForm(item));
      const changes = changedFields<EquipmentChange>(
        "body" in before ? before.body : {},
        made.body,
      );
      if (changes === null) return onClose(false, false);
      answer = await write.run((client) => updateEquipment(client, item.id, changes));
    } else {
      const fingerprint = JSON.stringify(made.body);
      answer = await write.run((client) =>
        createEquipment(client, made.body, keys.forAttempt(fingerprint)),
      );
      if (answer && (!("failed" in answer) || answer.failed === "refused")) keys.done(fingerprint);
    }
    if (answer && !("failed" in answer)) onSaved();
  }

  return (
    <FormDialog
      title={t(item ? "editTitle" : "add")}
      submit={actions(item ? "save" : "add")}
      sending={actions("sending")}
      cancel={actions("cancel")}
      busy={write.busy}
      locked={locked}
      errors={write.errors}
      problem={write.problem}
      onSubmit={(incomplete) => void submit(incomplete)}
      onClose={() => onClose(write.stale.current, locked)}
    >
      <div className="grid items-start gap-4 sm:grid-cols-2">
        <Field label={t("name")} required error={said("name")}>
          <Input
            dir="auto"
            autoComplete="off"
            maxLength={80}
            value={form.name}
            onChange={(e) => change({ name: e.target.value })}
          />
        </Field>
        <Field label={t("reference")} error={said("reference")}>
          <Input
            dir="ltr"
            autoComplete="off"
            maxLength={60}
            value={form.reference}
            onChange={(e) => change({ reference: e.target.value })}
          />
        </Field>
        <Field label={t("condition")} error={said("condition")}>
          <Select
            value={form.condition}
            onChange={(e) => change({ condition: e.target.value as EquipmentCondition })}
          >
            {EQUIPMENT_CONDITIONS.map((c) => (
              <option key={c} value={c}>
                {t(`conditions.${c}`)}
              </option>
            ))}
          </Select>
        </Field>
        {held ? (
          <Field label={t("holder")}>
            <Select
              value={form.holder}
              onChange={(e) => change({ holder: e.target.value as Holder })}
            >
              {(["none", "driver", "vehicle"] as const).map((h) => (
                <option key={h} value={h}>
                  {t(`holders.${h}`)}
                </option>
              ))}
            </Select>
          </Field>
        ) : (
          <p className="self-center text-sm text-muted">{t("noHolder")}</p>
        )}
        {held && form.holder === "driver" ? (
          <div className="flex flex-col gap-1.5 sm:col-start-2">
            <Field label={t("driverField")} required error={said("driver_id")}>
              <Select
                value={form.driver_id}
                onChange={(e) => change({ driver_id: e.target.value })}
              >
                <option value="" disabled>
                  {t("choose")}
                </option>
                {item?.driver && !drivers?.some((d) => d.driver_id === item.driver!.id) ? (
                  <option value={item.driver.id}>
                    {apart(item.driver.name || documents("noName"))}
                  </option>
                ) : null}
                {(drivers ?? []).map((d) => (
                  <option key={d.driver_id} value={d.driver_id}>
                    {apart(d.name || documents("noName"))}
                  </option>
                ))}
              </Select>
            </Field>
            {drivers === null ? (
              <p role="status" className="text-2xs text-muted">
                {t(driversFailed ? "driversError" : "driversLoading")}
              </p>
            ) : null}
          </div>
        ) : null}
        {held && form.holder === "vehicle" ? (
          <Field
            label={t("vehicleField")}
            required
            error={said("vehicle_id")}
            className="sm:col-start-2"
          >
            <Select
              value={form.vehicle_id}
              onChange={(e) => change({ vehicle_id: e.target.value })}
            >
              <option value="" disabled>
                {t("choose")}
              </option>
              <VehicleOptions
                vehicles={(vehicles ?? []).filter(
                  (v) => v.in_service || v.id === item?.vehicle?.id,
                )}
                current={item?.vehicle}
              />
            </Select>
          </Field>
        ) : null}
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
    </FormDialog>
  );
}
