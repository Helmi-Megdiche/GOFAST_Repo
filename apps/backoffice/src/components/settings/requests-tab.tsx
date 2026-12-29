"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Badge, Button, Card, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import type { ListAnswer } from "@/lib/answers";
import {
  CHANGE_VIEWS,
  approveSettingChange,
  approveState,
  changeState,
  changesQuery,
  fetchSettingChanges,
  type ChangeView,
  type SettingChange,
  isDeliverySetting,
  isKeptSetting,
  refuseSettingChange,
  withdrawSettingChange,
  withdrawState,
} from "@/lib/settings";
import { ConfirmDialog } from "../confirm-dialog";
import { DateTime, Name } from "../format";
import { MoreFooter, usePagedList } from "../list";
import { HIDE_EMPTY, ViewChips } from "../merchants/shared";
import { Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useSession } from "../session";
import {
  AllTexts,
  LocalText,
  SettingValueText,
  useSettingName,
  useSettingStep,
  PointText,
  isWritten,
} from "./shared";

const STACKED_TEXT =
  "group-data-stacked/table:@max-cards:block group-data-stacked/table:@max-cards:text-start";

const TONES = {
  pending: "warning",
  outdated: "neutral",
  approved: "success",
  refused: "danger",
  withdrawn: "neutral",
} as const;

const SEND = {
  approve: approveSettingChange,
  refuse: refuseSettingChange,
  withdraw: withdrawSettingChange,
} as const;
type Decision = keyof typeof SEND;
/** The words of each decision's dialog. */
const DIALOG = {
  approve: { title: "title", confirm: "confirm", sending: "sending", done: "done" },
  refuse: {
    title: "refuseTitle",
    confirm: "refuseConfirm",
    sending: "refusing",
    done: "refused",
  },
  withdraw: {
    title: "withdrawTitle",
    confirm: "withdrawConfirm",
    sending: "withdrawing",
    done: "withdrawn",
  },
} as const;

/** A33 "Demandes" (DR34, CC3): admin asks, management approves or refuses, never its own approval; the asker may withdraw. */
export function RequestsTab({
  view,
  version,
  canApprove,
  canAsk,
  onView,
  onOpen,
  onChanged,
}: {
  view: ChangeView;
  version: number;
  canApprove: boolean;
  canAsk: boolean;
  onView: (view: ChangeView) => void;
  /** A dialog opens: the old notice goes, the list stays (a new read would drop its button, where the focus comes back). */
  onOpen: () => void;
  onChanged: (message: string | null, tone?: "success" | "warning") => void;
}) {
  const t = useTranslations("backoffice.settings");
  const r = useTranslations("backoffice.settings.requests");
  const query = changesQuery(view);
  const { answer, reload } = useRead(
    (client) => fetchSettingChanges(client, query),
    `setting-changes:${view}:${version}`,
  );
  // The step lives here, outside the dialog: a cut keeps its key for the retry (R202).
  const step = useSettingStep<SettingChange>();
  const [open, setOpen] = useState<{ change: SettingChange; decision: Decision } | null>(null);
  const words = DIALOG[open?.decision ?? "approve"];
  const close = (message: string | null, tone?: "success" | "warning") => {
    const stale = step.error !== null;
    step.setError(null);
    setOpen(null);
    if (message || stale) onChanged(message, tone);
  };
  async function confirm({ change, decision }: { change: SettingChange; decision: Decision }) {
    // The decision is part of the attempt: each route needs its own key.
    const done = await step.run(
      `${decision}:${change.id}`,
      (client, key) => SEND[decision](client, change.id, key),
      (refusal) => {
        // Someone decided first: nothing is left to confirm, the list is read again.
        if (refusal !== "notPending") return;
        step.setError(null);
        setOpen(null);
        onChanged(t("errors.notPending"), "warning");
      },
    );
    if (done) close(r(DIALOG[decision].done));
  }
  return (
    <div className="flex flex-col gap-3">
      <ViewChips
        label={r("viewsLabel")}
        views={CHANGE_VIEWS}
        current={view}
        text={(v) => r(`views.${v}`)}
        onPick={onView}
      />
      <Card flush className="flex min-w-0 flex-col">
        {answer === null ? (
          <div className="p-5">
            <Loading>{t("loading")}</Loading>
          </div>
        ) : answer.status !== "ok" ? (
          <div className="p-5">
            <ReadError message={t("error")} retry={t("retry")} onRetry={reload} />
          </div>
        ) : (
          <RequestsTable
            answer={answer}
            view={view}
            canApprove={canApprove}
            canAsk={canAsk}
            onDecide={(change, decision) => {
              onOpen();
              setOpen({ change, decision });
            }}
          />
        )}
      </Card>
      <ConfirmDialog
        destructive={open !== null && open.decision !== "approve"}
        open={open !== null}
        title={r(words.title)}
        confirm={r(words.confirm)}
        cancel={r("cancel")}
        sending={r(words.sending)}
        busy={step.busy}
        error={step.error}
        onConfirm={() => open && void confirm(open)}
        onClose={() => close(null)}
      >
        {open ? <DecisionText change={open.change} decision={open.decision} /> : null}
      </ConfirmDialog>
    </div>
  );
}

function DecisionText({ change, decision }: { change: SettingChange; decision: Decision }) {
  const a = useTranslations("backoffice.settings");
  const r = useTranslations("backoffice.settings.requests");
  const request = useTranslations("backoffice.settings.request");
  const company = request("company");
  const name = useSettingName();
  return (
    <>
      <p className="font-semibold text-ink">{name(change.setting)}</p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-ink">
        {change.company_name ? (
          <>
            <dt>{company}</dt>
            <dd>
              <Name>{change.company_name}</Name>
            </dd>
          </>
        ) : null}
        {isWritten(change.unit) ? null : (
          <>
            <dt>{r("before")}</dt>
            <dd>
              <SettingValueText value={change.value_before} unit={change.unit} />
            </dd>
            <dt>{r("after")}</dt>
            <dd>
              <SettingValueText value={change.value_after} unit={change.unit} />
            </dd>
          </>
        )}
      </dl>
      {isWritten(change.unit) ? (
        // One column: two columns leave a long text a few words wide on a phone.
        <dl className="flex flex-col gap-3 text-ink">
          <div>
            <dt className="text-base font-bold">{r("before")}</dt>
            <dd className="mt-1">
              <AllTexts texts={change.texts_before} address={change.unit === "place"} />
              <PointText point={change.point_before} />
            </dd>
          </div>
          <div className="border-t border-line pt-3">
            <dt className="text-base font-bold">{r("after")}</dt>
            <dd className="mt-1">
              <AllTexts
                texts={change.texts_after}
                empty={request(change.unit === "place" ? "noPlace" : "noTexts")}
                address={change.unit === "place"}
              />
              <PointText point={change.point_after} />
            </dd>
          </div>
        </dl>
      ) : null}
      {decision !== "approve" ? (
        <p className="font-semibold text-ink">{r("keeps")}</p>
      ) : (
        <>
          <p>{r("now")}</p>
          {change.setting === "credit_limit_millimes" ? <p>{r("creditNote")}</p> : null}
          {change.setting.startsWith("promise_") ? <p>{r("promiseNote")}</p> : null}
          {isDeliverySetting(change.setting) ? <p>{a("deliveryNote")}</p> : null}
          {isKeptSetting(change.setting) ? <p>{a("keptNote")}</p> : null}
          {change.unit === "months" && change.value_after !== null ? (
            <p>{r("periodNote")}</p>
          ) : null}
        </>
      )}
    </>
  );
}

function RequestsTable({
  answer,
  view,
  canApprove,
  canAsk,
  onDecide,
}: {
  answer: Extract<ListAnswer<SettingChange>, { status: "ok" }>;
  view: ChangeView;
  canApprove: boolean;
  canAsk: boolean;
  onDecide: (change: SettingChange, decision: Decision) => void;
}) {
  const t = useTranslations("backoffice.settings.requests");
  const name = useSettingName();
  const request = useTranslations("backoffice.settings.request");
  const noTexts = request("noTexts");
  const noPlace = request("noPlace");
  const paged = usePagedList(answer, (client, cursor) =>
    fetchSettingChanges(client, changesQuery(view), cursor),
  );
  const { state } = useSession();
  const me = state.phase === "ready" ? (state.me?.account_id ?? "") : "";
  return (
    <>
      {paged.items.length === 0 ? (
        <p className="p-5 text-muted">{t("empty")}</p>
      ) : (
        <Table label={t("caption")} caption={t("caption")} stacked>
          <THead>
            <Tr>
              <Th>{t("setting")}</Th>
              <Th>{t("change")}</Th>
              <Th>{t("asked")}</Th>
              <Th>{t("state")}</Th>
              <Th>{t("decidedBy")}</Th>
              <Th>
                <span className="sr-only">{t("action")}</span>
              </Th>
            </Tr>
          </THead>
          <TBody>
            {paged.items.map((change) => {
              const status = changeState(change);
              const can = canApprove ? approveState(change, me) : "none";
              const label = name(change.setting);
              const open = status === "pending" || status === "outdated";
              const refusable = canApprove && open;
              const withdrawable = canAsk && withdrawState(change, me);
              const acts = can === "approvable" || can === "own" || refusable || withdrawable;
              const closed = status === "refused" || status === "withdrawn";
              const by = closed ? change.closed_by_name : change.approved_by_name;
              const at = closed ? change.closed_at : change.approved_at;
              const decidedLabel =
                status === "approved"
                  ? t("approvedBy")
                  : status === "refused"
                    ? t("refusedBy")
                    : status === "withdrawn"
                      ? t("withdrawnBy")
                      : undefined;
              return (
                <Tr key={change.id} data-change={change.id}>
                  <Td label={t("setting")}>
                    <span className="flex min-w-0 flex-col">
                      <span className="font-semibold">{label}</span>
                      {change.company_name ? (
                        <span className="text-2xs text-muted">
                          <Name>{change.company_name}</Name>
                        </span>
                      ) : null}
                    </span>
                  </Td>
                  <Td
                    // A text takes the whole width of a stacked row, and names its own two halves.
                    label={isWritten(change.unit) ? undefined : t("change")}
                    className={isWritten(change.unit) ? STACKED_TEXT : undefined}
                  >
                    {isWritten(change.unit) ? (
                      <span className="flex max-w-sm min-w-0 flex-col gap-2">
                        <span className="block text-muted">
                          <span className="block text-2xs font-semibold">{t("before")}</span>
                          <LocalText texts={change.texts_before} />
                          <PointText point={change.point_before} />
                        </span>
                        <span className="block">
                          <span className="block text-2xs font-semibold">{t("after")}</span>
                          <LocalText
                            texts={change.texts_after}
                            empty={change.unit === "place" ? noPlace : noTexts}
                          />
                          <PointText point={change.point_after} />
                        </span>
                      </span>
                    ) : (
                      <span className="inline-flex flex-wrap items-center gap-1.5">
                        <SettingValueText value={change.value_before} unit={change.unit} />
                        <span aria-hidden="true" className="inline-block rtl:rotate-180">
                          →
                        </span>
                        <span className="font-semibold">
                          <SettingValueText value={change.value_after} unit={change.unit} />
                        </span>
                      </span>
                    )}
                  </Td>
                  <Td label={t("asked")}>
                    <span className="flex flex-col">
                      <Name>{change.requested_by_name ?? t("unknown")}</Name>
                      <span className="text-2xs text-muted">
                        <DateTime value={change.requested_at} />
                      </span>
                    </span>
                  </Td>
                  <Td label={t("state")}>
                    <span className="flex flex-col items-start gap-1">
                      <Badge tone={TONES[status]}>{t(`states.${status}`)}</Badge>
                      {status === "outdated" ? (
                        <span className="max-w-56 text-2xs text-muted">{t("outdatedText")}</span>
                      ) : null}
                    </span>
                  </Td>
                  <Td label={decidedLabel} className={HIDE_EMPTY}>
                    {decidedLabel ? (
                      <span className="flex flex-col">
                        <Name>{by ?? t("unknown")}</Name>
                        {at ? (
                          <span className="text-2xs text-muted">
                            <DateTime value={at} />
                          </span>
                        ) : null}
                      </span>
                    ) : null}
                  </Td>
                  <Td label={acts ? t("action") : undefined} className={HIDE_EMPTY}>
                    {acts ? (
                      <span className="inline-flex flex-wrap items-center gap-2 xl:flex-nowrap">
                        {can === "approvable" ? (
                          <Button
                            size="sm"
                            variant="secondary"
                            aria-label={t("approveOf", { name: label })}
                            onClick={() => onDecide(change, "approve")}
                          >
                            {t("approve")}
                          </Button>
                        ) : can === "own" ? (
                          <span className="text-2xs text-muted">{t("own")}</span>
                        ) : null}
                        {refusable ? (
                          <Button
                            size="sm"
                            variant="danger"
                            aria-label={t("refuseOf", { name: label })}
                            onClick={() => onDecide(change, "refuse")}
                          >
                            {t("refuse")}
                          </Button>
                        ) : null}
                        {withdrawable ? (
                          <Button
                            size="sm"
                            variant="danger"
                            aria-label={t("withdrawOf", { name: label })}
                            onClick={() => onDecide(change, "withdraw")}
                          >
                            {t("withdraw")}
                          </Button>
                        ) : null}
                      </span>
                    ) : null}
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
