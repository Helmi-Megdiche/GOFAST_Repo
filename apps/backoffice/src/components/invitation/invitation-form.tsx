"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, CodeInput, Field, Input, Ltr } from "@fastgo/ui";
import {
  acceptInvitation,
  acceptOutcome,
  formProblems,
  type FormProblems,
  type InvitationOutcome,
  type InvitationSetup,
} from "@/lib/invitation";
import { Name } from "../format";
import { useSession } from "../session";
import { Authenticator } from "./authenticator";

type Notice = { kind: "unavailable" } | { kind: "wait"; seconds: number } | null;

/** Password twice and the 6 digits (T60). What was typed stays after a cut; only a refused code is emptied. */
export function InvitationForm({
  token,
  setup,
  onDone,
  onGone,
}: {
  token: string;
  setup: InvitationSetup;
  onDone: () => void;
  onGone: () => void;
}) {
  const t = useTranslations("backoffice.invitation");
  const roles = useTranslations("backoffice.roles");
  const { client } = useSession();
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [code, setCode] = useState("");
  const [shown, setShown] = useState(false);
  const [problems, setProblems] = useState<FormProblems & { short?: boolean }>({});
  const [notice, setNotice] = useState<Notice>(null);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const alert = useRef<HTMLDivElement>(null);
  const passwordInput = useRef<HTMLInputElement>(null);
  const codeInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (notice) alert.current?.focus();
  }, [notice]);

  function refused(outcome: InvitationOutcome) {
    if (outcome.kind === "ok") return onDone();
    if (outcome.kind === "gone") return onGone();
    if (outcome.kind === "passwordTooShort") {
      setProblems({ short: true });
      passwordInput.current?.focus();
    } else if (outcome.kind === "codeInvalid") {
      setCode("");
      setProblems({ code: "codeInvalid" });
      codeInput.current?.focus();
    } else if (outcome.kind === "wait") setNotice(outcome);
    else setNotice({ kind: "unavailable" });
  }

  async function submit(event?: FormEvent) {
    event?.preventDefault();
    if (sending.current) return;
    setNotice(null);
    const found = formProblems(password, confirm, code);
    setProblems(found ?? {});
    if (found) return;
    sending.current = true;
    setBusy(true);
    const outcome = acceptOutcome(await acceptInvitation(client, { token, password, code }));
    sending.current = false;
    setBusy(false);
    refused(outcome);
  }

  const type = shown ? "text" : "password";
  return (
    <form noValidate onSubmit={(e) => void submit(e)} className="flex min-w-0 flex-col gap-4">
      <h1 className="text-d3">{t("title")}</h1>
      <div>
        <p className="text-h4">
          {setup.name
            ? t.rich("hello", { name: () => <Name>{setup.name}</Name> })
            : t("helloNoName")}
        </p>
        <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
          <dt className="text-muted">{t("email")}</dt>
          <dd className="break-all">
            <Ltr>{setup.email}</Ltr>
          </dd>
          <dt className="text-muted">{t("role")}</dt>
          <dd>{roles(setup.role)}</dd>
        </dl>
      </div>
      <Authenticator uri={setup.otpauth_uri} secret={setup.secret} />
      <Field
        label={t("password")}
        error={
          problems.password
            ? t("errors.required")
            : problems.short
              ? t("errors.passwordTooShort")
              : undefined
        }
      >
        <Input
          ref={passwordInput}
          type={type}
          dir="ltr"
          autoComplete="new-password"
          maxLength={200}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </Field>
      <Field label={t("confirm")} error={problems.confirm ? t("errors.mismatch") : undefined}>
        <Input
          type={type}
          dir="ltr"
          autoComplete="new-password"
          maxLength={200}
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
        />
      </Field>
      <Button
        size="sm"
        variant="ghost"
        className="self-start"
        aria-pressed={shown}
        onClick={() => setShown((s) => !s)}
      >
        {t(shown ? "hide" : "show")}
      </Button>
      <Field
        label={t("code")}
        hint={t("codeHint")}
        error={problems.code ? t("errors.codeInvalid") : undefined}
      >
        <CodeInput
          ref={codeInput}
          length={6}
          value={code}
          onValueChange={setCode}
          invalid={Boolean(problems.code)}
        />
      </Field>
      <div ref={alert} tabIndex={-1} className="outline-none">
        {notice ? (
          <Alert tone="error">
            {notice.kind === "wait" ? (
              t("errors.wait", { seconds: notice.seconds })
            ) : (
              <>
                <p>{t("errors.unavailable")}</p>
                <Button
                  size="sm"
                  variant="secondary"
                  className="mt-2"
                  onClick={() => void submit()}
                >
                  {t("errors.retry")}
                </Button>
              </>
            )}
          </Alert>
        ) : null}
      </div>
      <Button type="submit" size="lg" aria-disabled={busy || undefined} className="w-full">
        {busy ? t("busy") : t("submit")}
      </Button>
    </form>
  );
}
