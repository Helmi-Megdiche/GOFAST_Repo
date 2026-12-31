"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import {
  Alert,
  Badge,
  Button,
  Dialog,
  Icon,
  Ltr,
  Table,
  TBody,
  Td,
  Th,
  THead,
  Tr,
} from "@fastgo/ui";
import { formatPhone } from "@fastgo/domain";
import { formatDate, type Locale } from "@fastgo/i18n";
import { useLoader } from "@/components/account/use-loader";
import { useRouter } from "@/i18n/navigation";
import { merchantPort, sharedAuthPort } from "@/lib/data";
import { clearSessionCopy, sessionOwner, signOut, type Session } from "@/lib/data/session";
import type { TeamMember, TeamRole } from "@/lib/data/team";
import { useSession } from "@/lib/data/use-session";
import { AdminOnly } from "./admin-only";
import { attempt } from "./attempt";
import { LoadError, Loading } from "./load-state";
import { InviteForm, RoleForm, type FormOutcome, type InviteValues } from "./team-forms";

/**
 * P07 (MER6, PRO-01, EX12): the people of the company, for its admins (H5). The list is never copied into component state: every change reloads it.
 */
export function TeamView() {
  const t = useTranslations("team");
  return <AdminOnly message={t("adminOnly")}>{() => <TeamLoader />}</AdminOnly>;
}

function TeamLoader() {
  const t = useTranslations("team");
  const { state, reload } = useLoader(
    (session) =>
      merchantPort()
        .listMembers(session)
        .then((members) => ({ session, members })),
    "team",
  );
  // One's own role can change on this screen: `AdminOnly` is not drawn again for it, the reload after the change draws this.
  const admin = useSession()?.role === "admin";

  if (!admin) return <Alert tone="info">{t("adminOnly")}</Alert>;
  if (state.status === "loading") return <Loading>{t("loading")}</Loading>;
  if (state.status === "error") {
    return <LoadError title={t("error.title")} retry={t("error.retry")} onRetry={reload} />;
  }
  return <Team session={state.data.session} members={state.data.members} reload={reload} />;
}

const DIALOG = {
  oneself: { title: "selfTitle", confirm: "selfConfirm" },
  invite: { title: "inviteTitle", confirm: "inviteConfirm" },
  member: { title: "title", confirm: "confirm" },
} as const;

type Editing = "invite" | { id: string } | null;

function Team({
  session,
  members,
  reload,
}: {
  session: Session;
  members: TeamMember[];
  reload: () => void;
}) {
  const t = useTranslations("team");
  const tErrors = useTranslations("apiErrors");
  const locale = useLocale() as Locale;
  const router = useRouter();
  const [editing, setEditing] = useState<Editing>(null);
  const [removing, setRemoving] = useState<TeamMember | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const focusTitle = () => document.getElementById("team-title")?.focus();
  const nameOf = (member: TeamMember) => member.name ?? t("noName");
  // Removing yourself signs you out at once: the dialog and its button say so.
  const self = removing?.accountId === session.userId;
  // SEC2: an invitation is canceled, not a person removed.
  const dialogText = removing?.status === "invited" ? "invite" : self ? "oneself" : "member";
  const managed =
    editing !== null && editing !== "invite"
      ? (members.find((member) => member.accountId === editing.id) ?? null)
      : null;

  function open(next: Editing) {
    setNotice(null);
    setProblem(null);
    setEditing(next);
  }

  function close(message: string | null) {
    setEditing(null);
    setProblem(null);
    setNotice(message);
    reload();
    focusTitle();
  }

  /** 403: the role changed elsewhere. Ask who we are again, so the screen goes (H5, RV-33). */
  function refused() {
    setEditing(null);
    setNotice(null);
    setProblem(tErrors("ACCESS_DENIED"));
    void sharedAuthPort().refreshSession().then(reload);
  }

  async function invite(values: InviteValues, key: string): Promise<FormOutcome> {
    const result = await attempt(locale, () => merchantPort().inviteMember(session, values, key));
    if (result.status === "ok") {
      // A person removed from this company is back at once; anyone else is invited.
      close(t(result.value.status === "member" ? "invite.done" : "invite.sent"));
    } else if (result.status === "forbidden") refused();
    // The answer may be lost after the save: the list shows what the server has (RV-35).
    else if (result.status === "failed") reload();
    return result;
  }

  async function changeRole(member: TeamMember, role: TeamRole): Promise<FormOutcome> {
    const result = await attempt(locale, () =>
      merchantPort().changeRole(session, member.accountId, role),
    );
    if (result.status === "ok") {
      // One's own role: the session copy must say the new one before the screen is drawn again.
      if (member.accountId === session.userId) await sharedAuthPort().refreshSession();
      close(t("role.saved"));
    } else if (result.status === "forbidden") refused();
    else if (result.status === "notFound") close(t("gone"));
    else if (result.status === "failed") reload();
    return result;
  }

  async function confirmRemove() {
    if (!removing) return;
    const { accountId, status } = removing;
    const result = await attempt(locale, () => merchantPort().removeMember(session, accountId));
    if (result.status === "auth") return;
    if (result.status === "forbidden") return refused();
    if (result.status === "notFound") return close(t("gone"));
    if (result.status !== "ok") {
      setNotice(null);
      setProblem(result.status === "lastAdmin" ? t("lastAdmin") : t("removeFailed"));
      return;
    }
    // Removing oneself ends the session: nothing of the company stays on screen (RV-33).
    if (accountId === session.userId) {
      const { ok } = await sharedAuthPort().signOut();
      // The removal already ended this person's sessions on the server: the copy goes without an answer.
      if (!ok && sessionOwner() === session.userId) {
        signOut();
        clearSessionCopy();
      }
      router.replace("/connexion");
      return;
    }
    close(t(status === "invited" ? "canceled" : "removed"));
  }

  return (
    <div className="flex flex-col gap-4">
      <Button className="self-start" onClick={() => open("invite")}>
        <Icon name="plus" />
        {t("invite.open")}
      </Button>
      <p role="status" className="text-sm font-medium text-success">
        {notice}
      </p>
      {problem ? <Alert tone="error">{problem}</Alert> : null}
      {editing === "invite" ? <InviteForm onSave={invite} onCancel={() => open(null)} /> : null}
      {managed ? (
        <RoleForm
          key={managed.accountId}
          name={nameOf(managed)}
          role={managed.role}
          onSave={(role) => changeRole(managed, role)}
          onCancel={() => open(null)}
        />
      ) : null}

      <Table stacked label={t("tableLabel")} caption={t("tableLabel")}>
        <THead>
          <Tr>
            <Th>{t("columns.name")}</Th>
            <Th>{t("columns.phone")}</Th>
            <Th>{t("columns.email")}</Th>
            <Th>{t("columns.role")}</Th>
            <Th>{t("columns.actions")}</Th>
          </Tr>
        </THead>
        <TBody>
          {members.map((member) => (
            <Tr key={member.accountId}>
              <Td label={t("columns.name")}>
                <span className="flex min-w-0 flex-wrap items-center gap-2">
                  <bdi className="break-words">{nameOf(member)}</bdi>
                  {member.status === "invited" ? (
                    <Badge tone="warning">{t("invited")}</Badge>
                  ) : null}
                  {member.expiresAt ? (
                    <span className="text-sm text-muted">
                      {t("invitedUntil", { date: formatDate(member.expiresAt, locale, "date") })}
                    </span>
                  ) : null}
                </span>
              </Td>
              <Td label={t("columns.phone")}>
                <Ltr className="whitespace-nowrap">{formatPhone(member.phone)}</Ltr>
              </Td>
              <Td label={t("columns.email")}>
                {member.email ? (
                  <Ltr className="min-w-0 break-all">{member.email}</Ltr>
                ) : (
                  <span className="text-muted">{t("noEmail")}</span>
                )}
              </Td>
              <Td label={t("columns.role")}>
                <Badge tone={member.role === "admin" ? "orange" : "neutral"}>
                  {t(`roles.${member.role}`)}
                </Badge>
              </Td>
              <Td label={t("columns.actions")}>
                <span className="flex flex-wrap justify-end gap-2">
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={t("manageLabel", { name: nameOf(member) })}
                    onClick={() => open({ id: member.accountId })}
                  >
                    {t("manage")}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={t("removeLabel", { name: nameOf(member) })}
                    onClick={() => setRemoving(member)}
                  >
                    {t("remove")}
                  </Button>
                </span>
              </Td>
            </Tr>
          ))}
        </TBody>
      </Table>

      <Dialog
        open={removing !== null}
        onClose={() => setRemoving(null)}
        title={t(`removeDialog.${DIALOG[dialogText].title}`)}
        actions={
          <>
            <Button type="submit" variant="ghost" autoFocus>
              {t("removeDialog.keep")}
            </Button>
            <Button type="submit" variant="danger" onClick={confirmRemove}>
              {t(`removeDialog.${DIALOG[dialogText].confirm}`)}
            </Button>
          </>
        }
      >
        <p>
          {self
            ? t("removeDialog.selfText")
            : t.rich(dialogText === "invite" ? "removeDialog.inviteText" : "removeDialog.text", {
                name: () => <bdi>{removing ? nameOf(removing) : ""}</bdi>,
              })}
        </p>
      </Dialog>
    </div>
  );
}
