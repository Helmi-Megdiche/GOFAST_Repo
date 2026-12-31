"use client";

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { useLocale, useTranslations } from "next-intl";
import { Alert, Badge, Button, Checkbox, Field, Input, PasswordInput, RadioCard } from "@fastgo/ui";
import { PASSWORD_MIN_LENGTH, maskPhone, newPasswordProblem, normalizePhone } from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import { useNow } from "@/components/order/use-now";
import { Link, useRouter } from "@/i18n/navigation";
import { afterSignInPath } from "@/lib/auth/next";
import { waitText } from "@/lib/auth/wait";
import { sharedAuthPort } from "@/lib/data";
import type { TeamInvitation } from "@/lib/data/ports";
import { useErrorMessage } from "@/lib/forms/use-error-message";
import { joinTeamSchema, phoneOnlySchema } from "@/lib/order/schemas";
import { CodeVerification } from "./code-verification";
import { SignUpRetry } from "./sign-up-retry";

type Step =
  | { name: "phone"; expired?: boolean }
  | { name: "code"; phone: string }
  | { name: "join"; phone: string; checkId: string | undefined; invitations: TeamInvitation[] }
  | { name: "none" }
  | { name: "taken" };

/**
 * SEC2 (PRO-01, R101): an invited person joins the company. The phone, its code, then the company and
 * a password: only then is there an account. The steps live in memory, so a reload starts again.
 */
export function JoinTeam() {
  const t = useTranslations("auth.join");
  const tCode = useTranslations("auth.code");
  const p = useTranslations("auth.newPassword");
  const [step, setStep] = useState<Step>({ name: "phone" });
  const title = useRef<HTMLHeadingElement>(null);
  const first = useRef(true);
  // Each step replaces the last one: the focus goes to its title, not to the page's start.
  useEffect(() => {
    if (first.current) first.current = false;
    else title.current?.focus();
  }, [step]);

  async function open(phone: string, checkId: string | undefined): Promise<ReactNode | void> {
    const result = await sharedAuthPort().openTeamInvitations(phone, checkId);
    if (result.status === "wait" || result.status === "unavailable") {
      return (
        <SignUpRetry
          wait={result.status === "wait" ? Date.parse(result.retryAt) : null}
          onRetry={() => open(phone, checkId)}
        />
      );
    }
    if (result.status === "phoneTaken") setStep({ name: "taken" });
    else if (result.status === "notVerified") setStep({ name: "phone", expired: true });
    else if (result.invitations.length === 0) setStep({ name: "none" });
    else setStep({ name: "join", phone, checkId, invitations: result.invitations });
  }

  const heading = {
    phone: t("title"),
    code: tCode("title"),
    join: t("title"),
    none: t("noneTitle"),
    taken: t("takenTitle"),
  }[step.name];
  const restart = (
    <Button variant="ghost" onClick={() => setStep({ name: "phone" })}>
      {t("restart")}
    </Button>
  );

  return (
    <>
      <h1 ref={title} tabIndex={-1} className="text-d3 outline-none">
        {heading}
      </h1>
      {step.name === "phone" ? (
        <PhoneStep
          expired={step.expired === true}
          onPhone={(phone) => setStep({ name: "code", phone })}
        />
      ) : null}
      {step.name === "code" ? (
        <CodeVerification
          target={{ channel: "sms", value: step.phone }}
          maskedTarget={maskPhone(step.phone)}
          purpose="teamJoin"
          auth={{ port: sharedAuthPort(), purpose: "teamJoin" }}
          onVerified={(checkId) => open(step.phone, checkId)}
        />
      ) : null}
      {step.name === "join" ? (
        <JoinStep
          phone={step.phone}
          checkId={step.checkId}
          invitations={step.invitations}
          onStep={setStep}
        />
      ) : null}
      {step.name === "none" ? (
        <>
          <p>{t("none")}</p>
          {restart}
        </>
      ) : null}
      {step.name === "taken" ? (
        <>
          <p>{t("taken")}</p>
          <Button as={Link} href="/connexion" size="lg" fullWidth>
            {p("signIn")}
          </Button>
          {restart}
        </>
      ) : null}
    </>
  );
}

function PhoneStep({ expired, onPhone }: { expired: boolean; onPhone: (phone: string) => void }) {
  const t = useTranslations("auth.join");
  const f = useTranslations("auth.forgot");
  const message = useErrorMessage();
  const { register, handleSubmit, formState } = useForm<{ phone: string }>({
    resolver: zodResolver(phoneOnlySchema),
    defaultValues: { phone: "" },
  });
  const onSubmit = handleSubmit(({ phone }) => onPhone(normalizePhone(phone) ?? phone));
  return (
    <>
      <p className="text-sm text-muted">{t("text")}</p>
      {expired ? <Alert tone="error">{t("proofExpired")}</Alert> : null}
      <form
        noValidate
        method="post"
        onSubmit={(event) => void onSubmit(event)}
        className="flex flex-col gap-4"
      >
        <Field label={f("phone")} error={message(formState.errors.phone?.message)} required>
          <Input
            {...register("phone")}
            type="tel"
            dir="ltr"
            autoComplete="tel"
            placeholder="+216 "
          />
        </Field>
        <Button type="submit" size="lg" fullWidth>
          {f("submit")}
        </Button>
      </form>
    </>
  );
}

/** The company that invites (a choice when several do), the password and the terms. */
function JoinStep({
  phone,
  checkId,
  invitations,
  onStep,
}: {
  phone: string;
  checkId: string | undefined;
  invitations: TeamInvitation[];
  onStep: (step: Step) => void;
}) {
  const t = useTranslations("auth.join");
  const s = useTranslations("auth.signUp");
  const n = useTranslations("auth.notices");
  const c = useTranslations("common");
  const team = useTranslations("team");
  const locale = useLocale() as Locale;
  const router = useRouter();
  const message = useErrorMessage();
  const now = useNow();
  const [chosen, setChosen] = useState(invitations[0]?.id ?? "");
  const [unavailable, setUnavailable] = useState(false);
  const [waitUntil, setWaitUntil] = useState<number | null>(null);
  const { register, handleSubmit, setError, formState } = useForm<{
    password: string;
    terms: boolean;
  }>({
    resolver: zodResolver(joinTeamSchema),
    defaultValues: { password: "", terms: false },
  });

  // As the new password form: the proof is spent by the first call, so a double click sends one.
  const busy = useRef(false);
  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (busy.current) return;
    await handleSubmit(join)(event);
  }
  async function join({ password }: { password: string }) {
    if (busy.current) return;
    busy.current = true;
    // The form's schema knows the password alone: the person's own phone is compared here (R101).
    const problem = await newPasswordProblem(password, { phone });
    if (problem) {
      busy.current = false;
      setError("password", { message: problem }, { shouldFocus: true });
      return;
    }
    setUnavailable(false);
    let result;
    try {
      result = await sharedAuthPort().acceptTeamInvitation(
        { invitationId: chosen, phone, password, locale },
        checkId,
      );
    } catch (error) {
      busy.current = false;
      throw error;
    }
    if (result.status === "created") {
      router.push(afterSignInPath(null, result.session));
      return;
    }
    busy.current = false;
    if (result.status === "wait") setWaitUntil(Date.parse(result.retryAt));
    else if (result.status === "unavailable") setUnavailable(true);
    else if (result.status === "tooShort") setError("password", { message: "passwordTooShort" });
    else if (result.status === "tooEasy") setError("password", { message: "passwordTooEasy" });
    else if (result.status === "phoneTaken") onStep({ name: "taken" });
    else if (result.status === "gone") onStep({ name: "none" });
    else onStep({ name: "phone", expired: true });
  }

  const legal = (href: string) =>
    function LegalLink(chunks: ReactNode) {
      return (
        <Link href={href} target="_blank" className="font-semibold text-orange-dark underline">
          {chunks}
        </Link>
      );
    };
  const only = invitations.length === 1 ? invitations[0] : undefined;

  return (
    <form
      noValidate
      method="post"
      onSubmit={(event) => void onSubmit(event)}
      className="flex flex-col gap-4"
    >
      {only ? (
        <>
          <p className="wrap-anywhere">
            {t.rich("invitedBy", {
              company: () => <bdi className="font-semibold">{only.companyName}</bdi>,
            })}
          </p>
          <p className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-muted">{team("columns.role")}</span>
            <Badge tone={only.role === "admin" ? "orange" : "neutral"}>
              {team(`roles.${only.role}`)}
            </Badge>
          </p>
        </>
      ) : (
        <fieldset className="grid gap-2">
          <legend className="mb-2 font-semibold">{t("choose")}</legend>
          {invitations.map((invitation) => (
            <RadioCard
              key={invitation.id}
              name="invitation"
              value={invitation.id}
              checked={chosen === invitation.id}
              onChange={() => setChosen(invitation.id)}
              title={<bdi className="wrap-anywhere">{invitation.companyName}</bdi>}
              description={team(`roles.${invitation.role}`)}
            />
          ))}
        </fieldset>
      )}
      <Field
        label={s("password")}
        hint={s("passwordHint", { count: PASSWORD_MIN_LENGTH })}
        error={message(formState.errors.password?.message)}
        required
      >
        <PasswordInput
          {...register("password")}
          autoComplete="new-password"
          showLabel={c("showPassword")}
          hideLabel={c("hidePassword")}
        />
      </Field>
      <Checkbox
        id="join-terms"
        {...register("terms")}
        error={message(formState.errors.terms?.message)}
        label={s.rich("terms", {
          cgv: legal("/legal/cgv"),
          privacy: legal("/legal/confidentialite"),
        })}
      />
      <div aria-live="polite">
        {waitUntil != null && waitUntil > now ? (
          <Alert tone="error">{waitText(waitUntil - now, n)}</Alert>
        ) : unavailable ? (
          <Alert tone="error">{n("unavailable")}</Alert>
        ) : null}
      </div>
      <Button type="submit" size="lg" fullWidth>
        {t("submit")}
      </Button>
    </form>
  );
}
