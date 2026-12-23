import { useCallback, useEffect, useRef, useState } from "react";
import { Link, Navigate, useNavigate } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Alert, Button } from "@fastgo/ui";
import { CODE_LENGTH, normalizePhone } from "@fastgo/domain";
import { driverAuthPort, type RegisterResult, type SendCodeResult } from "@/lib/data";
import { serverClock } from "@/lib/server-clock";
import { restoreSession, useRestoring, useSessionChanges } from "@/lib/session-restore";
import { DarkFrame } from "./dark-frame";
import {
  CodeStep,
  PhoneStep,
  PinStep,
  type CodeError,
  type CodeNotice,
  type PhoneError,
  type PinFailure,
  type PinMessage,
} from "./first-launch-steps";

type Step = "phone" | "code" | "choose" | "confirm";
type Gate = "loading" | "failed" | "open";

/**
 * LIV-01, first launch (#189): phone number, SMS code, a PIN typed twice, then sign-in. There is no route that checks the code alone:
 * it goes with the PIN in one call. The code and the PINs stay in this component's memory only, never in storage, the URL or the
 * history, and are forgotten on success, on changing the number and on leaving.
 */
export function FirstLaunchScreen() {
  const t = useTranslations("driverApp");
  const locale = useLocale();
  const navigate = useNavigate();
  const restoring = useRestoring();
  useSessionChanges();

  const [gate, setGate] = useState<Gate>("loading");
  const [attempt, setAttempt] = useState(0);
  const [step, setStep] = useState<Step>("phone");
  const [busy, setBusy] = useState(false);
  /** A registration (not a code request) is running. */
  const [saving, setSaving] = useState(false);
  const [phoneText, setPhoneText] = useState("");
  const [phoneError, setPhoneError] = useState<PhoneError | null>(null);
  /** The E.164 number a code was asked for. */
  const [phone, setPhone] = useState("");
  const [code, setCode] = useState("");
  const [resendAt, setResendAt] = useState(0);
  const [lockedUntil, setLockedUntil] = useState<number | null>(null);
  const [notice, setNotice] = useState<CodeNotice | null>(null);
  const [codeError, setCodeError] = useState<CodeError | null>(null);
  const [pinMessage, setPinMessage] = useState<PinMessage | null>(null);
  const [failure, setFailure] = useState<PinFailure | null>(null);

  const chosenRef = useRef<string | null>(null);
  /** The PIN typed twice: a corrected code is sent with it straight away. */
  const confirmedRef = useRef<string | null>(null);
  /** An `unavailable` answer may hide an enrolment that happened: the next try asks first. */
  const unsureRef = useRef(false);
  const busyRef = useRef(false);
  const aliveRef = useRef(true);

  const forgetPin = useCallback(() => {
    chosenRef.current = null;
    confirmedRef.current = null;
    setFailure(null);
    setPinMessage(null);
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      chosenRef.current = null;
      confirmedRef.current = null;
    };
  }, []);

  useEffect(() => {
    let current = true;
    void driverAuthPort()
      .deviceStatus()
      .then((status) => {
        if (!current) return;
        if (status.known) navigate(`/${locale}/connexion`, { replace: true });
        else setGate("open");
      })
      .catch(() => {
        if (current) setGate("failed");
      });
    return () => {
      current = false;
    };
  }, [attempt, navigate, locale]);

  // The lock ends by itself, on the server's time.
  useEffect(() => {
    if (lockedUntil === null) return;
    const id = setTimeout(
      () => {
        setLockedUntil(null);
        setCodeError(null);
      },
      Math.max(0, lockedUntil - serverClock.nowMs()),
    );
    return () => clearTimeout(id);
  }, [lockedUntil]);

  /** One request at a time: a second tap while one runs does nothing. */
  async function once(work: () => Promise<void>) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await work();
    } finally {
      busyRef.current = false;
      if (aliveRef.current) setBusy(false);
    }
  }

  const askCode = (number: string): Promise<SendCodeResult> =>
    driverAuthPort()
      .sendRegistrationCode(number)
      .catch(() => ({ ok: false, reason: "unavailable" }) as const);

  /** True when a code step can be shown for this answer. */
  function codeAsked(result: SendCodeResult, isResend: boolean): boolean {
    if (result.ok) {
      setResendAt(result.resendAt);
      setNotice(isResend ? { kind: "sent" } : null);
      return true;
    }
    // Also the reload case: the SMS asked for before the app was reloaded can still be used.
    if (result.reason === "rateLimited") {
      setResendAt(result.retryAt);
      setNotice({ kind: "already", at: result.retryAt });
      return true;
    }
    return false;
  }

  function sendFirstCode() {
    const number = normalizePhone(phoneText);
    if (number === null) {
      setPhoneError("invalid");
      return;
    }
    setPhoneError(null);
    if (number === phone && serverClock.nowMs() < resendAt) {
      setStep("code");
      return;
    }
    void once(async () => {
      const result = await askCode(number);
      if (!aliveRef.current) return;
      if (number !== phone) setLockedUntil(null);
      if (codeAsked(result, false)) {
        setPhone(number);
        setCode("");
        setCodeError(null);
        setStep("code");
      } else if (!result.ok && result.reason !== "rateLimited") {
        setPhoneError(result.reason === "badPhone" ? "invalid" : result.reason);
      }
    });
  }

  function resend() {
    if (lockedUntil !== null) return;
    void once(async () => {
      const result = await askCode(phone);
      if (!aliveRef.current) return;
      if (codeAsked(result, true)) {
        setCode("");
        setCodeError(null);
      } else if (!result.ok && result.reason !== "rateLimited") {
        if (result.reason === "badPhone") {
          changeNumber();
          setPhoneError("invalid");
        } else setCodeError({ kind: result.reason });
      }
    });
  }

  function changeNumber() {
    forgetPin();
    setCode("");
    setCodeError(null);
    setStep("phone");
  }

  /** Ends the flow: forgets everything typed and leaves. */
  function leave(to: "connexion" | "missions") {
    forgetPin();
    setCode("");
    navigate(`/${locale}/${to}`, { replace: true });
  }

  async function signInAndLeave(pin: string) {
    const result = await driverAuthPort()
      .signIn(pin)
      .catch(() => null);
    if (!aliveRef.current) return;
    // Enrolled either way: when sign-in did not work, AL01 is the place to try again.
    leave(result?.ok ? "missions" : "connexion");
  }

  /** Back on the code step with the reason; the confirmed PIN is kept for the next try. */
  function codeRefused(error: CodeError) {
    setCode("");
    setCodeError(error);
    setNotice(null);
    setStep("code");
  }

  function fail(reason: PinFailure) {
    setFailure(reason);
    setStep("confirm");
  }

  function register() {
    const pin = confirmedRef.current;
    if (pin === null) return;
    void once(async () => {
      setSaving(true);
      try {
        await enrol(pin);
      } finally {
        if (aliveRef.current) setSaving(false);
      }
    });
  }

  async function enrol(pin: string) {
    setFailure(null);
    setCodeError(null);
    if (unsureRef.current) {
      const status = await driverAuthPort()
        .deviceStatus()
        .catch(() => null);
      if (!aliveRef.current) return;
      // An empty first name is a lookup that was rate limited: it says nothing about this phone.
      if (status === null || (status.known && status.driver.firstName === "")) {
        fail("unavailable");
        return;
      }
      if (status.known) {
        await signInAndLeave(pin);
        return;
      }
    }
    const result: RegisterResult = await driverAuthPort()
      .registerPhone({ phone, code, pin })
      .catch(() => ({ ok: false, reason: "unavailable" }) as const);
    if (!aliveRef.current) return;
    unsureRef.current = !result.ok && result.reason === "unavailable";
    if (result.ok) {
      await signInAndLeave(pin);
      return;
    }
    switch (result.reason) {
      case "wrongCode":
        codeRefused({ kind: "wrong", attemptsLeft: result.attemptsLeft });
        break;
      case "expired":
      case "noCode":
      case "busy":
        codeRefused({ kind: result.reason });
        break;
      case "locked":
        setLockedUntil(result.retryAt);
        codeRefused({ kind: "locked" });
        break;
      case "deviceTaken":
        // Never signed in automatically: the phone may be another driver's.
        leave("connexion");
        break;
      case "badPin":
        forgetPin();
        setPinMessage("error");
        setStep("choose");
        break;
      case "badPhone":
        changeNumber();
        setPhoneError("invalid");
        break;
      default:
        fail(result.reason);
    }
  }

  function submitCode() {
    if (lockedUntil !== null || busyRef.current) return;
    if (code.length !== CODE_LENGTH) {
      setCodeError({ kind: "incomplete" });
      return;
    }
    setCodeError(null);
    if (confirmedRef.current !== null) register();
    else {
      chosenRef.current = null;
      setStep("choose");
    }
  }

  function pinTyped(pin: string) {
    setPinMessage(null);
    if (step === "choose") {
      chosenRef.current = pin;
      setStep("confirm");
    } else if (pin === chosenRef.current) {
      confirmedRef.current = pin;
      register();
    } else {
      forgetPin();
      setPinMessage("mismatch");
      setStep("choose");
    }
  }

  if (driverAuthPort().currentSession() !== null) {
    return <Navigate replace to={`/${locale}/missions`} />;
  }

  if (gate === "failed") {
    return (
      <DarkFrame>
        <div className="flex flex-1 flex-col items-center justify-center gap-4 text-center">
          <Alert tone="error">{t("genericError")}</Alert>
          <Button
            variant="secondary"
            onClick={() => {
              setGate("loading");
              void restoreSession();
              setAttempt((n) => n + 1);
            }}
          >
            {t("retry")}
          </Button>
          <Link
            to={`/${locale}/connexion`}
            className="inline-flex h-11 items-center font-medium text-on-inverse underline"
          >
            {t("firstLaunch.back")}
          </Link>
        </div>
      </DarkFrame>
    );
  }

  if (gate === "loading" || restoring) {
    return (
      <DarkFrame>
        <p role="status" className="text-center text-on-inverse-muted">
          {t("loading")}
        </p>
      </DarkFrame>
    );
  }

  if (step === "phone") {
    return (
      <PhoneStep
        value={phoneText}
        onChange={(value) => {
          setPhoneText(value);
          setPhoneError(null);
        }}
        onSubmit={sendFirstCode}
        error={phoneError}
        busy={busy}
      />
    );
  }

  if (step === "code") {
    return (
      <CodeStep
        phone={phone}
        value={code}
        onChange={(value) => {
          setCode(value);
          if (codeError?.kind !== "locked") setCodeError(null);
        }}
        onSubmit={submitCode}
        onResend={resend}
        onChangeNumber={changeNumber}
        resendAt={resendAt}
        lockedUntil={lockedUntil}
        notice={notice}
        error={codeError}
        busy={busy}
        saving={saving}
      />
    );
  }

  return (
    <PinStep
      // A new pad for each of the two entries, so no digit carries over.
      key={step}
      stage={step}
      message={pinMessage}
      failure={failure}
      busy={busy}
      onPin={pinTyped}
      onRetry={register}
      onBack={() => {
        forgetPin();
        setStep("code");
      }}
    />
  );
}
