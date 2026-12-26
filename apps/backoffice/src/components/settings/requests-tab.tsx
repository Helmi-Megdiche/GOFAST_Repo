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
} from "@/lib/settings";
import { ConfirmDialog } from "../confirm-dialog";
import { DateTime, Name } from "../format";
import { MoreFooter, usePagedList } from "../list";
import { HIDE_EMPTY, ViewChips } from "../merchants/shared";
import { Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useSession } from "../session";
import { AllTexts, LocalText, SettingValueText, useSettingName, useSettingStep } from "./shared";

const STACKED_TEXT =
  "group-data-stacked/table:@max-[600px]:block group-data-stacked/table:@max-[600px]:text-start";

const TONES = { pending: "warning", outdated: "neutral", approved: "success" } as const;

/** A33 "Demandes" (DR34, CC3): admin asks, management approves, never its own request. */
export function RequestsTab({
  view,
  version,
  canApprove,
  onView,
  onOpen,
  onChanged,
}: {
  view: ChangeView;
  version: number;
  canApprove: boolean;
  onView: (view: ChangeView) => void;
  /** A dialog opens: the old notice goes, the list stays (a new read would drop its button, where the focus comes back). */
  onOpen: () => void;
  onChanged: (message: string | null) => void;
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
  const [approving, setApproving] = useState<SettingChange | null>(null);
  const close = (message: string | null) => {
    const stale = step.error !== null;
    step.setError(null);
    setApproving(null);
    if (message || stale) onChanged(message);
  };
  async function confirm(id: string) {
    const done = await step.run(id, (client, key) => approveSettingChange(client, id, key));
    if (done) close(r("done"));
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
            onApprove={(change) => {
              onOpen();
              setApproving(change);
            }}
          />
        )}
      </Card>
      <ConfirmDialog
        open={approving !== null}
        title={r("title")}
        confirm={r("confirm")}
        cancel={r("cancel")}
        sending={r("sending")}
        busy={step.busy}
        error={step.error}
        onConfirm={() => approving && void confirm(approving.id)}
        onClose={() => close(null)}
      >
        {approving ? <ApprovalText change={approving} /> : null}
      </ConfirmDialog>
    </div>
  );
}

function ApprovalText({ change }: { change: SettingChange }) {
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
        {change.unit === "texts" ? null : (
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
      {change.unit === "texts" ? (
        // One column: two columns leave a long text a few words wide on a phone.
        <dl className="flex flex-col gap-3 text-ink">
          <div>
            <dt className="text-base font-bold">{r("before")}</dt>
            <dd className="mt-1">
              <AllTexts texts={change.texts_before} />
            </dd>
          </div>
          <div className="border-t border-line pt-3">
            <dt className="text-base font-bold">{r("after")}</dt>
            <dd className="mt-1">
              <AllTexts texts={change.texts_after} empty={request("noTexts")} />
            </dd>
          </div>
        </dl>
      ) : null}
      <p>{r("now")}</p>
      {change.setting === "credit_limit_millimes" ? <p>{r("creditNote")}</p> : null}
      {change.setting.startsWith("promise_") ? <p>{r("promiseNote")}</p> : null}
      {isDeliverySetting(change.setting) ? <p>{a("deliveryNote")}</p> : null}
      {change.unit === "months" && change.value_after !== null ? <p>{r("periodNote")}</p> : null}
    </>
  );
}

function RequestsTable({
  answer,
  view,
  canApprove,
  onApprove,
}: {
  answer: Extract<ListAnswer<SettingChange>, { status: "ok" }>;
  view: ChangeView;
  canApprove: boolean;
  onApprove: (change: SettingChange) => void;
}) {
  const t = useTranslations("backoffice.settings.requests");
  const name = useSettingName();
  const noTexts = useTranslations("backoffice.settings.request")("noTexts");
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
              <Th>{t("approvedBy")}</Th>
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
                    label={change.unit === "texts" ? undefined : t("change")}
                    className={change.unit === "texts" ? STACKED_TEXT : undefined}
                  >
                    {change.unit === "texts" ? (
                      <span className="flex max-w-sm min-w-0 flex-col gap-2">
                        <span className="block text-muted">
                          <span className="block text-2xs font-semibold">{t("before")}</span>
                          <LocalText texts={change.texts_before} />
                        </span>
                        <span className="block">
                          <span className="block text-2xs font-semibold">{t("after")}</span>
                          <LocalText texts={change.texts_after} empty={noTexts} />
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
                  <Td
                    label={status === "approved" ? t("approvedBy") : undefined}
                    className={HIDE_EMPTY}
                  >
                    {status === "approved" ? (
                      <span className="flex flex-col">
                        <Name>{change.approved_by_name ?? t("unknown")}</Name>
                        {change.approved_at ? (
                          <span className="text-2xs text-muted">
                            <DateTime value={change.approved_at} />
                          </span>
                        ) : null}
                      </span>
                    ) : null}
                  </Td>
                  <Td
                    label={can === "approvable" || can === "own" ? t("action") : undefined}
                    className={HIDE_EMPTY}
                  >
                    {can === "approvable" ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        aria-label={t("approveOf", { name: label })}
                        onClick={() => onApprove(change)}
                      >
                        {t("approve")}
                      </Button>
                    ) : can === "own" ? (
                      <span className="text-2xs text-muted">{t("own")}</span>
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
