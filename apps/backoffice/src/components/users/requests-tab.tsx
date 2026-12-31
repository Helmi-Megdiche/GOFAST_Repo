"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import {
  Alert,
  Badge,
  Button,
  Card,
  Dialog,
  Ltr,
  Table,
  TBody,
  Td,
  Th,
  THead,
  Tr,
} from "@fastgo/ui";
import type { ListAnswer } from "@/lib/answers";
import {
  CHANGE_VIEWS,
  approvalState,
  approveRoleChange,
  fetchRoleChanges,
  refuseRoleChange,
  roleChangeQuery,
  type ChangeView,
  type RoleChange,
} from "@/lib/users";
import { DateTime, Name } from "../format";
import { MoreFooter, usePagedList } from "../list";
import { HIDE_EMPTY, ViewChips } from "../merchants/shared";
import { Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useSession } from "../session";
import { useUserStep } from "./shared";

const STATE_TONE = {
  pending: "warning",
  approved: "success",
  refused: "danger",
  canceled: "neutral",
} as const;

type Decision = "approve" | "refuse";
const SEND = { approve: approveRoleChange, refuse: refuseRoleChange };
const DIALOG = {
  approve: { title: "title", text: "text", confirm: "confirm", done: "done" },
  refuse: { title: "refuseTitle", text: "refuseText", confirm: "refuseConfirm", done: "refused" },
} as const;

/** The role requests (DR34, CC3): admin reads them, management approves or refuses, never its own nor about itself. */
export function RequestsTab({
  view,
  version,
  canApprove,
  onView,
  onChanged,
}: {
  view: ChangeView;
  version: number;
  canApprove: boolean;
  onView: (view: ChangeView) => void;
  onChanged: (message: string | null) => void;
}) {
  const t = useTranslations("backoffice.users");
  const r = useTranslations("backoffice.users.requests");
  const query = roleChangeQuery(view);
  const { answer, reload } = useRead(
    (client) => fetchRoleChanges(client, query),
    `role-changes:${view}:${version}`,
  );
  // The step lives here, outside the dialog: a cut keeps its key for the retry (R202).
  const step = useUserStep<RoleChange>();
  const [open, setOpen] = useState<{ change: RoleChange; decision: Decision } | null>(null);
  const approving = open?.change ?? null;
  const words = DIALOG[open?.decision ?? "approve"];
  const close = (message: string | null) => {
    const stale = step.error !== null;
    step.setError(null);
    setOpen(null);
    if (message || stale) onChanged(message);
  };
  async function confirm({ change, decision }: { change: RoleChange; decision: Decision }) {
    // The decision is part of the attempt: each route needs its own key.
    const done = await step.run(`${decision}:${change.id}`, (client, key) =>
      SEND[decision](client, change.id, key),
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
            onDecide={(change, decision) => {
              onChanged(null);
              setOpen({ change, decision });
            }}
          />
        )}
      </Card>
      <Dialog
        open={approving !== null}
        onClose={() => {
          if (approving) close(null);
        }}
        locked={step.busy}
        title={r(words.title)}
        actions={
          <>
            <Button type="submit" variant="ghost" autoFocus disabled={step.busy}>
              {r("cancel")}
            </Button>
            <Button
              variant={open?.decision === "refuse" ? "danger" : "primary"}
              onClick={() => open && void confirm(open)}
              disabled={step.busy}
              aria-busy={step.busy}
            >
              {step.busy ? r("sending") : r(words.confirm)}
            </Button>
          </>
        }
      >
        {approving ? (
          <div className="flex flex-col gap-3 text-start">
            <p>{r(words.text)}</p>
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-ink">
              <dt>{r("columns.person")}</dt>
              <dd>
                <Name>{approving.user_name ?? r("unknown")}</Name>
              </dd>
              <dt>{t("columns.email")}</dt>
              <dd className="break-all">
                {approving.user_email ? <Ltr>{approving.user_email}</Ltr> : r("unknown")}
              </dd>
              <dt>{r("before")}</dt>
              <dd>
                <RoleName role={approving.role_before} />
              </dd>
              <dt>{r("after")}</dt>
              <dd>
                <RoleName role={approving.role_after} />
              </dd>
            </dl>
            {approving.opens_account && open?.decision === "approve" ? (
              <Alert tone="warning">{r("opensText")}</Alert>
            ) : null}
            {step.error ? <Alert tone="error">{step.error}</Alert> : null}
          </div>
        ) : null}
      </Dialog>
    </div>
  );
}

function RoleName({ role }: { role: RoleChange["role_before"] }) {
  const roles = useTranslations("backoffice.roles");
  const r = useTranslations("backoffice.users.requests");
  return <>{role ? roles(role) : r("none")}</>;
}

function RequestsTable({
  answer,
  view,
  canApprove,
  onDecide,
}: {
  answer: Extract<ListAnswer<RoleChange>, { status: "ok" }>;
  view: ChangeView;
  canApprove: boolean;
  onDecide: (change: RoleChange, decision: Decision) => void;
}) {
  const t = useTranslations("backoffice.users.requests");
  const roles = useTranslations("backoffice.roles");
  const paged = usePagedList(answer, (client, cursor) =>
    fetchRoleChanges(client, roleChangeQuery(view), cursor),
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
              <Th>{t("columns.person")}</Th>
              <Th>{t("columns.change")}</Th>
              <Th>{t("columns.asked")}</Th>
              <Th>{t("columns.state")}</Th>
              <Th>{t("columns.approvedBy")}</Th>
              <Th>
                <span className="sr-only">{t("columns.action")}</span>
              </Th>
            </Tr>
          </THead>
          <TBody>
            {paged.items.map((change) => {
              const can = canApprove ? approvalState(change, me) : "none";
              const name = change.user_name ?? t("unknown");
              return (
                <Tr key={change.id} data-change={change.id}>
                  <Td label={t("columns.person")}>
                    <span className="flex min-w-0 flex-col">
                      <span className="font-semibold">
                        <Name>{name}</Name>
                      </span>
                      {change.user_email ? (
                        <Ltr className="text-2xs break-all text-muted">{change.user_email}</Ltr>
                      ) : null}
                    </span>
                  </Td>
                  <Td label={t("columns.change")}>
                    <span className="flex flex-col items-start gap-1">
                      <span>
                        {t("change", {
                          before: change.role_before ? roles(change.role_before) : t("none"),
                          after: roles(change.role_after),
                        })}
                      </span>
                      {change.opens_account ? <Badge tone="info">{t("opens")}</Badge> : null}
                    </span>
                  </Td>
                  <Td label={t("columns.asked")}>
                    <span className="flex flex-col">
                      <Name>{change.requested_by_name ?? t("unknown")}</Name>
                      <span className="text-2xs text-muted">
                        <DateTime value={change.requested_at} />
                      </span>
                    </span>
                  </Td>
                  <Td label={t("columns.state")}>
                    <Badge tone={STATE_TONE[change.status]}>{t(`state.${change.status}`)}</Badge>
                  </Td>
                  <Td
                    label={change.status === "approved" ? t("columns.approvedBy") : undefined}
                    className={HIDE_EMPTY}
                  >
                    {change.status === "approved" ? (
                      <Name>{change.approved_by_name ?? t("unknown")}</Name>
                    ) : null}
                  </Td>
                  <Td
                    label={can === "none" ? undefined : t("columns.action")}
                    className={HIDE_EMPTY}
                  >
                    {can === "approvable" ? (
                      <span className="flex flex-wrap items-center justify-end gap-2">
                        <Button
                          size="sm"
                          variant="secondary"
                          aria-label={t("approveOf", { name })}
                          onClick={() => onDecide(change, "approve")}
                        >
                          {t("approve")}
                        </Button>
                        <Button
                          size="sm"
                          variant="secondary"
                          aria-label={t("refuseOf", { name })}
                          onClick={() => onDecide(change, "refuse")}
                        >
                          {t("refuse")}
                        </Button>
                      </span>
                    ) : can === "requester" ? (
                      <span className="text-2xs text-muted">{t("own")}</span>
                    ) : can === "self" ? (
                      <span className="text-2xs text-muted">{t("self")}</span>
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
