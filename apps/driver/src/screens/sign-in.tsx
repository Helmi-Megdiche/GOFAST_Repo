import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Link, Navigate, useLocation, useNavigate } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Alert, Button, Icon, Ltr } from "@fastgo/ui";
import { DRIVER_PIN_LENGTH } from "@fastgo/domain";
import { formatDate } from "@fastgo/i18n";
import { driverAuthPort, type DeviceStatus } from "@/lib/data";
import { nextAfterSignIn } from "@/lib/guard";
import { serverClock } from "@/lib/server-clock";
import { restoreSession, useSessionChanges } from "@/lib/session-restore";
import { DarkFrame } from "./dark-frame";

type Problem = { kind: "wrong" } | { kind: "error" } | null;

const KEY =
  "flex h-15 items-center justify-center rounded-lg border-0 bg-neutral-light text-2xl font-medium text-navy " +
  "cursor-pointer disabled:cursor-not-allowed disabled:opacity-50";

/** AL01 (LIV-01): greeting, PIN boxes, numeric keypad. Known device only; an unknown device gets its own message. */
export function SignInScreen() {
  const t = useTranslations("driverApp");
  const locale = useLocale();
  const navigate = useNavigate();
  const { search } = useLocation();
  useSessionChanges();

  const [device, setDevice] = useState<DeviceStatus | null>(null);
  // The lookup was lost or refused: never shown as "unknown device" (RV-28). `attempt` runs it again.
  const [lookupFailed, setLookupFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // Only the number of digits is state (the boxes show dots); the digits themselves stay in pinRef until they are submitted.
  const [count, setCount] = useState(0);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>(null);
  const [lockedUntil, setLockedUntil] = useState<number | null>(null);
  // The keyboard handler and the keypad share one source of truth, so a fast key repeat cannot overtake a state update.
  const pinRef = useRef("");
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
    async (value: string) => {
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
        pinRef.current = "";
        setCount(0);
        busyRef.current = false;
        setBusy(false);
      }
    },
    [navigate, search, locale],
  );

  const press = useCallback(
    (digit: string) => {
      if (busyRef.current || lockedRef.current || pinRef.current.length >= DRIVER_PIN_LENGTH)
        return;
      setProblem(null);
      const next = pinRef.current + digit;
      pinRef.current = next;
      setCount(next.length);
      if (next.length === DRIVER_PIN_LENGTH) void submit(next);
    },
    [submit],
  );

  const erase = useCallback(() => {
    if (busyRef.current || lockedRef.current) return;
    pinRef.current = pinRef.current.slice(0, -1);
    setCount(pinRef.current.length);
  }, []);

  const confirm = useCallback(() => {
    if (!busyRef.current && !lockedRef.current && pinRef.current.length === DRIVER_PIN_LENGTH)
      void submit(pinRef.current);
  }, [submit]);

  // Physical keyboard: digits, Backspace, and Enter (not when Enter is pressing a focused button).
  const known = device?.known === true;
  useEffect(() => {
    if (!known) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (/^[0-9]$/.test(event.key)) press(event.key);
      else if (event.key === "Backspace") erase();
      else if (
        event.key === "Enter" &&
        !(event.target instanceof Element && event.target.closest("button, a"))
      )
        confirm();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [known, press, erase, confirm]);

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
  const digits = ["1", "2", "3", "4", "5", "6", "7", "8", "9"];

  return (
    <DarkFrame>
      <h1 className="text-center text-lg font-semibold">
        {device.driver.firstName === ""
          ? t("signIn.greetingNoName")
          : t("signIn.greeting", { name: device.driver.firstName })}
      </h1>
      <div
        role="group"
        aria-label={t("signIn.pinLabel", { length: String(DRIVER_PIN_LENGTH) })}
        dir="ltr"
        className="flex justify-center gap-2.5"
      >
        {Array.from({ length: DRIVER_PIN_LENGTH }, (_, index) => (
          <span
            key={index}
            aria-hidden="true"
            className={`flex h-16 w-14 items-center justify-center rounded-lg bg-white font-mono text-2xl text-navy ${
              index === count && !locked
                ? "border-2 border-orange"
                : "border-[1.5px] border-field-border"
            }`}
          >
            {index < count ? "•" : ""}
          </span>
        ))}
      </div>
      <p role="status" className="sr-only">
        {t("signIn.progress", { count: String(count), length: String(DRIVER_PIN_LENGTH) })}
      </p>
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
      ) : null}
      <div
        role="group"
        aria-label={t("signIn.keypad")}
        dir="ltr"
        className="mt-auto grid grid-cols-3 gap-2"
      >
        {digits.map((digit) => (
          <button
            key={digit}
            type="button"
            className={KEY}
            disabled={busy || locked}
            onClick={() => press(digit)}
          >
            {digit}
          </button>
        ))}
        <button
          type="button"
          className={KEY}
          disabled={busy || locked}
          aria-label={t("signIn.erase")}
          onClick={erase}
        >
          <Icon name="cl" directional={false} />
        </button>
        <button type="button" className={KEY} disabled={busy || locked} onClick={() => press("0")}>
          0
        </button>
        <button
          type="button"
          className="flex h-15 cursor-pointer items-center justify-center rounded-lg border-0 bg-orange text-navy-deep disabled:cursor-not-allowed disabled:opacity-50"
          disabled={busy || locked || count !== DRIVER_PIN_LENGTH}
          aria-label={t("signIn.submit")}
          onClick={confirm}
        >
          <Icon name="check" />
        </button>
      </div>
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
