"use client";

import { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import type { BackofficeRole } from "@fastgo/domain";
import { formatDate, type Locale } from "@fastgo/i18n";
import {
  Badge,
  Button,
  Card,
  Field,
  Icon,
  Input,
  PageHeader,
  Table,
  TBody,
  Td,
  Th,
  THead,
  Tr,
} from "@fastgo/ui";
import { dateOnlyToInstant } from "@/lib/dates";
import { createDocumentKeys } from "@/lib/documents";
import {
  NO_PURCHASE_FILTERS,
  attachesPurchaseFiles,
  PURCHASE_SEARCH_MAX,
  fetchPurchases,
  parsePurchaseFilters,
  purchaseQuery,
  purchaseSearch,
  readsPurchases,
  removePurchase,
  writesPurchases,
  type Purchase,
  type PurchaseFilters,
  type PurchaseQuery,
  type PurchasesAnswer,
} from "@/lib/purchases";
import { DateInput } from "../audit/filters";
import { ConfirmDialog } from "../confirm-dialog";
import { FormDialog, useFleetWrite } from "../fleet/form-dialog";
import { ReceiptPicker, useReceipt } from "../fleet/receipt";
import { PurchaseFiles } from "./purchase-files";
import { Notice } from "../fleet/parts";
import { DateOnly, Money, Name, ltrNumber } from "../format";
import { MoreFooter, usePagedList } from "../list";
import { useRole } from "../merchants/shared";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useCheckList } from "../use-check-list";
import { useAddressFilters } from "../use-address-filters";
import { useSearchField } from "../use-search-field";
import { PurchaseDialog, PurchaseView } from "./purchase-dialog";

type Done = "added" | "addedWithoutFile" | "addedCheckFile" | "saved" | "removed" | "fileAdded";

/**
 * A35 (GES-10, DR02): the supplier purchases. The accountant enters them; Direction, Opérations and Admin read. The filters are in the
 * address; the total and the count are the API's, over all the matches.
 */
export function PurchasesScreen() {
  const role = useRole();
  return role && readsPurchases(role) ? <Purchases role={role} /> : <ForbiddenPage />;
}

function Purchases({ role }: { role: BackofficeRole }) {
  const t = useTranslations("backoffice.purchases");
  const params = useSearchParams();
  const writes = writesPurchases(role);
  const attaches = attachesPurchaseFiles(role);
  const [filters, move] = useAddressFilters(
    parsePurchaseFilters(new URLSearchParams(params.toString())),
    purchaseSearch,
  );
  const [done, setDone] = useState<{ what: Done; seq: number } | null>(null);
  const go = (next: PurchaseFilters, how: "push" | "replace" = "push") => {
    setDone(null);
    move(next, how);
  };
  const field = useSearchField(filters.q, (q) => go({ ...filters, q }, "replace"));
  // What the list on screen answers: the search waits for the typing to stop.
  const shown = { ...filters, q: field.settled };
  const badPeriod = shown.from !== "" && shown.to !== "" && shown.to < shown.from;
  const query = purchaseQuery(shown);
  const { answer, reload, refresh } = useRead(
    async (client): Promise<PurchasesAnswer> =>
      badPeriod ? { status: "rejected" } : fetchPurchases(client, query),
    `purchases ${JSON.stringify(query)}`,
  );
  const [keys] = useState(() => createDocumentKeys());
  const [adding, setAdding] = useState(false);
  const [open, setOpen] = useState<Purchase | null>(null);
  const [removing, setRemoving] = useState<Purchase | null>(null);
  const [attaching, setAttaching] = useState<Purchase | null>(null);
  // The suppliers of the lists read so far, proposed in the form.
  const [suppliers, setSuppliers] = useState<string[]>([]);
  const remember = useCallback((items: Purchase[]) => {
    setSuppliers((known) => {
      const all = new Set([...known, ...items.map((p) => p.supplier)]);
      return all.size === known.length ? known : [...all].sort();
    });
  }, []);
  const said = (what: Done) => {
    setDone((d) => ({ what, seq: (d?.seq ?? 0) + 1 }));
    refresh();
  };
  const closeForm = () => {
    setOpen(null);
    setAdding(false);
  };
  const start = (act: () => void) => {
    setDone(null);
    act();
  };
  const filtered = purchaseSearch(shown) !== "";
  const { held, check } = useCheckList({
    read: answer?.status === "ok",
    reload,
    clear: filtered ? () => go(NO_PURCHASE_FILTERS) : undefined,
  });
  if (answer?.status === "forbidden") return <ForbiddenPage />;
  const editing = writes && open?.editable ? open : null;
  return (
    <>
      <PageHeader
        title={t("title")}
        subtitle={t("subtitle")}
        actions={
          writes ? (
            <Button
              aria-disabled={held || undefined}
              onClick={() => {
                if (!held) start(() => setAdding(true));
              }}
            >
              <Icon name="plus" size="sm" />
              {t("add")}
            </Button>
          ) : null
        }
      />
      <Notice seq={done?.seq ?? 0} text={done ? t(done.what) : null} />
      <div role="group" aria-label={t("filtersLabel")} className="flex min-w-0 flex-col gap-3">
        <div className="grid items-start gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Field label={t("search")} className="sm:col-span-2">
            <Input
              type="search"
              dir="auto"
              autoComplete="off"
              maxLength={PURCHASE_SEARCH_MAX}
              value={field.text}
              onChange={(e) => field.type(e.target.value)}
            />
          </Field>
          {(["from", "to"] as const).map((end) => (
            <Field
              key={end}
              label={t(end)}
              error={end === "to" && badPeriod ? t("badPeriod") : undefined}
            >
              <DateInput
                dir="ltr"
                value={filters[end]}
                onCommit={(day) => go({ ...filters, q: field.settle(), [end]: day }, "replace")}
              />
            </Field>
          ))}
        </div>
        {filtered ? (
          <Button
            size="sm"
            variant="ghost"
            className="self-end"
            onClick={() => go(NO_PURCHASE_FILTERS)}
          >
            {t("clear")}
          </Button>
        ) : null}
      </div>
      {badPeriod ? null : answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : answer.status !== "ok" ? (
        <ReadError message={t("error")} retry={t("retry")} onRetry={reload} />
      ) : (
        <Card flush className="flex flex-col">
          <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 border-b border-line px-5 py-3.5">
            <p className="text-sm text-muted" data-testid="purchase-count">
              {t.rich("count", { count: answer.count, n: ltrNumber })}
            </p>
            <p className="flex items-baseline gap-3" data-testid="purchase-total">
              <span className="text-sm text-muted">{t("total")}</span>
              <span className="text-h4 tabular-nums">
                <Money millimes={answer.totalMillimes} />
              </span>
            </p>
          </div>
          <PurchaseTable
            answer={answer}
            query={query}
            filtered={filtered}
            writes={writes}
            attaches={attaches}
            onAttach={(item) => start(() => setAttaching(item))}
            onItems={remember}
            onOpen={(item) => start(() => setOpen(item))}
            onRemove={(item) => start(() => setRemoving(item))}
          />
        </Card>
      )}
      {writes && (adding || editing) ? (
        <PurchaseDialog
          item={editing}
          suppliers={suppliers}
          keys={keys}
          onClose={(stale, lost) => {
            closeForm();
            if (stale) (lost ? check : refresh)();
          }}
          onCreated={refresh}
          onSaved={(what) => {
            closeForm();
            said(what);
          }}
        />
      ) : open ? (
        <PurchaseView item={open} onClose={() => setOpen(null)} />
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
            said("fileAdded");
          }}
        />
      ) : null}
      {removing ? (
        <RemovePurchase
          item={removing}
          onClose={(stale) => {
            setRemoving(null);
            if (stale) refresh();
          }}
          onRemoved={() => {
            setRemoving(null);
            said("removed");
          }}
        />
      ) : null}
    </>
  );
}

function PurchaseTable({
  answer,
  query,
  filtered,
  writes,
  attaches,
  onAttach,
  onItems,
  onOpen,
  onRemove,
}: {
  answer: Extract<PurchasesAnswer, { status: "ok" }>;
  query: PurchaseQuery;
  filtered: boolean;
  writes: boolean;
  attaches: boolean;
  onAttach: (item: Purchase) => void;
  onItems: (items: Purchase[]) => void;
  onOpen: (item: Purchase) => void;
  onRemove: (item: Purchase) => void;
}) {
  const t = useTranslations("backoffice.purchases");
  const actions = useTranslations("backoffice.fleet.actions");
  const expenses = useTranslations("backoffice.fleet.expenses");
  const locale = useLocale() as Locale;
  const paged = usePagedList<Purchase>(answer, (client, cursor) =>
    fetchPurchases(client, query, cursor),
  );
  useEffect(() => onItems(paged.items));
  return (
    <>
      {paged.items.length === 0 ? (
        <p className="p-5 text-muted">{t(filtered ? "emptyFiltered" : "empty")}</p>
      ) : (
        <Table label={t("caption")} caption={t("caption")} stacked>
          <THead>
            <Tr>
              <Th>{t("columns.day")}</Th>
              <Th>{t("columns.supplier")}</Th>
              <Th>{t("columns.note")}</Th>
              <Th>{t("columns.fleet")}</Th>
              <Th alignEnd>{t("columns.amount")}</Th>
              <Th>{t("columns.files")}</Th>
              <Th>
                <span className="sr-only">{t("columns.actions")}</span>
              </Th>
            </Tr>
          </THead>
          <TBody>
            {paged.items.map((item) => {
              const words = { supplier: item.supplier };
              const day = formatDate(dateOnlyToInstant(item.bought_on), locale, "mediumDate");
              const edits = writes && item.editable;
              return (
                <Tr key={item.id} data-purchase={item.id}>
                  <Td label={t("columns.day")}>
                    <span className="inline-flex flex-col items-start gap-1 group-data-stacked/table:@max-cards:items-end">
                      <span className="whitespace-nowrap">
                        <DateOnly value={item.bought_on} style="mediumDate" />
                      </span>
                      {item.editable ? null : (
                        <Badge tone="neutral" icon="check">
                          {t("closed")}
                        </Badge>
                      )}
                    </span>
                  </Td>
                  <Td label={t("columns.supplier")}>
                    <span className="inline-flex min-w-0 flex-col break-words group-data-stacked/table:@max-cards:items-end">
                      <span className="font-medium">
                        <Name>{item.supplier}</Name>
                      </span>
                      {item.reference ? (
                        <bdi dir="ltr" className="text-2xs break-all text-muted">
                          {item.reference}
                        </bdi>
                      ) : null}
                    </span>
                  </Td>
                  <Td label={t("columns.note")}>
                    {item.note ? (
                      <bdi className="break-words">{item.note}</bdi>
                    ) : (
                      <span aria-hidden="true">–</span>
                    )}
                  </Td>
                  <Td label={t("columns.fleet")}>
                    {item.expenses.length === 0 ? (
                      <span aria-hidden="true">–</span>
                    ) : (
                      <span className="inline-flex flex-col items-start gap-1 group-data-stacked/table:@max-cards:items-end">
                        <span className="text-muted">
                          {t.rich("covered", { count: item.expenses.length, n: ltrNumber })}
                        </span>
                        <span className="whitespace-nowrap tabular-nums">
                          <Money millimes={item.expenses_total_millimes} />
                        </span>
                        {item.expenses_total_millimes > item.amount_millimes ? (
                          <Badge tone="warning" icon="warn">
                            {t("overBadge")}
                          </Badge>
                        ) : null}
                      </span>
                    )}
                  </Td>
                  <Td label={t("columns.amount")} alignEnd className="whitespace-nowrap">
                    <span className="font-semibold tabular-nums">
                      <Money millimes={item.amount_millimes} />
                    </span>
                  </Td>
                  <Td label={t("columns.files")}>
                    <span className="flex flex-col items-start gap-1 group-data-stacked/table:@max-cards:items-end">
                      {item.documents.length ? (
                        <PurchaseFiles files={item.documents} />
                      ) : (
                        <span aria-hidden="true">–</span>
                      )}
                      {attaches ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={t("attachLabel", { ...words, day })}
                          onClick={() => onAttach(item)}
                        >
                          {expenses("attach")}
                        </Button>
                      ) : null}
                    </span>
                  </Td>
                  <Td alignEnd>
                    <span className="flex flex-wrap justify-end gap-1">
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={t(edits ? "editOf" : "viewOf", words)}
                        onClick={() => onOpen(item)}
                      >
                        {edits ? actions("edit") : t("view")}
                      </Button>
                      {edits ? (
                        <Button
                          size="sm"
                          variant="danger"
                          aria-label={t("removeOf", words)}
                          onClick={() => onRemove(item)}
                        >
                          {actions("remove")}
                        </Button>
                      ) : null}
                    </span>
                  </Td>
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

function RemovePurchase({
  item,
  onClose,
  onRemoved,
}: {
  item: Purchase;
  onClose: (stale: boolean) => void;
  onRemoved: () => void;
}) {
  const t = useTranslations("backoffice.purchases");
  const actions = useTranslations("backoffice.fleet.actions");
  const errors = useTranslations("backoffice.fleet.errors");
  const write = useFleetWrite();
  async function confirm() {
    const answer = await write.run((client) => removePurchase(client, item.id));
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
        <Name>{item.supplier}</Name> · <DateOnly value={item.bought_on} style="mediumDate" /> ·{" "}
        <Money millimes={item.amount_millimes} />
      </p>
      <p>{t("removeText")}</p>
    </ConfirmDialog>
  );
}

/** A file added later, by those who may, also in a closed month. */
function AttachDialog({
  item,
  onClose,
  onSent,
}: {
  item: Purchase;
  onClose: () => void;
  onSent: () => void;
}) {
  const t = useTranslations("backoffice.purchases");
  const actions = useTranslations("backoffice.fleet.actions");
  const sending = useTranslations("backoffice.fleet.expenses");
  const kinds = useTranslations("backoffice.documents.kinds");
  const receipt = useReceipt("purchase_document");
  async function submit() {
    if (await receipt.send(item.id)) onSent();
  }
  return (
    <FormDialog
      title={t("attachTitle")}
      submit={t("send")}
      sending={sending("sendingFile")}
      cancel={actions("cancel")}
      busy={receipt.busy}
      errors={{}}
      problem={null}
      onSubmit={() => void submit()}
      onClose={onClose}
      wide={false}
    >
      <p className="text-ink">
        <Name>{item.supplier}</Name> · <DateOnly value={item.bought_on} style="mediumDate" /> ·{" "}
        <Money millimes={item.amount_millimes} />
      </p>
      <ReceiptPicker receipt={receipt} label={kinds("purchase_document")} required />
    </FormDialog>
  );
}
