"use client";

import { useState } from "react";
import { useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { EXPENSE_CATEGORIES, type BackofficeRole } from "@fastgo/domain";
import { formatDate, type Locale } from "@fastgo/i18n";
import {
  Badge,
  Button,
  Card,
  Checkbox,
  Field,
  Input,
  Select,
  Table,
  TBody,
  Td,
  Th,
  THead,
  Tr,
} from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { createFileClient } from "@/lib/claim-files";
import { dateOnlyToInstant } from "@/lib/dates";
import { createDocumentKeys, openLibraryDocument } from "@/lib/documents";
import {
  correctMileage,
  fetchExpenses,
  removeExpense,
  type ExpenseQuery,
  type ExpensesAnswer,
  type FleetExpense,
} from "@/lib/expenses";
import {
  NO_EXPENSE_FILTERS,
  expenseQuery,
  expenseSearch,
  parseExpenseFilters,
  readsFleet,
  type ExpenseFilters,
} from "@/lib/fleet-view";
import { formatKm, parseKm } from "@/lib/fleet-write";
import { canOpen } from "@/lib/nav";
import { ConfirmDialog } from "../confirm-dialog";
import { DateInput } from "../audit/filters";
import { FileTile } from "../file-tile";
import { DateOnly, Money, Name, ltrNumber } from "../format";
import { MoreFooter, usePagedList } from "../list";
import { LINK } from "../merchants/shared";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { ExpenseDialog } from "./expense-dialog";
import { FormDialog, useFieldError, useFleetWrite } from "./form-dialog";
import { Km, Litres, Notice, VehicleCell, VehicleOptions, useVehicleChoices } from "./parts";
import { ReceiptPicker, useReceipt } from "./receipt";
import { useAddressFilters } from "../use-address-filters";
import { useCheckList } from "../use-check-list";

type Done =
  "added" | "addedWithoutReceipt" | "addedCheckReceipt" | "saved" | "removed" | "receiptAdded";

/**
 * A27, tab Dépenses (GES-07, DR31): the expenses of the fleet and their receipts. The filters are in the address; the total and the count
 * are the API's, over all the matches.
 */
export function ExpensesTab({
  role,
  writes,
  attaches,
  adding,
  onCloseAdd,
  onHeld,
  onChanged,
}: {
  role: BackofficeRole;
  writes: boolean;
  /** May add a receipt (the accountant too). */
  attaches: boolean;
  adding: boolean;
  onCloseAdd: () => void;
  /** No new form may open for now. */
  onHeld: (held: boolean) => void;
  onChanged: () => void;
}) {
  const t = useTranslations("backoffice.fleet.expenses");
  const fleet = useTranslations("backoffice.fleet");
  const params = useSearchParams();
  const [filters, move] = useAddressFilters(
    parseExpenseFilters(new URLSearchParams(params.toString()), role),
    expenseSearch,
  );
  const choices = useVehicleChoices(readsFleet(role));
  const badPeriod = filters.from !== "" && filters.to !== "" && filters.to < filters.from;
  const query = expenseQuery(filters);
  const { answer, reload, refresh } = useRead(
    async (client): Promise<ExpensesAnswer> =>
      badPeriod ? { status: "rejected" } : fetchExpenses(client, query),
    `expenses ${JSON.stringify(query)}`,
  );
  const [keys] = useState(() => createDocumentKeys());
  const [editing, setEditing] = useState<FleetExpense | null>(null);
  const [removing, setRemoving] = useState<FleetExpense | null>(null);
  const [correcting, setCorrecting] = useState<FleetExpense | null>(null);
  const [attaching, setAttaching] = useState<FleetExpense | null>(null);
  const [done, setDone] = useState<{ what: Done; seq: number } | null>(null);
  const changed = (read: () => void = refresh) => {
    read();
    onChanged();
  };
  const said = (what: Done) => {
    setDone((d) => ({ what, seq: (d?.seq ?? 0) + 1 }));
    changed();
  };
  const go = (next: ExpenseFilters, how: "push" | "replace" = "push") => {
    setDone(null);
    move(next, how);
  };
  const filtered = expenseSearch(filters) !== expenseSearch(NO_EXPENSE_FILTERS);
  const { check } = useCheckList({
    read: answer?.status === "ok",
    reload,
    clear: filtered ? () => go(NO_EXPENSE_FILTERS) : undefined,
    onHeld,
  });
  const closeForm = () => {
    setEditing(null);
    onCloseAdd();
  };
  if (answer?.status === "forbidden") return <ForbiddenPage />;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <Notice seq={done?.seq ?? 0} text={done ? t(done.what) : null} />
      <div role="group" aria-label={t("filtersLabel")} className="flex min-w-0 flex-col gap-3">
        <div className="grid items-start gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {(["from", "to"] as const).map((end) => (
            <Field
              key={end}
              label={t(end)}
              error={end === "to" && badPeriod ? t("badPeriod") : undefined}
            >
              <DateInput
                dir="ltr"
                value={filters[end]}
                onCommit={(day) => go({ ...filters, [end]: day }, "replace")}
              />
            </Field>
          ))}
          {readsFleet(role) ? (
            <Field label={t("vehicle")}>
              <Select
                value={filters.vehicle}
                onChange={(e) => go({ ...filters, vehicle: e.target.value })}
              >
                <option value="">{t("allVehicles")}</option>
                <VehicleOptions vehicles={choices.vehicles} />
              </Select>
            </Field>
          ) : null}
          <Field label={t("category")}>
            <Select
              value={filters.category}
              onChange={(e) =>
                go({ ...filters, category: e.target.value as ExpenseFilters["category"] })
              }
            >
              <option value="">{t("allCategories")}</option>
              {EXPENSE_CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {t(`categories.${c}`)}
                </option>
              ))}
            </Select>
          </Field>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Checkbox
            label={t("missingOnly")}
            checked={filters.missing}
            onChange={(e) => go({ ...filters, missing: e.target.checked })}
          />
          {filtered ? (
            <Button size="sm" variant="ghost" onClick={() => go(NO_EXPENSE_FILTERS)}>
              {t("clear")}
            </Button>
          ) : null}
        </div>
      </div>
      {badPeriod ? null : answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : answer.status !== "ok" ? (
        <ReadError message={t("error")} retry={fleet("retry")} onRetry={reload} />
      ) : (
        <Card flush className="flex flex-col">
          <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 border-b border-line px-5 py-3.5">
            <p className="text-sm text-muted" data-testid="expense-count">
              {t.rich("count", { count: answer.count, n: ltrNumber })}
            </p>
            <p className="flex items-baseline gap-3" data-testid="expense-total">
              <span className="text-sm text-muted">{t("total")}</span>
              <span className="text-h4 tabular-nums">
                <Money millimes={answer.totalMillimes} />
              </span>
            </p>
          </div>
          <ExpenseTable
            answer={answer}
            query={query}
            filtered={filtered}
            role={role}
            writes={writes}
            attaches={attaches}
            onEdit={(item) => {
              setDone(null);
              setEditing(item);
            }}
            onRemove={(item) => {
              setDone(null);
              setRemoving(item);
            }}
            onCorrect={(item) => {
              setDone(null);
              setCorrecting(item);
            }}
            onAttach={(item) => {
              setDone(null);
              setAttaching(item);
            }}
          />
        </Card>
      )}
      {writes && (adding || editing) ? (
        <ExpenseDialog
          item={editing}
          vehicles={choices.vehicles}
          vehicleId={filters.vehicle}
          keys={keys}
          onClose={(stale, lost) => {
            closeForm();
            if (stale) changed(lost ? check : refresh);
          }}
          onCreated={() => changed()}
          onSaved={(what) => {
            closeForm();
            said(what);
          }}
        />
      ) : null}
      {removing ? (
        <RemoveExpense
          item={removing}
          onClose={(stale) => {
            setRemoving(null);
            if (stale) changed();
          }}
          onRemoved={() => {
            setRemoving(null);
            said("removed");
          }}
        />
      ) : null}
      {correcting ? (
        <MileageCorrection
          item={correcting}
          onClose={(stale) => {
            setCorrecting(null);
            if (stale) changed();
          }}
          onSaved={() => {
            setCorrecting(null);
            said("saved");
          }}
        />
      ) : null}
      {attaching ? (
        <AttachDialog
          item={attaching}
          onClose={() => {
            setAttaching(null);
            refresh();
          }}
          onSent={() => {
            setAttaching(null);
            said("receiptAdded");
          }}
        />
      ) : null}
    </div>
  );
}

function ExpenseTable({
  answer,
  query,
  filtered,
  role,
  writes,
  attaches,
  onEdit,
  onRemove,
  onCorrect,
  onAttach,
}: {
  answer: Extract<ExpensesAnswer, { status: "ok" }>;
  query: ExpenseQuery;
  filtered: boolean;
  role: BackofficeRole;
  writes: boolean;
  attaches: boolean;
  onEdit: (item: FleetExpense) => void;
  onRemove: (item: FleetExpense) => void;
  onCorrect: (item: FleetExpense) => void;
  onAttach: (item: FleetExpense) => void;
}) {
  const t = useTranslations("backoffice.fleet.expenses");
  const actions = useTranslations("backoffice.fleet.actions");
  const failures = useTranslations("backoffice.documents.failure");
  const locale = useLocale() as Locale;
  const [fileClient] = useState(() => createFileClient());
  const paged = usePagedList<FleetExpense>(answer, (client, cursor) =>
    fetchExpenses(client, query, cursor),
  );
  const fleet = readsFleet(role);
  return (
    <>
      {paged.items.length === 0 ? (
        <p className="p-5 text-muted">{t(filtered ? "emptyFiltered" : "empty")}</p>
      ) : (
        <Table label={t("caption")} caption={t("caption")} stacked>
          <THead>
            <Tr>
              <Th>{t("columns.day")}</Th>
              <Th>{t("columns.category")}</Th>
              <Th>{t("columns.vehicle")}</Th>
              <Th>{t("columns.supplier")}</Th>
              <Th alignEnd>{t("columns.amount")}</Th>
              <Th>{t("columns.receipt")}</Th>
              {writes ? (
                <Th>
                  <span className="sr-only">{t("columns.actions")}</span>
                </Th>
              ) : null}
            </Tr>
          </THead>
          <TBody>
            {paged.items.map((item) => {
              const words = {
                category: t(`categories.${item.category}`),
                day: formatDate(dateOnlyToInstant(item.spent_on), locale, "mediumDate"),
              };
              return (
                <Tr key={item.id} data-expense={item.id}>
                  <Td label={t("columns.day")}>
                    <span className="inline-flex flex-col items-start gap-1 group-data-stacked/table:@max-cards:items-end">
                      <span className="whitespace-nowrap">
                        <DateOnly value={item.spent_on} style="mediumDate" />
                      </span>
                      {item.editable ? null : (
                        <Badge tone="neutral" icon="check">
                          {t("closed")}
                        </Badge>
                      )}
                    </span>
                  </Td>
                  <Td label={t("columns.category")}>
                    <span className="inline-flex flex-col group-data-stacked/table:@max-cards:items-end">
                      <span className="font-medium">{words.category}</span>
                      {item.fuel_ml !== null || item.mileage_km !== null ? (
                        <span className="flex flex-wrap gap-x-2 text-2xs text-muted">
                          {item.fuel_ml === null ? null : <Litres ml={item.fuel_ml} />}
                          {item.mileage_km === null ? null : <Km value={item.mileage_km} />}
                        </span>
                      ) : null}
                    </span>
                  </Td>
                  <Td label={t("columns.vehicle")}>
                    {item.vehicle ? (
                      <VehicleCell vehicle={item.vehicle} link={fleet} />
                    ) : (
                      <span className="text-muted">{t("noVehicle")}</span>
                    )}
                  </Td>
                  <Td label={t("columns.supplier")}>
                    <span className="inline-flex min-w-0 flex-col group-data-stacked/table:@max-cards:items-end">
                      {item.supplier ? (
                        <Name>{item.supplier}</Name>
                      ) : (
                        <span aria-hidden="true">–</span>
                      )}
                      {item.note ? (
                        <bdi className="text-2xs break-words text-muted">{item.note}</bdi>
                      ) : null}
                      {item.purchase ? (
                        <PurchaseLine purchase={item.purchase} link={canOpen(role, "achats")} />
                      ) : null}
                    </span>
                  </Td>
                  <Td label={t("columns.amount")} alignEnd className="whitespace-nowrap">
                    <span className="font-semibold tabular-nums">
                      <Money millimes={item.amount_millimes} />
                    </span>
                  </Td>
                  <Td label={t("columns.receipt")}>
                    <span className="flex flex-wrap items-center gap-2 group-data-stacked/table:@max-cards:justify-end">
                      {item.receipts.length === 0 ? (
                        <Badge tone="warning">{t("noReceipt")}</Badge>
                      ) : (
                        item.receipts.map((r) => (
                          <FileTile
                            key={r.id}
                            button={{ text: t("open"), name: t("openOf", { name: r.name }) }}
                            label={r.name}
                            fileName={r.name}
                            contentType={r.content_type}
                            load={() =>
                              openLibraryDocument(
                                fileClient,
                                { source: "upload", id: r.id },
                                locale,
                              )
                            }
                            failureText={(failure) => failures(failure)}
                          />
                        ))
                      )}
                      {attaches ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={t("attachLabel", words)}
                          onClick={() => onAttach(item)}
                        >
                          {t("attach")}
                        </Button>
                      ) : null}
                    </span>
                  </Td>
                  {writes ? (
                    <Td alignEnd>
                      {item.editable ? (
                        <span className="flex flex-wrap justify-end gap-1">
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label={t("editOf", words)}
                            onClick={() => onEdit(item)}
                          >
                            {actions("edit")}
                          </Button>
                          <Button
                            size="sm"
                            variant="danger"
                            aria-label={t("removeOf", words)}
                            onClick={() => onRemove(item)}
                          >
                            {actions("remove")}
                          </Button>
                        </span>
                      ) : item.vehicle && item.mileage_km !== null ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={t("correctKmOf", words)}
                          onClick={() => onCorrect(item)}
                        >
                          {t("correctKm")}
                        </Button>
                      ) : null}
                    </Td>
                  ) : null}
                </Tr>
              );
            })}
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

/** GES-10: the supplier purchase that covers the expense; a link for those who open the purchases. */
function PurchaseLine({
  purchase,
  link,
}: {
  purchase: NonNullable<FleetExpense["purchase"]>;
  link: boolean;
}) {
  const t = useTranslations("backoffice.fleet.expenses");
  const text = t.rich("purchase", {
    what: () => (
      <>
        <Name>{purchase.supplier}</Name>
        {purchase.reference ? (
          <>
            {" · "}
            <bdi dir="ltr">{purchase.reference}</bdi>
          </>
        ) : null}
      </>
    ),
  });
  return link ? (
    <Link
      href={`/achats?${new URLSearchParams({ q: purchase.reference ?? purchase.supplier })}`}
      className={`${LINK} text-2xs break-words`}
    >
      {text}
    </Link>
  ) : (
    <span className="text-2xs break-words text-muted">{text}</span>
  );
}

function RemoveExpense({
  item,
  onClose,
  onRemoved,
}: {
  item: FleetExpense;
  onClose: (stale: boolean) => void;
  onRemoved: () => void;
}) {
  const t = useTranslations("backoffice.fleet.expenses");
  const actions = useTranslations("backoffice.fleet.actions");
  const errors = useTranslations("backoffice.fleet.errors");
  const write = useFleetWrite();
  async function confirm() {
    const answer = await write.run((client) => removeExpense(client, item.id));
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
        {t(`categories.${item.category}`)} · <DateOnly value={item.spent_on} style="mediumDate" /> ·{" "}
        <Money millimes={item.amount_millimes} />
      </p>
      <p>{t("removeText")}</p>
    </ConfirmDialog>
  );
}

/** XA10: in a closed month only the km is corrected, so a mistyped one does not block the odometer. Empty removes it. */
function MileageCorrection({
  item,
  onClose,
  onSaved,
}: {
  item: FleetExpense;
  onClose: (stale: boolean) => void;
  onSaved: () => void;
}) {
  const t = useTranslations("backoffice.fleet.expenses");
  const actions = useTranslations("backoffice.fleet.actions");
  const locale = useLocale() as Locale;
  const [km, setKm] = useState(() =>
    item.mileage_km === null ? "" : formatKm(item.mileage_km, locale),
  );
  const write = useFleetWrite();
  const said = useFieldError(write.errors);
  async function submit() {
    const value = km.trim() ? parseKm(km, locale) : null;
    if (km.trim() && value === null) return write.setErrors({ mileage_km: "kmInvalid" });
    const answer = await write.run((client) => correctMileage(client, item.id, value));
    if (answer && !("failed" in answer)) onSaved();
  }
  return (
    <FormDialog
      wide={false}
      title={t("correctKm")}
      submit={actions("save")}
      sending={actions("sending")}
      cancel={actions("cancel")}
      busy={write.busy}
      errors={write.errors}
      problem={write.problem}
      onSubmit={() => void submit()}
      onClose={() => onClose(write.stale.current)}
    >
      <p className="font-semibold text-ink">
        {t(`categories.${item.category}`)} · <DateOnly value={item.spent_on} style="mediumDate" /> ·{" "}
        <Money millimes={item.amount_millimes} />
      </p>
      <p>{t("kmOnly")}</p>
      <Field label={t("mileage")} error={said("mileage_km")}>
        <Input
          inputMode="numeric"
          dir="ltr"
          autoComplete="off"
          value={km}
          onChange={(e) => {
            setKm(e.target.value);
            write.clear();
          }}
        />
      </Field>
    </FormDialog>
  );
}

/** A receipt added later, by those who may (the accountant too), also in a closed month. */
function AttachDialog({
  item,
  onClose,
  onSent,
}: {
  item: FleetExpense;
  onClose: () => void;
  onSent: () => void;
}) {
  const t = useTranslations("backoffice.fleet.expenses");
  const actions = useTranslations("backoffice.fleet.actions");
  const receipt = useReceipt("expense_receipt");
  async function submit() {
    if (await receipt.send(item.id)) onSent();
  }
  return (
    <FormDialog
      title={t("receiptTitle")}
      submit={t("send")}
      sending={t("sendingFile")}
      cancel={actions("cancel")}
      busy={receipt.busy}
      errors={{}}
      problem={null}
      onSubmit={() => void submit()}
      onClose={onClose}
      wide={false}
    >
      <p className="text-ink">
        {t(`categories.${item.category}`)} · <DateOnly value={item.spent_on} style="mediumDate" /> ·{" "}
        <Money millimes={item.amount_millimes} />
      </p>
      <ReceiptPicker receipt={receipt} label={t("receipt")} required />
    </FormDialog>
  );
}
