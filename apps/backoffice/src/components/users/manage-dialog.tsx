"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Dialog, Field, Input, Select } from "@fastgo/ui";
import {
  STAFF_ROLES,
  fetchRoleChanges,
  needsApproval,
  patchOf,
  updateUser,
  type StaffRole,
  type StaffUser,
  type StaffUserUpdate,
} from "@/lib/users";
import { Name } from "../format";
import { useSession } from "../session";
import { useUserStep } from "./shared";

/**
 * "Gérer" (DR33): name and role, and the access. `onClose(message, stale)`: `stale` after a refusal or a cut, as the list may be out of
 * date. One's own role and access are closed (the API refuses them).
 */
export function ManageDialog({
  user,
  open,
  onClose,
}: {
  user: StaffUser;
  open: boolean;
  onClose: (message: string | null, stale: boolean) => void;
}) {
  const t = useTranslations("backoffice.users.edit");
  const users = useTranslations("backoffice.users");
  const roles = useTranslations("backoffice.roles");
  const { state } = useSession();
  const own = state.phase === "ready" && state.me?.account_id === user.id;
  const { busy, error, setError, run, client } = useUserStep<StaffUser>();
  const [name, setName] = useState(user.name ?? "");
  const [role, setRole] = useState<StaffRole>(user.role);
  const [missing, setMissing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const stale = error !== null;
  // An open account keeps its role while a request waits; asking for that role again cancels the request.
  const pending =
    user.status === "active" || user.status === "invited" ? user.pending_role_change : null;

  async function send(body: StaffUserUpdate, message: (answer: StaffUser) => string) {
    const done = await run(JSON.stringify(body), (client) => updateUser(client, user.id, body));
    if (done) onClose(message(done), false);
  }
  // Read first: once Direction has decided, "the role already held" would ask for a new change instead of canceling this one.
  async function cancelRequest(id: string) {
    const read = await fetchRoleChanges(client, { status: ["pending"] });
    if (read.status === "ok" && !read.nextCursor && !read.items.some((c) => c.id === id))
      return setError(t("requestGone"));
    const body = { role: user.role };
    const done = await run(JSON.stringify(body), (c) => updateUser(c, user.id, body));
    if (!done) return;
    if (done.role === user.role && !done.pending_role_change)
      return onClose(t("requestCanceled"), false);
    setError(t("requestGone"));
  }
  function save() {
    setMissing(name.trim() === "");
    if (name.trim() === "") return;
    const patch = patchOf(user, name, role);
    if (!patch) return onClose(null, stale);
    void send(patch, (answer) => {
      if (!patch.role) return t("saved");
      const waits =
        answer.status === "awaiting_approval" ||
        answer.pending_role_change?.role_after === patch.role;
      return t(waits ? "roleWaits" : "roleChanged");
    });
  }
  return (
    <Dialog
      open={open}
      onClose={() => {
        if (open) onClose(null, stale);
      }}
      locked={busy}
      title={t("title")}
      actions={
        removing ? (
          <>
            <Button variant="ghost" autoFocus disabled={busy} onClick={() => setRemoving(false)}>
              {t("keep")}
            </Button>
            <Button
              variant="danger"
              disabled={busy}
              aria-busy={busy}
              onClick={() => void send({ active: false }, () => t("removed"))}
            >
              {busy ? t("sending") : t("removeConfirm")}
            </Button>
          </>
        ) : (
          <>
            <Button type="submit" variant="ghost" disabled={busy}>
              {t("close")}
            </Button>
            <Button onClick={save} disabled={busy} aria-busy={busy}>
              {busy ? t("sending") : t("save")}
            </Button>
          </>
        )
      }
    >
      <div className="flex flex-col gap-4 text-start">
        {removing ? (
          <p>
            {t.rich("removeText", {
              name: () => <Name>{user.name ?? users("noName")}</Name>,
            })}
          </p>
        ) : (
          <>
            <Field label={t("name")} error={missing ? t("nameMissing") : undefined}>
              <Input maxLength={120} value={name} onChange={(e) => setName(e.target.value)} />
            </Field>
            <Field label={t("role")} hint={own ? t("own") : undefined}>
              <Select
                value={role}
                disabled={own}
                onChange={(e) => setRole(e.target.value as StaffRole)}
              >
                {STAFF_ROLES.map((r) => (
                  <option key={r} value={r}>
                    {roles(r)}
                  </option>
                ))}
              </Select>
            </Field>
            {pending && !own ? (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p>{t("pending", { role: roles(pending.role_after) })}</p>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  onClick={() => void cancelRequest(pending.id)}
                >
                  {t("cancelRequest")}
                </Button>
              </div>
            ) : null}
            {!own && (needsApproval(user.role) || needsApproval(role)) ? (
              <Alert>{users("approvalNote")}</Alert>
            ) : null}
            {own ? null : (
              <div className="flex flex-col items-start gap-1.5">
                <span className="text-xs font-medium text-ink">{t("access")}</span>
                {user.status === "disabled" ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busy}
                    onClick={() =>
                      void send({ active: true }, (answer) =>
                        t(answer.status === "awaiting_approval" ? "roleWaits" : "given"),
                      )
                    }
                  >
                    {t("give")}
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={busy}
                    onClick={() => setRemoving(true)}
                  >
                    {t("remove")}
                  </Button>
                )}
              </div>
            )}
          </>
        )}
        {error ? <Alert tone="error">{error}</Alert> : null}
      </div>
    </Dialog>
  );
}
