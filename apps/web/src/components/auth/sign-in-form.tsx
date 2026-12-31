"use client";

import { waitText } from "@/lib/auth/wait";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { useTranslations } from "next-intl";
import { Alert, Button, Checkbox, Field, Input, PasswordInput } from "@fastgo/ui";
import { Link, useRouter } from "@/i18n/navigation";
import { sharedAuthPort } from "@/lib/data";
import { useErrorMessage } from "@/lib/forms/use-error-message";
import { afterSignInPath, withNext } from "@/lib/auth/next";
import { signInSchema } from "@/lib/order/schemas";
import { GoogleSignIn, OrDivider } from "./google-sign-in";

type Values = { identifier: string; password: string; remember: boolean };

/** W18 (ESP-01). Wrong password and unknown account give the same message (decision 16). */
export function SignInForm({ next }: { next: string | null }) {
  const t = useTranslations("auth.signIn");
  const n = useTranslations("auth.notices");
  const c = useTranslations("common");
  const auth = sharedAuthPort();
  const message = useErrorMessage();
  const router = useRouter();
  const alertRef = useRef<HTMLDivElement>(null);
  // Counts failed attempts: each one moves the focus to the message again.
  const [failures, setFailures] = useState(0);
  const [outcome, setOutcome] = useState<
    { kind: "invalid" } | { kind: "unavailable" } | { kind: "wait"; until: number } | null
  >(null);
  const [now, setNow] = useState(() => Date.now());
  const waiting = outcome?.kind === "wait" ? outcome.until : null;
  useEffect(() => {
    if (waiting == null) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [waiting]);
  useEffect(() => {
    if (failures > 0) alertRef.current?.focus();
  }, [failures]);
  const { register, handleSubmit, formState } = useForm<Values>({
    resolver: zodResolver(signInSchema),
    defaultValues: { identifier: "", password: "", remember: false },
  });
  const { errors, isSubmitting } = formState;
  // The button is only aria-disabled while busy (it stays focusable), so the handler refuses a
  // second submit itself. A ref, not isSubmitting: a double click arrives before the re-render.
  const busy = useRef(false);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (busy.current) return;
    busy.current = true;
    let signedIn = false;
    try {
      await handleSubmit(async (values) => {
        const result = await auth.signIn(values.identifier, values.password);
        if (result.status === "ok") {
          signedIn = true;
          // R902: the page opens in the language saved on the account.
          router.push(afterSignInPath(next, result.session), { locale: result.locale });
          return;
        }
        if (result.status === "wait") {
          setNow(Date.now());
          setOutcome({ kind: "wait", until: Date.parse(result.retryAt) });
        } else if (result.status === "unavailable") setOutcome({ kind: "unavailable" });
        else setOutcome({ kind: "invalid" });
        setFailures((count) => count + 1);
      })(event);
    } finally {
      // Stays busy after a success, while the next page loads; free again if signIn threw.
      if (!signedIn) busy.current = false;
    }
  }

  return (
    <>
      <h1 className="text-d3">{t("title")}</h1>
      {auth.googleAvailable ? (
        <>
          <GoogleSignIn next={next} />
          <OrDivider />
        </>
      ) : null}
      <form
        noValidate
        method="post"
        onSubmit={(event) => void onSubmit(event)}
        className="flex flex-col gap-4"
      >
        {failures > 0 ? (
          <div ref={alertRef} tabIndex={-1} className="outline-none">
            <Alert tone="error">
              {outcome?.kind === "wait"
                ? waitText(outcome.until - now, n)
                : outcome?.kind === "unavailable"
                  ? n("unavailable")
                  : t("invalid")}
            </Alert>
          </div>
        ) : null}
        {/* SEC4 (R101): said to everyone, before anything is typed, so it tells nothing about an account. */}
        <Field
          label={t("identifier")}
          hint={t("identifierHint")}
          error={message(errors.identifier?.message)}
          required
        >
          <Input
            {...register("identifier")}
            autoComplete="username"
            dir="auto"
            placeholder="+216 20 000 000"
          />
        </Field>
        <Field label={t("password")} error={message(errors.password?.message)} required>
          <PasswordInput
            {...register("password")}
            autoComplete="current-password"
            showLabel={c("showPassword")}
            hideLabel={c("hidePassword")}
          />
        </Field>
        <div className="flex flex-wrap items-center justify-between gap-3">
          {auth.rememberMe ? (
            <Checkbox id="sign-in-remember" label={t("remember")} {...register("remember")} />
          ) : (
            <span />
          )}
          <Link
            href={withNext("/mot-de-passe", next)}
            className="text-sm font-semibold text-orange-dark"
          >
            {t("forgot")}
          </Link>
        </div>
        <Button type="submit" size="lg" fullWidth aria-disabled={isSubmitting || undefined}>
          {isSubmitting ? t("submitting") : t("submit")}
        </Button>
      </form>
      <p className="text-center text-sm">
        {t("noAccount")}{" "}
        <Link href={withNext("/inscription", next)} className="font-semibold text-orange-dark">
          {t("signUp")}
        </Link>
      </p>
    </>
  );
}
