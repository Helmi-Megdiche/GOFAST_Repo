"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Card, Field, Input, Ltr } from "@fastgo/ui";
import { CodeVerification } from "@/components/auth/code-verification";
import { Link } from "@/i18n/navigation";
import { typedEmail } from "@/lib/auth/flow";
import { profilePort } from "@/lib/data";
import type { AuthPort } from "@/lib/data/ports";
import type { Session } from "@/lib/data/session";
import { useErrorMessage } from "@/lib/forms/use-error-message";
import { maskEmail } from "@fastgo/domain";
import { useLoader } from "./use-loader";
import { useSignInRedirect } from "./use-sign-in-redirect";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * The e-mail screen (ESP-01, R101, R102): add or change the e-mail of the account. A code is sent
 * to the typed address and checked (the same limits as every code); only then is the e-mail
 * attached. The first step answers the same whether or not the address has an account: "already
 * used" appears only after the right code.
 */
export function EmailScreen() {
  const t = useTranslations("emailScreen");
  const { state, reload } = useLoader(
    (session) =>
      profilePort()
        .get(session)
        .then((profile) => ({ session, profile })),
    "email",
  );
  if (state.status === "loading") {
    return (
      <p aria-busy="true" className="text-muted">
        {t("loading")}
      </p>
    );
  }
  if (state.status === "error") {
    return (
      <Alert tone="error">
        <span className="flex flex-col items-start gap-2">
          {t("network")}
          <Button size="sm" variant="secondary" onClick={reload}>
            {t("send")}
          </Button>
        </span>
      </Alert>
    );
  }
  const { session, profile } = state.data;
  return (
    <Steps
      session={session}
      current={profile.email}
      unverified={
        profile.email ? (profile.emailVerified ? "" : profile.email) : typedEmail(session.accountId)
      }
    />
  );
}

type Outcome = "done" | "taken" | null;

function Steps({
  session,
  current,
  unverified,
}: {
  session: Session;
  current: string | null;
  /** An e-mail never checked (the account's, or the one typed at sign-up): offered in the field. */
  unverified: string;
}) {
  const t = useTranslations("emailScreen");
  const message = useErrorMessage();
  const port = profilePort();
  const toSignIn = useSignInRedirect();
  const [email, setEmail] = useState(unverified);
  const [error, setError] = useState<string | undefined>();
  // The address a code was sent to; null while the person is still typing it.
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<Outcome>(null);
  const input = useRef<HTMLInputElement>(null);
  const result = useRef<HTMLDivElement>(null);
  // Set by the check of the right code, read just after it by onVerified.
  const taken = useRef(false);

  useEffect(() => {
    if (outcome) result.current?.focus();
  }, [outcome]);

  // A 401 leaves for sign-in, as everywhere in the client space; anything else can be retried.
  const unavailable = (e: unknown) => {
    toSignIn(e);
    return { status: "unavailable" } as const;
  };
  // The port behind the one code form (CodeVerification), which speaks of a target and a purpose.
  const codes: Pick<AuthPort, "sendCode" | "verifyCode"> = {
    sendCode: (address) => port.sendEmailCode(session, address).catch(unavailable),
    verifyCode: async (address, _purpose, code) => {
      const checked = await port.confirmEmail(session, address, code).catch(unavailable);
      taken.current = checked.status === "emailTaken";
      return checked.status === "emailTaken" ? { status: "ok" } : checked;
    },
  };

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (!EMAIL.test(email.trim())) {
      setError("emailInvalid");
      input.current?.focus();
      return;
    }
    setError(undefined);
    setOutcome(null);
    setSentTo(email.trim().toLowerCase());
  }

  if (outcome === "done") {
    return (
      <div ref={result} tabIndex={-1} className="flex flex-col items-start gap-3 outline-none">
        <Alert tone="success">{t("done")}</Alert>
        <Button as={Link} href={session.kind === "merchant" ? "/pro" : "/compte/profil"}>
          {t(session.kind === "merchant" ? "backPro" : "back")}
        </Button>
      </div>
    );
  }

  if (sentTo) {
    return (
      <Card className="flex max-w-md flex-col gap-4">
        {outcome === "taken" ? (
          <div ref={result} tabIndex={-1} className="outline-none">
            <Alert tone="error">{t("taken")}</Alert>
          </div>
        ) : (
          <CodeVerification
            key={sentTo}
            target={{ channel: "email", value: sentTo }}
            maskedTarget={maskEmail(sentTo)}
            purpose="emailConfirm"
            // The e-mail port has one purpose: the value here is not read.
            auth={{ port: codes, purpose: "order" }}
            onVerified={async () => setOutcome(taken.current ? "taken" : "done")}
          />
        )}
        <Button
          variant="ghost"
          className="self-start"
          onClick={() => {
            setSentTo(null);
            setOutcome(null);
          }}
        >
          {t("change")}
        </Button>
      </Card>
    );
  }

  return (
    <Card className="flex max-w-md flex-col gap-4">
      <p className="text-sm text-muted">{t("intro")}</p>
      {current ? (
        <p className="text-sm">{t.rich("current", { email: () => <Ltr>{current}</Ltr> })}</p>
      ) : null}
      <form noValidate onSubmit={onSubmit} className="flex flex-col gap-4">
        <Field label={t("field")} error={message(error)} required>
          <Input
            ref={input}
            type="email"
            dir="ltr"
            autoComplete="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
        </Field>
        <Button type="submit" className="self-start">
          {t("send")}
        </Button>
      </form>
    </Card>
  );
}
