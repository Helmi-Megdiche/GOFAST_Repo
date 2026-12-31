"use client";

import { waitText } from "@/lib/auth/wait";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Alert, Button } from "@fastgo/ui";
import { Link, useRouter } from "@/i18n/navigation";
import type { Locale } from "@fastgo/i18n";
import { attachPhone, createAccount, findByEmail, findById, sessionFor } from "@/lib/data/accounts";
import { clearPendingGoogle, markGoogleEmailVerified, pendingGoogle } from "@/lib/data/google";
import { consumeVerification } from "@/lib/data/otp";
import { sharedAuthPort } from "@/lib/data";
import { getSession, setSession } from "@/lib/data/session";
import {
  currentFlow,
  endFlow,
  handoffGoogleFlow,
  holdGoogleFlow,
  holdTypedEmail,
  patchGoogleFlow,
  setGoogleNotice,
  type AuthFlow,
} from "@/lib/auth/flow";
import { afterSignInPath, withNext } from "@/lib/auth/next";
import { safeNext, maskEmail, maskPhone, normalizePhone } from "@fastgo/domain";
import { CODE_RESEND_DELAY_MS, CODE_VALIDITY_MS } from "@fastgo/domain";
import type { AuthPort, GoogleSessionResult } from "@/lib/data/ports";
import { AccountExists, CodeVerification } from "./code-verification";
import { useGoogleMessage } from "./google-error";

/**
 * W20 on the web chrome: the code step of sign-up, password reset and Google. The step in progress
 * lives in memory only, so a reload (which forgets the sign-up password) goes back to W19.
 */
export function CodePage({ next }: { next: string | null }) {
  const t = useTranslations("auth.code");
  const router = useRouter();
  const locale = useLocale();
  const [flow, setFlow] = useState<AuthFlow | null | undefined>(undefined);
  // The account exists now: the page is no longer about a code (title, heading and focus).
  const [created, setCreated] = useState(false);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const s = useTranslations("auth.signUp");
  useEffect(() => {
    if (!created) return;
    // The page's title is "… | brand": its first part changes.
    document.title = document.title.replace(/^[^|]*/, `${s("createdTitle")} `);
    titleRef.current?.focus();
  }, [created, s]);

  useEffect(() => {
    const found = currentFlow();
    if (!found) {
      router.replace(withNext("/inscription", next));
      return;
    }
    // Google: no sign-in in progress (expired, signed out, another tab), or a known e-mail not
    // confirmed yet (R103, e.g. changed in another tab): back to W22, which asks for the e-mail code.
    if (
      (found.kind === "googleEmail" || found.kind === "googlePhone") &&
      !googleStepAllowed(found)
    ) {
      endFlow();
      router.replace(withNext("/google-telephone", next));
      return;
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the flow is read after mount
    setFlow(found);
  }, [router, next]);

  const heading = (
    <h1 ref={titleRef} tabIndex={-1} className="text-d3 outline-none">
      {created ? s("createdTitle") : t("title")}
    </h1>
  );
  if (!flow) return heading;

  const signInHref = `/${locale}/connexion${next ? `?next=${encodeURIComponent(safeNext(next))}` : ""}`;
  // After the account is created the session exists: no ?next= means the person's home.
  const destination = () => {
    const session = getSession();
    return session ? afterSignInPath(flow.next || next, session) : safeNext(flow.next || next);
  };
  const finish = () => {
    endFlow();
    // R902: the language saved on the account (a Google sign-in may join an older account).
    const session = getSession();
    const saved = session ? findById(session.accountId)?.locale : undefined;
    router.push(destination(), saved ? { locale: saved } : undefined);
  };

  if (flow.kind === "googleEmail") {
    const pending = pendingGoogle();
    if (!pending) return heading;
    return (
      <>
        {heading}
        <CodeVerification
          target={{ channel: "email", value: pending.email }}
          maskedTarget={maskEmail(pending.email)}
          purpose="googleEmail"
          onVerified={async () => {
            markGoogleEmailVerified();
            endFlow();
            router.push(withNext("/google-telephone", next));
          }}
        />
      </>
    );
  }

  if (flow.kind === "googleToken") return <GoogleTokenStep flow={flow} next={next} />;

  const phone = normalizePhone(flow.kind === "signUp" ? flow.account.phone : flow.phone) ?? "";
  const purpose =
    flow.kind === "signUp" ? "signUp" : flow.kind === "reset" ? "reset" : "googlePhone";

  // Only a sign-up reached from the order flow has a draft to speak of.
  const fromOrder = safeNext(flow.next || next).startsWith("/commander");

  async function onVerified(checkId?: string): Promise<ReactNode | void> {
    if (!flow) return;
    if (flow.kind === "reset") {
      // The proof stays in memory with the flow (never in storage or the URL).
      flow.phoneCheckId = checkId;
      router.push(withNext("/mot-de-passe/nouveau", next));
      return;
    }
    if (flow.kind === "signUp") {
      flow.phoneCheckId = checkId;
      // The SMS code proves the phone only. The typed e-mail is never attached here: it will be
      // attached after a code sent to it. Taken or not, the same message (no e-mail enumeration).
      const typedEmail = flow.account.email.trim() !== "";
      const created = await sharedAuthPort().signUp(
        { ...flow.account, phone, locale: locale as Locale },
        checkId,
      );
      if (created.status === "phoneTaken")
        return <AccountExists fromOrder={fromOrder} signInHref={signInHref} />;
      if (created.status === "companyRefused") {
        endFlow();
        return <CompanyRefused href={withNext("/inscription", next)} />;
      }
      if (created.status === "tooShort" || created.status === "notVerified") {
        endFlow();
        router.replace(withNext("/inscription", next));
        return;
      }
      if (created.status === "wait" || created.status === "unavailable") {
        return (
          <SignUpRetry
            wait={created.status === "wait" ? Date.parse(created.retryAt) : null}
            onRetry={() => onVerified(checkId)}
          />
        );
      }
      if (typedEmail) {
        endFlow();
        const session = getSession();
        if (session) holdTypedEmail(session.accountId, flow.account.email);
        setCreated(true);
        return <EmailLater onContinue={() => router.push(destination())} />;
      }
      finish();
      return;
    }
    // Google: a known e-mail joins its account (R103), a new one creates the account. Phone always
    // required. Checked again here: another tab may have changed the Google sign-in meanwhile.
    const pending = pendingGoogle();
    if (!pending || !googleStepAllowed(flow)) {
      endFlow();
      router.replace(withNext("/google-telephone", next));
      return;
    }
    const known = findByEmail(pending.email);
    const result = known
      ? attachPhone(known.id, phone)
      : createAccount({
          kind: pending.kind,
          name: pending.name,
          phone,
          email: pending.email,
          google: true,
          locale: locale as Locale,
        });
    if (result.status === "phoneTaken") return <AccountExists google signInHref={signInHref} />;
    if (result.status === "phoneMismatch") {
      return <PhoneMismatch href={withNext("/google-telephone", next)} />;
    }
    if (result.status !== "created") return;
    consumeVerification({ channel: "sms", value: phone }, "googlePhone");
    setSession(sessionFor(result.account));
    clearPendingGoogle();
    finish();
  }

  return (
    <>
      {heading}
      <CodeVerification
        target={{ channel: "sms", value: phone }}
        maskedTarget={maskPhone(phone)}
        purpose={purpose}
        onVerified={onVerified}
        auth={
          flow.kind === "signUp" || flow.kind === "reset"
            ? { port: sharedAuthPort(), purpose: flow.kind }
            : undefined
        }
      />
    </>
  );
}

/**
 * The Google step may go on only while a Google sign-in is in progress, and, for the phone step,
 * once a known e-mail was confirmed with its code (R103).
 */
function googleStepAllowed(flow: AuthFlow): boolean {
  const pending = pendingGoogle();
  if (!pending) return false;
  return flow.kind !== "googlePhone" || !pending.known || pending.emailVerified;
}

/** The account call did not answer (or asked to wait): the verified code is kept, the person retries. */
function SignUpRetry({
  wait,
  onRetry,
}: {
  wait: number | null;
  onRetry: () => Promise<ReactNode | void>;
}) {
  const n = useTranslations("auth.notices");
  const [replaced, setReplaced] = useState<ReactNode | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (wait == null) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [wait]);
  if (replaced) return <>{replaced}</>;
  const waiting = wait != null && wait > now;
  return (
    <div className="flex flex-col gap-3" aria-live="polite">
      <Alert tone="error">{waiting ? waitText(wait - now, n) : n("unavailable")}</Alert>
      <Button
        aria-disabled={busy || waiting || undefined}
        onClick={() => {
          if (busy || waiting) return;
          setBusy(true);
          void onRetry()
            .then((node) => {
              if (node) setReplaced(node);
            })
            .finally(() => setBusy(false));
        }}
      >
        {n("retry")}
      </Button>
    </div>
  );
}

/** PRO-01: the server refused the tax number or the billing address, so there is no account. */
function CompanyRefused({ href }: { href: ReturnType<typeof withNext> }) {
  const t = useTranslations("auth.signUp");
  return (
    <div className="flex flex-col gap-3">
      <Alert tone="error">{t("companyRefused")}</Alert>
      <Button as={Link} href={href} className="self-start">
        {t("backToForm")}
      </Button>
    </div>
  );
}

/** Sign-up with an e-mail, taken or not (PR #5 review, item 13). */
function EmailLater({ onContinue }: { onContinue: () => void }) {
  const t = useTranslations("auth.signUp");
  return (
    <div className="flex flex-col gap-3">
      <Alert tone="info">{t("emailLater")}</Alert>
      <div className="flex flex-wrap gap-3">
        <Button as={Link} href="/compte/email">
          {t("emailLaterConfirm")}
        </Button>
        <Button variant="ghost" onClick={onContinue}>
          {t("emailLaterContinue")}
        </Button>
      </div>
    </div>
  );
}

/** Google, known e-mail: the SMS was for another phone than the account's (item 15). */
function PhoneMismatch({ href }: { href: ReturnType<typeof withNext> }) {
  const t = useTranslations("auth.googlePhone");
  return (
    <div className="flex flex-col gap-3">
      <Alert tone="warning">{t("phoneMismatch")}</Alert>
      <Button as={Link} href={href}>
        {t("changePhone")}
      </Button>
    </div>
  );
}

type GoogleTokenFlow = Extract<AuthFlow, { kind: "googleToken" }>;

/**
 * W20 for Google on the api (ESP-09, R103). A new person verifies the phone typed on W22 (purpose
 * googlePhone), then the session is asked with the proof, the phone and the terms. A known e-mail
 * types the code the first call sent by SMS to the phone of its account, and the same token is
 * sent again with it. The token lives in the flow (memory) and goes with endFlow().
 */
function GoogleTokenStep({ flow, next }: { flow: GoogleTokenFlow; next: string | null }) {
  const t = useTranslations("auth.code");
  const e = useTranslations("apiErrors");
  const g = useTranslations("auth.googlePhone");
  const router = useRouter();
  const locale = useLocale() as Locale;
  const message = useGoogleMessage();
  const port = sharedAuthPort();
  const signInHref = `/${locale}/connexion${next ? `?next=${encodeURIComponent(safeNext(next))}` : ""}`;
  const [linking, setLinking] = useState(flow.linkRequired);
  const heading = <h1 className="text-d3">{t("title")}</h1>;

  // Leaving the flow (not the hop to W22) drops the token.
  useEffect(() => holdGoogleFlow(), []);

  /** The token is refused (expired mid-flow): back to the sign-in screen, which says to start again. */
  const expired = () => {
    endFlow();
    setGoogleNotice("expired");
    router.replace(withNext("/connexion", next));
  };

  useEffect(() => {
    // A new person who has not typed the phone yet starts at W22.
    if (!flow.linkRequired && !flow.phone) {
      handoffGoogleFlow();
      router.replace(withNext("/google-telephone", next));
    }
  }, [flow, router, next]);

  const done = (result: Extract<GoogleSessionResult, { status: "ok" }>) => {
    endFlow();
    router.push(afterSignInPath(flow.next || next, result.session), { locale: result.locale });
  };

  if (linking) {
    return (
      <>
        {heading}
        <GoogleLinkCode
          flow={flow}
          port={port}
          locale={locale}
          intro={e("linkCodeRequired")}
          alreadySent
          onDone={done}
          onExpired={expired}
        />
      </>
    );
  }
  if (!flow.phone) return heading;
  const phone = normalizePhone(flow.phone) ?? "";

  async function onVerified(checkId?: string): Promise<ReactNode | void> {
    const result = await port.googleSession({
      credential: flow.credential,
      locale,
      phone,
      phoneCheckId: checkId,
      termsAccepted: true,
    });
    switch (result.status) {
      case "ok":
        done(result);
        return;
      case "phoneTaken":
        return <AccountExists google signInHref={signInHref} />;
      case "phoneInvalid":
        patchGoogleFlow({ phone: undefined });
        handoffGoogleFlow();
        router.replace(withNext("/google-telephone", next));
        return;
      case "invalidCredential":
        expired();
        return;
      case "phoneRequired":
      case "phoneCheckInvalid":
        // The proof is spent, expired or for another phone: ask the phone check again from W22.
        patchGoogleFlow({ phone: undefined, proofInvalid: true });
        handoffGoogleFlow();
        router.replace(withNext("/google-telephone", next));
        return;
      case "linkCodeRequired":
        // The e-mail got an account meanwhile: the SMS of this call carries the code (R103).
        setLinking(true);
        return;
      case "wait":
      case "unavailable":
      case "providerUnavailable":
        // Nothing final: the verified code is kept and the person retries.
        return (
          <SignUpRetry
            wait={result.status === "wait" ? Date.parse(result.retryAt) : null}
            onRetry={() => onVerified(checkId)}
          />
        );
      default:
        // A final refusal (403, another Google account, terms): the token goes.
        endFlow();
        return <Alert tone="error">{message(result)}</Alert>;
    }
  }

  return (
    <>
      {heading}
      <p className="sr-only">{g("title")}</p>
      <CodeVerification
        target={{ channel: "sms", value: phone }}
        maskedTarget={maskPhone(phone)}
        purpose="googlePhone"
        onVerified={onVerified}
        auth={{ port, purpose: "googlePhone" }}
      />
    </>
  );
}

/**
 * The code of a known e-mail (R103). The first call already sent it, so the first "send" of the code
 * form only reports it; a resend is the same call without a code. A refusal that is not about the
 * code (another Google account, 403, 401, 503) is kept and shown by onVerified after the right shape.
 */
function GoogleLinkCode({
  flow,
  port,
  locale,
  intro,
  alreadySent,
  onDone,
  onExpired,
}: {
  flow: GoogleTokenFlow;
  port: AuthPort;
  locale: Locale;
  intro: string;
  alreadySent: boolean;
  onDone: (result: Extract<GoogleSessionResult, { status: "ok" }>) => void;
  onExpired: () => void;
}) {
  const message = useGoogleMessage();
  const [final, setFinal] = useState<GoogleSessionResult | null>(null);
  /** Final refusals end the step and the token; 500, 503 and a cut leave the form for a retry. */
  const refuse = (result: GoogleSessionResult) => {
    endFlow();
    if (result.status === "invalidCredential") onExpired();
    else setFinal(result);
  };
  const first = useRef(alreadySent);
  const outcome = useRef<GoogleSessionResult | null>(null);
  const sentAt = () => ({
    status: "sent" as const,
    expiresAt: new Date(Date.now() + CODE_VALIDITY_MS).toISOString(),
    resendAt: new Date(Date.now() + CODE_RESEND_DELAY_MS).toISOString(),
  });
  const shim: Pick<AuthPort, "sendCode" | "verifyCode"> = {
    async sendCode() {
      if (first.current) {
        first.current = false;
        return sentAt();
      }
      const result = await port.googleSession({ credential: flow.credential, locale });
      if (result.status === "linkCodeRequired") return sentAt();
      if (result.status === "wait") return result;
      if (result.status === "ok") {
        outcome.current = result;
        return sentAt();
      }
      if (result.status === "unavailable" || result.status === "providerUnavailable") {
        return { status: "unavailable" };
      }
      refuse(result);
      return { status: "unavailable" };
    },
    async verifyCode(_phone, _purpose, code) {
      const result = await port.googleSession({
        credential: flow.credential,
        locale,
        linkCode: code,
      });
      switch (result.status) {
        case "linkWrong":
          return { status: "wrong", attemptsLeft: result.attemptsLeft };
        case "linkExpired":
          return { status: "expired" };
        case "linkNoCode":
        case "linkCodeRequired":
          return { status: "noCode" };
        case "wait":
          return { status: "locked", retryAt: result.retryAt };
        case "unavailable":
        case "providerUnavailable":
          return { status: "unavailable" };
        case "ok":
          outcome.current = result;
          return { status: "ok" };
        default:
          refuse(result);
          return { status: "ok" };
      }
    },
  };
  if (final) return <Alert tone="error">{message(final)}</Alert>;
  return (
    <CodeVerification
      target={{ channel: "sms", value: "" }}
      maskedTarget=""
      purpose="googlePhone"
      intro={intro}
      auth={{ port: shim, purpose: "googlePhone" }}
      onVerified={async () => {
        const result = outcome.current;
        if (result?.status === "ok") onDone(result);
      }}
    />
  );
}
