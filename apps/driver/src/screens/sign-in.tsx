import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Link, Navigate, useLocation, useNavigate } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Alert, Button, Ltr } from "@fastgo/ui";
import { formatDate } from "@fastgo/i18n";
import { PinPad, usePinEntry } from "@/components/pin-pad";
import { driverAuthPort, type DeviceStatus } from "@/lib/data";
import { nextAfterSignIn } from "@/lib/guard";
import { serverClock } from "@/lib/server-clock";
import { restoreSession, useSessionChanges } from "@/lib/session-restore";
import { DarkFrame } from "./dark-frame";

type Problem = { kind: "wrong" } | { kind: "error" } | null;

/** Router state of a visit to AL01 (nothing secret in it): the first launch found this phone already enrolled. */
export type SignInState = { notice: "alreadyRegistered" };

/** AL01 (LIV-01): greeting, PIN boxes, numeric keypad. Known device only; an unknown device gets its own message. */
export function SignInScreen() {
  const t = useTranslations("driverApp");
  const locale = useLocale();
  const navigate = useNavigate();
  const { search, state } = useLocation();
  const [notice, setNotice] = useState(
    () => (state as SignInState | null)?.notice === "alreadyRegistered",
  );
  useSessionChanges();

  const [device, setDevice] = useState<DeviceStatus | null>(null);
  // The lookup was lost or refused: never shown as "unknown device" (RV-28). `attempt` runs it again.
  const [lookupFailed, setLookupFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>(null);
  const [lockedUntil, setLockedUntil] = useState<number | null>(null);
  const busyRef = useRef(false);
  const lockedRef = useRef(false);

  useEffect(() => {
    let current = true;
    void driverAuthPort()
      .deviceStatus()
      .then((status) => {
        if (!current) return;
        setDevice(status);
        if (status.known) setLockedUntil(status.lockedUntil);
      })
      .catch(() => {
        if (current) setLookupFailed(true);
      });
    return () => {
      current = false;
    };
  }, [attempt]);

  useEffect(() => {
    lockedRef.current = lockedUntil !== null;
  }, [lockedUntil]);

  // The lock ends by itself: when its time comes the keypad opens again. Lock times are server time, so the timer is too (a wrong phone clock).
  useEffect(() => {
    if (lockedUntil === null) return;
    const id = setTimeout(
      () => setLockedUntil(null),
      Math.max(0, lockedUntil - serverClock.nowMs()),
    );
    return () => clearTimeout(id);
  }, [lockedUntil]);

  const submit = useCallback(
    async (value: string, reset: () => void) => {
      busyRef.current = true;
      setBusy(true);
      try {
        const result = await driverAuthPort().signIn(value);
        if (result.ok) {
          navigate(nextAfterSignIn(search, locale), { replace: true });
          return;
        }
        if (result.reason === "locked") {
          setProblem(null);
          setLockedUntil(result.lockedUntil);
        } else if (result.reason === "unknownDevice") {
          // The device was removed after the lookup: the same screen as an unknown device, not a keypad that cannot work.
          setDevice({ known: false });
        } else if (result.reason === "wrong") {
          setProblem({ kind: "wrong" });
        } else {
          setProblem({ kind: "error" });
        }
      } catch {
        setProblem({ kind: "error" });
      } finally {
        reset();
        busyRef.current = false;
        setBusy(false);
      }
    },
    [navigate, search, locale],
  );

  const entry = usePinEntry({
    blocked: () => busyRef.current || lockedRef.current,
    onPress: () => {
      setProblem(null);
      setNotice(false);
    },
    onComplete: (value, reset) => void submit(value, reset),
  });

  if (driverAuthPort().currentSession() !== null)
    return <Navigate replace to={nextAfterSignIn(search, locale)} />;

  if (device === null && lookupFailed) {
    return (
      <DarkFrame>
        <div className="flex flex-1 flex-col items-center justify-center gap-4 text-center">
          <Alert tone="error">{t("genericError")}</Alert>
          <Button
            variant="secondary"
            onClick={() => {
              setLookupFailed(false);
              // A lost start-up restore left "signed out": ask who is signed in again too (RV-31).
              void restoreSession();
              setAttempt((n) => n + 1);
            }}
          >
            {t("retry")}
          </Button>
        </div>
      </DarkFrame>
    );
  }

  if (device === null) {
    return (
      <DarkFrame>
        <p role="status" className="text-center text-on-inverse-muted">
          {t("loading")}
        </p>
      </DarkFrame>
    );
  }

  if (!device.known) return <UnknownDevice />;

  const locked = lockedUntil !== null;

  return (
    <DarkFrame>
      <h1 className="text-center text-lg font-semibold">
        {device.driver.firstName === ""
          ? t("signIn.greetingNoName")
          : t("signIn.greeting", { name: device.driver.firstName })}
      </h1>
      <PinPad entry={entry} busy={busy} locked={locked}>
        {locked ? (
          <Alert tone="error">
            {t.rich("signIn.locked", {
              at: (): ReactNode => <Ltr>{formatDate(lockedUntil, locale, "time")}</Ltr>,
            })}
          </Alert>
        ) : problem?.kind === "wrong" ? (
          <Alert tone="error">{t("signIn.wrong")}</Alert>
        ) : problem?.kind === "error" ? (
          <Alert tone="error">{t("genericError")}</Alert>
        ) : notice ? (
          <Alert>{t("signIn.alreadyRegistered")}</Alert>
        ) : null}
      </PinPad>
      <p className="text-center text-xs text-on-inverse-muted">{t("signIn.footer")}</p>
    </DarkFrame>
  );
}

function UnknownDevice() {
  const t = useTranslations("driverApp");
  const locale = useLocale();
  const placeholders = useTranslations("placeholders");
  return (
    <DarkFrame>
      <div className="flex flex-1 flex-col items-center justify-center gap-3 text-center">
        <h1 className="text-xl font-semibold">{t("unknownDevice.title")}</h1>
        <p className="text-on-inverse-muted">
          {t.rich("unknownDevice.body", {
            phone: (): ReactNode => <Ltr>{placeholders("phone")}</Ltr>,
          })}
        </p>
        {/* #189: a new phone registers itself. */}
        <Button as={Link} to={`/${locale}/premiere-connexion`} size="lg" className="mt-2">
          {t("unknownDevice.start")}
        </Button>
        {/* Dev builds only (same condition as the route in app.tsx): the DEV APK reaches the enrolment screen from here. */}
        {import.meta.env.DEV || import.meta.env.VITE_FG_DEV === "1" ? (
          <Link
            to={`/${locale}/dev`}
            className="inline-flex h-11 items-center font-medium text-on-inverse underline"
          >
            {t("dev.title")}
          </Link>
        ) : null}
      </div>
    </DarkFrame>
  );
}
