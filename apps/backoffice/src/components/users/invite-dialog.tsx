"use client";

import { useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { localeLabels, switcherOrder, type Locale } from "@fastgo/i18n";
import { Alert, Button, Dialog, Field, Icon, Input, Select } from "@fastgo/ui";
import {
  STAFF_ROLES,
  createUser,
  needsApproval,
  type StaffRole,
  type StaffUser,
} from "@/lib/users";
import { useUnsureText } from "../use-step";
import { useUserStep } from "./shared";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** "Inviter" (DR33). The message after it reads the answer: invited, or waiting for Direction (DR34). */
export function InviteUser({ onDone }: { onDone: (message: string | null) => void }) {
  const t = useTranslations("backoffice.users.invite");
  const roles = useTranslations("backoffice.roles");
  const users = useTranslations("backoffice.users");
  const current = useLocale() as Locale;
  const { busy, error, setError, run } = useUserStep<StaffUser>(useUnsureText());
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<StaffRole | "">("");
  const [locale, setLocale] = useState<Locale>(current);
  const [problem, setProblem] = useState({ name: false, email: false, role: false });
  const [taken, setTaken] = useState(false);
  /** A send was refused or had no answer since the list was read. A change of the e-mail clears `error`, not this. */
  const stale = useRef(false);
  const close = () => {
    const read = stale.current;
    stale.current = false;
    setOpen(false);
    setError(null);
    setTaken(false);
    setProblem({ name: false, email: false, role: false });
    reset();
    if (read) onDone(null);
  };
  const reset = () => {
    setName("");
    setEmail("");
    setRole("");
    setLocale(current);
  };
  async function submit() {
    setTaken(false);
    const next = { name: name.trim() === "", email: !EMAIL.test(email.trim()), role: role === "" };
    setProblem(next);
    if (next.name || next.email || role === "") return;
    const body = { name: name.trim(), email: email.trim(), role, locale };
    const done = await run(
      JSON.stringify(body),
      (client) => createUser(client, body),
      (refusal) => {
        if (refusal === "emailTaken") setTaken(true);
      },
    );
    stale.current = !done;
    if (!done) return;
    reset();
    setOpen(false);
    onDone(t(done.status === "awaiting_approval" ? "waiting" : "sent"));
  }
  return (
    <>
      <Button
        onClick={() => {
          onDone(null);
          setOpen(true);
        }}
      >
        <Icon name="plus" size="sm" />
        {t("action")}
      </Button>
      <Dialog
        open={open}
        onClose={close}
        locked={busy}
        title={t("title")}
        actions={
          <>
            <Button type="submit" variant="ghost" disabled={busy}>
              {t("cancel")}
            </Button>
            <Button onClick={() => void submit()} disabled={busy} aria-busy={busy}>
              {busy ? t("sending") : t("submit")}
            </Button>
          </>
        }
      >
        {open ? (
          <div className="flex flex-col gap-4 text-start">
            <Field label={t("name")} required error={problem.name ? t("nameMissing") : undefined}>
              <Input
                autoComplete="off"
                maxLength={120}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </Field>
            <Field
              label={t("email")}
              required
              error={
                problem.email ? t("emailInvalid") : taken ? users("errors.emailTaken") : undefined
              }
            >
              <Input
                type="email"
                dir="ltr"
                autoComplete="off"
                maxLength={254}
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  if (taken) setError(null);
                  setTaken(false);
                }}
              />
            </Field>
            <Field label={t("role")} required error={problem.role ? t("roleMissing") : undefined}>
              <Select value={role} onChange={(e) => setRole(e.target.value as StaffRole | "")}>
                <option value="">{t("chooseRole")}</option>
                {STAFF_ROLES.map((r) => (
                  <option key={r} value={r}>
                    {roles(r)}
                  </option>
                ))}
              </Select>
            </Field>
            {role !== "" && needsApproval(role) ? <Alert>{users("approvalNote")}</Alert> : null}
            <Field label={t("locale")}>
              <Select value={locale} onChange={(e) => setLocale(e.target.value as Locale)}>
                {switcherOrder.map((code) => (
                  <option key={code} value={code} lang={code}>
                    {localeLabels[code]}
                  </option>
                ))}
              </Select>
            </Field>
            {error && !taken ? <Alert tone="error">{error}</Alert> : null}
          </div>
        ) : null}
      </Dialog>
    </>
  );
}
