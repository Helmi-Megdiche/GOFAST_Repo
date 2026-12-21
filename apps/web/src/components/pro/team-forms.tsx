"use client";

import { useId, useRef, useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Card, Field, Input, Select } from "@fastgo/ui";
import { normalizePhone } from "@fastgo/domain";
import type { TeamInvite, TeamRole } from "@/lib/data/team";
import { emailField, phoneField, type FormErrorCode } from "@/lib/forms/schemas";
import { useErrorMessage } from "@/lib/forms/use-error-message";
import type { Attempt } from "./attempt";

export type InviteValues = TeamInvite;
export type FormOutcome = Attempt<unknown>;

/** The longest name of TeamInvite in the contract. */
const NAME_MAX = 120;
const ROLES: TeamRole[] = ["user", "admin"];

function RoleSelect({ value, onChange }: { value: TeamRole; onChange: (role: TeamRole) => void }) {
  const t = useTranslations("team");
  return (
    <Field label={t("columns.role")} hint={t("roleHint")}>
      <Select value={value} onChange={(event) => onChange(event.target.value as TeamRole)}>
        {ROLES.map((role) => (
          <option key={role} value={role}>
            {t(`roles.${role}`)}
          </option>
        ))}
      </Select>
    </Field>
  );
}

type Errors = { name?: FormErrorCode; phone?: FormErrorCode; email?: FormErrorCode };
type Taken = { phone?: boolean; email?: boolean };

/** "Inviter": name, phone, optional e-mail and role. The person chooses their password later. */
export function InviteForm({
  onSave,
  onCancel,
}: {
  onSave: (values: InviteValues, key: string) => Promise<FormOutcome>;
  onCancel: () => void;
}) {
  const t = useTranslations("team");
  const tErrors = useTranslations("apiErrors");
  const message = useErrorMessage();
  const headingId = useId();
  const nameRef = useRef<HTMLInputElement>(null);
  const phoneRef = useRef<HTMLInputElement>(null);
  const emailRef = useRef<HTMLInputElement>(null);
  // R202: a retry of the same content sends the same key; a changed content takes a new one.
  const sent = useRef<{ key: string; body: string } | null>(null);
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<TeamRole>("user");
  const [errors, setErrors] = useState<Errors>({});
  const [taken, setTaken] = useState<Taken>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const problemOf = (schema: typeof phoneField, value: string) =>
    schema.safeParse(value).error?.issues[0]?.message as FormErrorCode | undefined;

  function show(next: Errors) {
    setErrors(next);
    // The first field in error takes the focus.
    if (next.name) nameRef.current?.focus();
    else if (next.phone) phoneRef.current?.focus();
    else if (next.email) emailRef.current?.focus();
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const next: Errors = {
      name: name.trim() === "" ? "required" : undefined,
      phone: problemOf(phoneField, phone),
      email: email.trim() === "" ? undefined : problemOf(emailField, email),
    };
    setTaken({});
    setFailure(null);
    show(next);
    if (next.name || next.phone || next.email) return;
    const values: InviteValues = {
      name: name.trim(),
      phone: normalizePhone(phone) ?? phone.trim(),
      email: email.trim() || null,
      role,
    };
    const body = JSON.stringify(values);
    if (sent.current?.body !== body) sent.current = { key: crypto.randomUUID(), body };
    setBusy(true);
    const result = await onSave(values, sent.current.key);
    // "ok" and "forbidden" unmount the form; "auth" leaves for sign-in and shows nothing new.
    if (result.status === "ok" || result.status === "forbidden" || result.status === "auth") return;
    setBusy(false);
    if (result.status === "taken") {
      setTaken({
        phone: result.fields.includes("phone"),
        email: result.fields.includes("email"),
      });
      (result.fields.includes("phone") ? phoneRef : emailRef).current?.focus();
    } else if (result.status === "invalid") {
      const server: Errors = {
        name: result.fields.includes("name") ? "required" : undefined,
        phone: result.fields.includes("phone") ? "phoneInvalid" : undefined,
        email: result.fields.includes("email") ? "emailInvalid" : undefined,
      };
      show(server);
      if (!server.name && !server.phone && !server.email) setFailure(tErrors("VALIDATION_FAILED"));
    } else {
      if (result.status === "keyReused") sent.current = null;
      setFailure(result.status === "tooMany" ? t("invite.tooMany") : t("failed"));
    }
  }

  return (
    <form noValidate method="post" aria-labelledby={headingId} onSubmit={onSubmit}>
      <Card className="flex flex-col gap-4">
        <h2 id={headingId} className="text-h4">
          {t("invite.title")}
        </h2>
        <p className="text-sm text-muted">{t("invite.hint")}</p>
        <Field label={t("columns.name")} error={message(errors.name)} required>
          <Input
            ref={nameRef}
            value={name}
            maxLength={NAME_MAX}
            autoComplete="off"
            autoFocus
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <Field
          label={t("columns.phone")}
          error={taken.phone ? t("invite.phoneTaken") : message(errors.phone)}
          required
        >
          <Input
            ref={phoneRef}
            type="tel"
            dir="ltr"
            className="text-start"
            value={phone}
            autoComplete="off"
            onChange={(event) => setPhone(event.target.value)}
          />
        </Field>
        <Field
          label={t("invite.email")}
          error={taken.email ? t("invite.emailTaken") : message(errors.email)}
        >
          <Input
            ref={emailRef}
            type="email"
            dir="ltr"
            value={email}
            autoComplete="off"
            onChange={(event) => setEmail(event.target.value)}
          />
        </Field>
        <RoleSelect value={role} onChange={setRole} />
        {failure ? <Alert tone="error">{failure}</Alert> : null}
        <div className="flex flex-wrap gap-3">
          <Button type="submit" disabled={busy}>
            {t("invite.submit")}
          </Button>
          <Button variant="ghost" onClick={onCancel}>
            {t("cancel")}
          </Button>
        </div>
      </Card>
    </form>
  );
}

/** "Gérer": the role of one person. */
export function RoleForm({
  name,
  role,
  onSave,
  onCancel,
}: {
  name: string;
  role: TeamRole;
  onSave: (role: TeamRole) => Promise<FormOutcome>;
  onCancel: () => void;
}) {
  const t = useTranslations("team");
  const headingId = useId();
  const [value, setValue] = useState(role);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setFailure(null);
    setBusy(true);
    const result = await onSave(value);
    if (["ok", "forbidden", "notFound", "auth"].includes(result.status)) return;
    setBusy(false);
    setFailure(result.status === "lastAdmin" ? t("lastAdmin") : t("failed"));
  }

  return (
    <form noValidate method="post" aria-labelledby={headingId} onSubmit={onSubmit}>
      <Card className="flex flex-col gap-4">
        <h2 id={headingId} className="text-h4">
          {t.rich("role.title", { name: () => <bdi>{name}</bdi> })}
        </h2>
        <RoleSelect value={value} onChange={setValue} />
        {failure ? <Alert tone="error">{failure}</Alert> : null}
        <div className="flex flex-wrap gap-3">
          <Button type="submit" disabled={busy}>
            {t("role.save")}
          </Button>
          <Button variant="ghost" onClick={onCancel}>
            {t("cancel")}
          </Button>
        </div>
      </Card>
    </form>
  );
}
