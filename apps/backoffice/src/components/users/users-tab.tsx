"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { formatDateParts, type Locale } from "@fastgo/i18n";
import { Alert, Badge, Button, Card, Ltr, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import type { ListAnswer } from "@/lib/answers";
import {
  STATUS_VIEWS,
  fetchUsers,
  resendInvitation,
  signInAgo,
  usersQuery,
  type StaffUser,
  type StatusView,
} from "@/lib/users";
import { DateTime, Name, ltrNumber } from "../format";
import { MoreFooter, usePagedList } from "../list";
import { HIDE_EMPTY, ViewChips } from "../merchants/shared";
import { Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useSession } from "../session";
import { ManageDialog } from "./manage-dialog";
import { useUserStep } from "./shared";

const STATUS_TONE = {
  active: "success",
  invited: "info",
  awaiting_approval: "warning",
  disabled: "neutral",
} as const;
const TWO_FACTOR_TONE = { active: "success", to_configure: "warning", locked: "danger" } as const;

export function UsersTabPanel({
  view,
  version,
  onView,
  onChanged,
}: {
  view: StatusView;
  version: number;
  onView: (view: StatusView) => void;
  onChanged: (message: string | null) => void;
}) {
  const t = useTranslations("backoffice.users");
  const query = usersQuery(view);
  const { answer, reload } = useRead(
    (client) => fetchUsers(client, query),
    `users:${view}:${version}`,
  );
  // One dialog per opening (`n`), so nothing of the last person stays.
  const [managed, setManaged] = useState<{ user: StaffUser; n: number; open: boolean } | null>(
    null,
  );
  const resend = useUserStep<StaffUser>();
  async function relaunch(user: StaffUser) {
    onChanged(null);
    const done = await resend.run(user.id, (client) => resendInvitation(client, user.id));
    onChanged(done ? t("resent") : null);
  }
  return (
    <div className="flex flex-col gap-3">
      <ViewChips
        label={t("viewsLabel")}
        views={STATUS_VIEWS}
        current={view}
        text={(v) => t(`views.${v}`)}
        onPick={onView}
      />
      {resend.error ? <Alert tone="error">{resend.error}</Alert> : null}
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
          <UsersTable
            answer={answer}
            view={view}
            busy={resend.busy}
            onResend={(u) => void relaunch(u)}
            onManage={(user) => {
              resend.setError(null);
              onChanged(null);
              setManaged((m) => ({ user, n: (m?.n ?? 0) + 1, open: true }));
            }}
          />
        )}
      </Card>
      {managed ? (
        <ManageDialog
          key={managed.n}
          user={managed.user}
          open={managed.open}
          onClose={(message, stale) => {
            setManaged((m) => m && { ...m, open: false });
            if (message || stale) onChanged(message);
          }}
        />
      ) : null}
    </div>
  );
}

function UsersTable({
  answer,
  view,
  busy,
  onResend,
  onManage,
}: {
  answer: Extract<ListAnswer<StaffUser>, { status: "ok" }>;
  view: StatusView;
  busy: boolean;
  onResend: (user: StaffUser) => void;
  onManage: (user: StaffUser) => void;
}) {
  const t = useTranslations("backoffice.users");
  const roles = useTranslations("backoffice.roles");
  const paged = usePagedList(answer, (client, cursor) =>
    fetchUsers(client, usersQuery(view), cursor),
  );
  const me = useSession().state;
  const myId = me.phase === "ready" ? me.me?.account_id : undefined;
  return (
    <>
      {paged.items.length === 0 ? (
        <p className="p-5 text-muted">{t("empty")}</p>
      ) : (
        <Table label={t("caption")} caption={t("caption")} stacked>
          <THead>
            <Tr>
              <Th>{t("columns.name")}</Th>
              <Th>{t("columns.email")}</Th>
              <Th>{t("columns.role")}</Th>
              <Th>{t("columns.twoFactor")}</Th>
              <Th>{t("columns.lastSignIn")}</Th>
              <Th>{t("columns.status")}</Th>
              <Th>
                <span className="sr-only">{t("columns.action")}</span>
              </Th>
            </Tr>
          </THead>
          <TBody>
            {paged.items.map((user) => {
              const name = user.name ?? t("noName");
              return (
                <Tr key={user.id} data-user={user.id}>
                  <Td label={t("columns.name")} className="font-semibold">
                    <Name>{name}</Name>
                  </Td>
                  <Td label={t("columns.email")}>
                    {/* The long address may wrap anywhere; the label of the card must not. */}
                    {user.email ? (
                      <span className="min-w-0 break-all">
                        <Ltr>{user.email}</Ltr>
                      </span>
                    ) : null}
                  </Td>
                  <Td label={t("columns.role")}>
                    <span className="flex flex-col items-start gap-1">
                      <Badge
                        tone={user.id === myId ? "orange" : "neutral"}
                        className="whitespace-normal!"
                      >
                        {roles(user.role)}
                      </Badge>
                      {user.pending_role_change &&
                      user.pending_role_change.role_after !== user.role ? (
                        <span className="text-2xs text-muted">
                          {t("requested", { role: roles(user.pending_role_change.role_after) })}
                        </span>
                      ) : null}
                    </span>
                  </Td>
                  <Td label={t("columns.twoFactor")}>
                    <Badge tone={TWO_FACTOR_TONE[user.two_factor]}>
                      {t(`twoFactor.${user.two_factor}`)}
                    </Badge>
                  </Td>
                  <Td label={t("columns.lastSignIn")}>
                    <LastSignIn value={user.last_sign_in_at} />
                  </Td>
                  <Td label={t("columns.status")}>
                    <Badge tone={STATUS_TONE[user.status]}>{t(`status.${user.status}`)}</Badge>
                  </Td>
                  <Td label={t("columns.action")} className={HIDE_EMPTY}>
                    <span className="flex flex-wrap justify-end gap-2">
                      {user.status === "invited" ? (
                        <Button
                          size="sm"
                          variant="secondary"
                          aria-label={t("resendOf", { name })}
                          disabled={busy}
                          onClick={() => onResend(user)}
                        >
                          {t("resend")}
                        </Button>
                      ) : null}
                      <Button
                        size="sm"
                        variant="secondary"
                        aria-label={t("manageOf", { name })}
                        onClick={() => onManage(user)}
                      >
                        {t("manage")}
                      </Button>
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

/** "Il y a 5 min", "Hier", "Jamais"; the exact time is in the title. */
function LastSignIn({ value }: { value: string | null }) {
  const t = useTranslations("backoffice.users.ago");
  const locale = useLocale() as Locale;
  const [now] = useState(() => new Date());
  const ago = signInAgo(value, now);
  if (value === null) return <span>{t("never")}</span>;
  const exact = formatDateParts(value, locale, "dateTime")
    .map((p) => p.text)
    .join("");
  return (
    <time dateTime={value} title={exact}>
      {ago.kind === "minutes" || ago.kind === "hours" ? (
        t.rich(ago.kind, { count: ago.count, n: ltrNumber })
      ) : ago.kind === "now" || ago.kind === "yesterday" ? (
        t(ago.kind)
      ) : (
        <DateTime value={value} style="date" />
      )}
    </time>
  );
}
