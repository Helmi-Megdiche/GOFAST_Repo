"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Dialog, Field, Ltr, PasswordInput } from "@fastgo/ui";
import { maskPhone } from "@fastgo/domain";
import { CodeVerification } from "@/components/auth/code-verification";
import { useNow } from "@/components/order/use-now";
import { Link, useRouter } from "@/i18n/navigation";
import { waitText } from "@/lib/auth/wait";
import { profilePort } from "@/lib/data";
import type { AuthPort, CloseBlocker, CloseOutcome, CloseProof } from "@/lib/data/ports";
import type { Session } from "@/lib/data/session";
import { useErrorMessage } from "@/lib/forms/use-error-message";
import { closeBlockerLink, closeBlockerText } from "./close-blocker-link";
import { useSignInRedirect } from "./use-sign-in-redirect";

/** The proof this account gives: read when the dialog opens. */
type Account = { phone: string; passwordSet: boolean };

/**
 * R105, T37: closing an individual's account. The dialog reads what blocks the closing when it
 * opens; with a reason it shows the reason, a link to the screen that lifts it, and no close
 * button. Otherwise it says the identity is erased and the invoices are kept (no retention period:
 * D9). The server decides again at confirm time, so a page that went stale shows the new reason.
 * ESP-02: it first asks for the password, or for a code sent by SMS when the account has none, so an open
 * session alone does not close an account.
 * On the api (GH-160) there is no reason to read at open: DELETE /v1/me answers at confirm time. The
 * call is made once per click and never repeated by itself: a second DELETE answers 401, and after a
 * 204 the confirm stays locked until the page changes.
 */
export function CloseAccountDialog({
  session,
  open,
  onClose,
  onClosed,
}: {
  session: Session;
  open: boolean;
  onClose: () => void;
  /** After a 204, instead of going to the public home page (the app, APP-06). May run after unmount. */
  onClosed?: () => void;
}) {
  const t = useTranslations("profile.close");
  const tErrors = useTranslations("apiErrors");
  const tNotices = useTranslations("auth.notices");
  const tCommon = useTranslations("common");
  const message = useErrorMessage();
  const router = useRouter();
  const toSignIn = useSignInRedirect();
  // The reason is read each time the dialog opens, so it is never older than the click.
  const [seen, setSeen] = useState<{ open: boolean; blocker: CloseBlocker | null }>({
    open: false,
    blocker: null,
  });
  const [problem, setProblem] = useState<"network" | "forbidden" | "unknown" | null>(null);
  const [account, setAccount] = useState<Account | "failed" | null>(null);
  /** Read again: after a failed read, or when the server asks for the other proof. */
  const [reads, setReads] = useState(0);
  const [password, setPassword] = useState("");
  const [passwordError, setPasswordError] = useState<string | undefined>();
  const [waitUntil, setWaitUntil] = useState<number | null>(null);
  const [codeAsked, setCodeAsked] = useState(false);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const codeStep = useRef<HTMLDivElement>(null);
  // A ref, not the state: a double click reaches confirm twice before React renders `busy`. It keeps the
  // call after a 204 (the account is closed; a second DELETE would only answer 401).
  const running = useRef<Promise<CloseOutcome | null> | null>(null);

  if (open !== seen.open) {
    const found = open ? profilePort().closeBlocker(session) : null;
    setSeen({ open, blocker: found === "notAllowed" ? null : found });
    restart();
  }
  const blocker = seen.blocker;

  function restart() {
    setProblem(null);
    setAccount(null);
    setPassword("");
    setPasswordError(undefined);
    setWaitUntil(null);
    setCodeAsked(false);
  }

  function readAgain() {
    restart();
    setReads((n) => n + 1);
  }

  useEffect(() => {
    if (!open || blocker) return;
    let left = false;
    profilePort()
      .get(session)
      .then(
        ({ phone, passwordSet }) => {
          if (!left) setAccount({ phone: phone ?? "", passwordSet });
        },
        (error: unknown) => {
          if (!left && !toSignIn(error)) setAccount("failed");
        },
      );
    return () => {
      left = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one read per opening, whatever the object that carries the session
  }, [open, blocker, reads, session.accountId]);

  useEffect(() => {
    if (codeAsked) codeStep.current?.querySelector("input")?.focus();
  }, [codeAsked]);

  /** Null: the answer was a failure, already said here. A call while one runs is that same one. */
  function close(proof: CloseProof): Promise<CloseOutcome | null> {
    return (running.current ??= send(proof));
  }

  async function send(proof: CloseProof): Promise<CloseOutcome | null> {
    setBusy(true);
    setProblem(null);
    setWaitUntil(null);
    let closed = false;
    try {
      const result = await profilePort().closeAccount(session, proof);
      if (result.status === "closed") {
        closed = true;
        // The session ended with the account: go to the public home page.
        if (onClosed) onClosed();
        else router.push("/");
        return result;
      }
      if (result.status === "refused") setSeen({ open: true, blocker: result.reason });
      if (result.status === "otherProof") readAgain();
      // The api says this session may not close an account: it stays signed in, with the reason.
      if (result.status === "forbidden") setProblem("forbidden");
      // No readable answer and the check failed too: say so, and let the person check by signing in.
      if (result.status === "unknown") setProblem("unknown");
      // Another tab closed the account first, or the session was already gone (api 401): nothing
      // left to confirm, go to sign-in. Never says "closed": only a 204 does.
      if (result.status === "notAllowed" || result.status === "signedOut") {
        onClose();
        router.push("/connexion");
      }
      return result;
    } catch {
      // A network cut or a server error, and GET /v1/me shows the account exists: nothing was cleared.
      setProblem("network");
      return null;
    } finally {
      if (!closed) running.current = null;
      setBusy(false);
    }
  }

  async function confirmPassword() {
    if (running.current) return;
    if (!password) {
      setPasswordError("required");
      input.current?.focus();
      return;
    }
    setPasswordError(undefined);
    const result = await close({ password });
    if (result?.status === "wait") setWaitUntil(Date.parse(result.retryAt));
    if (result?.status === "wrongPassword") {
      setPassword("");
      setPasswordError("wrong");
      input.current?.focus();
    }
  }

  // The port behind the one code form (CodeVerification): the right code is what closes the account.
  const codes: Pick<AuthPort, "sendCode" | "verifyCode"> = {
    async sendCode() {
      try {
        const sent = await profilePort().sendClosingCode(session);
        if (sent.status !== "otherProof") return sent;
        readAgain();
      } catch (error) {
        toSignIn(error);
      }
      return { status: "unavailable" };
    },
    async verifyCode(_phone, _purpose, phoneCode) {
      const result = await close({ phoneCode });
      if (result?.status === "wrongCode") {
        return { status: "wrong", attemptsLeft: result.attemptsLeft };
      }
      if (result?.status === "codeExpired") return { status: "expired" };
      if (result?.status === "noCode") return { status: "noCode" };
      if (result?.status === "wait") return { status: "locked", retryAt: result.retryAt };
      // Everything else was handled by `send`: the code form has nothing to say about it.
      return { status: "ok" };
    },
  };

  if (blocker) {
    const link = closeBlockerLink(blocker, session.kind);
    return (
      <Dialog
        open={open}
        onClose={onClose}
        title={t("refused.title")}
        actions={
          <Button type="submit" autoFocus>
            {t("refused.dismiss")}
          </Button>
        }
      >
        <div className="flex flex-col items-start gap-3">
          <p>{t(closeBlockerText(blocker, session.kind))}</p>
          <Link href={link.href} className="font-semibold text-orange-dark underline">
            {t(link.label)}
          </Link>
        </div>
      </Dialog>
    );
  }
  // A button of the dialog's form would close it: each of these keeps the dialog open.
  const next = (() => {
    if (account === "failed") {
      return (
        <Button type="button" onClick={readAgain}>
          {tNotices("retry")}
        </Button>
      );
    }
    if (!account || codeAsked) return null;
    return account.passwordSet ? (
      <Button
        type="button"
        variant="danger"
        aria-disabled={busy || undefined}
        onClick={() => void confirmPassword()}
      >
        {t("confirm")}
      </Button>
    ) : (
      <Button type="button" variant="danger" onClick={() => setCodeAsked(true)}>
        {t("sendCode")}
      </Button>
    );
  })();

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t("title")}
      actions={
        <>
          <Button type="submit" variant="ghost" autoFocus>
            {t("keep")}
          </Button>
          {next}
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <p>{t("text")}</p>
        {open && account === null ? <p aria-busy="true">{t("loading")}</p> : null}
        {account === "failed" ? <Alert tone="error">{t("loadFailed")}</Alert> : null}
        {account && account !== "failed" && account.passwordSet ? (
          <form
            noValidate
            method="post"
            onSubmit={(event: FormEvent) => {
              event.preventDefault();
              void confirmPassword();
            }}
          >
            <Field
              label={t("password")}
              error={passwordError === "wrong" ? t("wrongPassword") : message(passwordError)}
              required
            >
              <PasswordInput
                ref={input}
                name="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                autoComplete="current-password"
                showLabel={tCommon("showPassword")}
                hideLabel={tCommon("hidePassword")}
              />
            </Field>
          </form>
        ) : null}
        {account && account !== "failed" && !account.passwordSet ? (
          codeAsked ? (
            <div ref={codeStep}>
              <CodeVerification
                target={{ channel: "sms", value: account.phone }}
                maskedTarget={maskPhone(account.phone)}
                purpose="accountClose"
                // The closing port has one purpose: the value here is not read.
                auth={{ port: codes, purpose: "order" }}
                intro={t("codeIntro")}
                submitLabel={t("confirm")}
                onVerified={async () => undefined}
              />
            </div>
          ) : (
            <p>{t.rich("codeText", { phone: () => <Ltr>{maskPhone(account.phone)}</Ltr> })}</p>
          )
        ) : null}
        <div aria-live="polite" className="flex flex-col gap-3 empty:hidden">
          {waitUntil != null ? <WaitAlert until={waitUntil} /> : null}
          {problem === "network" ? <Alert tone="error">{t("network")}</Alert> : null}
          {problem === "unknown" ? <Alert tone="error">{t("unknown")}</Alert> : null}
          {problem === "forbidden" ? <Alert tone="error">{tErrors("ACCESS_DENIED")}</Alert> : null}
        </div>
      </div>
    </Dialog>
  );
}

/** Too many tries: how long is left. Its own component, so the clock ticks only while there is a wait. */
function WaitAlert({ until }: { until: number }) {
  const t = useTranslations("auth.notices");
  const now = useNow();
  return until > now ? <Alert tone="error">{waitText(until - now, t)}</Alert> : null;
}
