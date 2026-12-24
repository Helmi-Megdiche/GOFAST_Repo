import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Navigate, useNavigate, useSearchParams } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { maskPhone, normalizePhone } from "@fastgo/domain";
import { Alert, Button, Checkbox, Field, Input } from "@fastgo/ui";
import { CodeVerification } from "@/components/auth/code-verification";
import { Link } from "@/i18n/navigation";
import { afterSignInPath } from "@/lib/auth/next";
import { waitText } from "@/lib/auth/wait";
import { sharedAuthPort } from "@/lib/data";
import { getSession } from "@/lib/data/session";
import { useErrorMessage } from "@/lib/forms/use-error-message";
import { googlePhoneSchema } from "@/lib/order/schemas";
import { Heading } from "~/components/heading";
import { FOOTER, SCREEN, ScreenHeader } from "~/components/screen-header";
import { appSession } from "~/lib/app-session";
import { setBackStep } from "~/lib/back";
import { setWelcomed, writeStoredLocale } from "~/lib/locale";

type Problem =
  { kind: "notCustomer" } | { kind: "unavailable" } | { kind: "wait"; retryAt: string } | null;

type Proof = { phone: string; checkId: string };

/** What was typed, in memory only: it survives a look at the legal pages and a change of number. */
let draft = { phone: "", terms: false };
/** The path without what was typed in a search: another person may sign in on this phone. */
function withoutSearch(path: string): string {
  const [pathname = "", query = ""] = path.split("?");
  const params = new URLSearchParams(query);
  params.delete("q");
  return params.size === 0 ? pathname : `${pathname}?${params}`;
}

/**
 * A proved number whose sign-in did not go through (429, 500, lost answer), in memory only: the next tap tries it again instead of
 * asking for a second SMS. A lost answer may have used it: the server then says invalid, and a new code is asked.
 */
let proof: Proof | null = null;

/**
 * AC03 and AC04: the phone, then the website's code step, then POST /v1/app/sessions. No Google button: Google refuses a sign-in
 * inside a WebView, and a native one is a later slice.
 */
export function SignInScreen() {
  const t = useTranslations();
  const locale = useLocale();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const message = useErrorMessage();
  // Someone already signed in has nothing to do here. Read once: the sign-in below navigates by itself.
  const [signedIn] = useState(() => getSession() !== null);
  const [phone, setPhone] = useState(draft.phone);
  const [terms, setTerms] = useState(draft.terms);
  const [errors, setErrors] = useState<{ phone?: string; terms?: string }>({});
  const [code, setCode] = useState<string | null>(null);
  const [problem, setProblem] = useState<Problem>(null);
  /** Raised when a proof is refused: it opens a fresh code step, which sends a new code. */
  const [refused, setRefused] = useState(0);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const form = useRef<HTMLFormElement>(null);

  useEffect(() => {
    draft = { phone, terms };
  }, [phone, terms]);
  // Back on the code step returns to the number.
  useEffect(() => {
    setBackStep(code === null ? null : () => setCode(null));
    return () => setBackStep(null);
  }, [code]);
  useEffect(() => {
    if (problem?.kind !== "wait") return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [problem]);

  if (signedIn) return <Navigate to={`/${locale}`} replace />;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const checked = googlePhoneSchema.safeParse({ phone, terms });
    if (!checked.success) {
      const found = Object.fromEntries(
        checked.error.issues.map((issue) => [String(issue.path[0]), issue.message]),
      );
      setErrors(found);
      form.current?.querySelector<HTMLInputElement>(`[name="${Object.keys(found)[0]}"]`)?.focus();
      return;
    }
    setErrors({});
    setProblem(null);
    setRefused(0);
    const number = normalizePhone(phone);
    if (proof && proof.phone === number) {
      setBusy(true);
      await finish(proof.phone, proof.checkId);
      setBusy(false);
      return;
    }
    proof = null;
    setCode(number);
  }

  /** POST /v1/app/sessions with a proved number, from the code step or from a kept proof. */
  async function finish(number: string, checkId: string | undefined) {
    const result = await appSession().signIn(number, checkId, locale);
    proof =
      checkId && (result.status === "wait" || result.status === "unavailable")
        ? { phone: number, checkId }
        : null;
    if (result.status === "proofInvalid") {
      setRefused((count) => count + 1);
      setCode(number);
      return;
    }
    if (result.status !== "ok") {
      setNow(Date.now());
      setProblem(
        result.status === "wait"
          ? { kind: "wait", retryAt: result.retryAt }
          : { kind: result.status },
      );
      setCode(null);
      return;
    }
    draft = { phone: "", terms: false };
    setWelcomed();
    // R902: the app takes the language saved on the account.
    writeStoredLocale(result.locale);
    const next = params.get("next");
    const target = next === null ? "" : withoutSearch(afterSignInPath(next, result.session));
    void navigate(`/${result.locale}${target === "/" ? "" : target}`, { replace: true });
  }

  const legal = (doc: string) =>
    function LegalLink(chunks: ReactNode) {
      return (
        <Link href={`/legal/${doc}`} className="font-semibold text-orange-dark underline">
          {chunks}
        </Link>
      );
    };

  if (code !== null) {
    return (
      <div className={SCREEN}>
        <ScreenHeader />
        <main id="main" className="flex flex-1 flex-col gap-4 px-4 pb-6 text-center">
          <Heading className="font-display text-2xl font-bold">{t("auth.code.title")}</Heading>
          {refused > 0 ? <Alert tone="info">{t("clientApp.signIn.newCode")}</Alert> : null}
          {/* The website's step; its "send again" link gets a 48 px target here. */}
          <div className="[&_p_button]:inline-flex [&_p_button]:min-h-12 [&_p_button]:items-center">
            <CodeVerification
              key={refused}
              target={{ channel: "sms", value: code }}
              maskedTarget={maskPhone(code)}
              purpose="appSignIn"
              auth={{ port: sharedAuthPort(), purpose: "appSignIn" }}
              onVerified={(checkId) => finish(code, checkId)}
              footer={
                <button
                  type="button"
                  onClick={() => setCode(null)}
                  className="min-h-12 cursor-pointer text-sm font-semibold text-orange-dark underline"
                >
                  {t("auth.googlePhone.changePhone")}
                </button>
              }
            />
          </div>
        </main>
      </div>
    );
  }

  return (
    <div className={SCREEN}>
      <ScreenHeader />
      <form
        ref={form}
        noValidate
        onSubmit={(event) => void submit(event)}
        className="flex flex-1 flex-col"
      >
        <main id="main" className="flex flex-1 flex-col gap-4 px-4 pb-4">
          <Heading className="font-display text-2xl font-bold">
            {t("clientApp.signIn.title")}
          </Heading>
          <p className="text-muted">{t("clientApp.signIn.intro")}</p>
          {problem ? (
            <Alert tone="error">
              {problem.kind === "wait"
                ? waitText(Math.max(0, Date.parse(problem.retryAt) - now), (key, values) =>
                    t(`auth.notices.${key}`, values as never),
                  )
                : problem.kind === "notCustomer"
                  ? t("clientApp.signIn.notCustomer")
                  : t("auth.notices.unavailable")}
            </Alert>
          ) : null}
          <Field label={t("auth.signUp.phone")} error={message(errors.phone)} required>
            <Input
              name="phone"
              type="tel"
              dir="ltr"
              autoComplete="tel"
              placeholder="+216 "
              value={phone}
              onChange={(event) => setPhone(event.target.value)}
              className="h-12 text-start rtl:text-end"
            />
          </Field>
          <Checkbox
            id="app-terms"
            name="terms"
            checked={terms}
            onChange={(event) => setTerms(event.target.checked)}
            error={message(errors.terms)}
            className="[&>label]:min-h-12 [&>label]:py-1"
            label={
              <span>
                {t.rich("auth.signUp.terms", {
                  cgv: legal("cgv"),
                  privacy: legal("confidentialite"),
                })}
              </span>
            }
          />
        </main>
        <div className={FOOTER}>
          <Button type="submit" size="lg" fullWidth aria-disabled={busy || undefined}>
            {proof && proof.phone === normalizePhone(phone)
              ? t("auth.notices.retry")
              : t("auth.googlePhone.submit")}
          </Button>
        </div>
      </form>
    </div>
  );
}
