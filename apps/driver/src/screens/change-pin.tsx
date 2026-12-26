import { useEffect, useRef, useState, type ReactNode } from "react";
import { useNavigate } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Alert, Icon, Ltr } from "@fastgo/ui";
import { formatDate } from "@fastgo/i18n";
import { PinPad, usePinEntry } from "@/components/pin-pad";
import { driverAuthPort, type ChangePinResult } from "@/lib/data";
import { serverClock } from "@/lib/server-clock";
import { DarkFrame } from "./dark-frame";

const STAGES = ["current", "next", "confirm"] as const;
type Stage = (typeof STAGES)[number];
type Message = "wrong" | "same" | "mismatch" | "unknown" | "offline" | "error" | null;

/** Router state of the profile after a change: the name of a notice, never a PIN. */
export type ProfileState = { notice: "pinChanged" };

/**
 * AL20: change my PIN, in three steps. The PINs are held in refs only, until they are sent or the screen is left. The current one is
 * sent with the change (no route checks it alone), so a wrong one is only said after the third step.
 */
export function ChangePinScreen() {
  const t = useTranslations("driverApp");
  const locale = useLocale();
  const navigate = useNavigate();
  const [stage, setStage] = useState<Stage>("current");
  const [message, setMessage] = useState<Message>(null);
  const [busy, setBusy] = useState(false);
  const [lockedUntil, setLockedUntil] = useState<number | null>(null);
  const stageRef = useRef<Stage>("current");
  const busyRef = useRef(false);
  const lockedRef = useRef(false);
  const current = useRef("");
  const chosen = useRef("");
  const mounted = useRef(true);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    mounted.current = true;
    // Leaving forgets the digits.
    return () => {
      mounted.current = false;
      current.current = "";
      chosen.current = "";
    };
  }, []);

  useEffect(() => heading.current?.focus(), [stage]);

  // The lock ends by itself. Its time is the server's, so the timer is too (AL01).
  useEffect(() => {
    lockedRef.current = lockedUntil !== null;
    if (lockedUntil === null) return;
    const id = setTimeout(
      () => setLockedUntil(null),
      Math.max(0, lockedUntil - serverClock.nowMs()),
    );
    return () => clearTimeout(id);
  }, [lockedUntil]);

  function go(next: Stage, note: Message) {
    stageRef.current = next;
    setStage(next);
    setMessage(note);
  }

  function restart(note: Message) {
    current.current = "";
    chosen.current = "";
    go("current", note);
  }

  async function send(reset: () => void) {
    const input = { current: current.current, next: chosen.current };
    current.current = "";
    chosen.current = "";
    busyRef.current = true;
    setBusy(true);
    let result: ChangePinResult;
    try {
      result = await driverAuthPort().changePin(input);
    } catch {
      // What happened is not known.
      result = { ok: false, reason: "unknown" };
    }
    // Android Back left the screen meanwhile: nothing moves the driver.
    if (!mounted.current) return;
    busyRef.current = false;
    setBusy(false);
    reset();
    if (result.ok) {
      const state: ProfileState = { notice: "pinChanged" };
      navigate(`/${locale}/profil`, { replace: true, state });
    } else if (result.reason === "locked") {
      lockedRef.current = true;
      setLockedUntil(result.lockedUntil);
      restart(null);
    } else if (result.reason === "wrong" || result.reason === "unknown") {
      restart(result.reason);
    } else if (result.reason === "unchanged") {
      restart("same");
    } else if (result.reason !== "signedOut") {
      // `signedOut`: the guard does the leaving.
      restart("error");
    }
  }

  const entry = usePinEntry({
    blocked: () => busyRef.current || lockedRef.current,
    onPress: () => setMessage(null),
    onComplete: (pin, reset) => {
      if (stageRef.current === "current") {
        reset();
        current.current = pin;
        go("next", null);
      } else if (stageRef.current === "next") {
        reset();
        if (pin === current.current) {
          setMessage("same");
          return;
        }
        chosen.current = pin;
        go("confirm", null);
      } else if (pin !== chosen.current) {
        reset();
        chosen.current = "";
        go("next", "mismatch");
      } else if (!navigator.onLine) {
        reset();
        restart("offline");
      } else {
        void send(reset);
      }
    },
  });

  function back() {
    entry.reset();
    if (stage === "current") navigate(`/${locale}/profil`);
    else if (stage === "next") restart(null);
    else {
      chosen.current = "";
      go("next", null);
    }
  }

  const locked = lockedUntil !== null;
  const messages = {
    wrong: t("changePin.wrong"),
    same: t("changePin.same"),
    mismatch: t("changePin.mismatch"),
    unknown: t("changePin.unknown"),
    offline: t("changePin.offline"),
    error: t("genericError"),
  };

  return (
    <DarkFrame
      back={
        <button
          type="button"
          aria-label={t("firstLaunch.back")}
          className="inline-flex size-12 flex-none cursor-pointer items-center justify-center self-start rounded-full border-0 bg-transparent text-on-inverse disabled:cursor-not-allowed disabled:opacity-50"
          disabled={busy}
          onClick={back}
        >
          <Icon name="al" />
        </button>
      }
    >
      <h1 ref={heading} tabIndex={-1} className="text-center text-lg font-semibold">
        {t(`changePin.${stage}`)}
      </h1>
      <p role="status" className="text-center text-sm text-on-inverse-muted">
        {t("changePin.step", { step: String(STAGES.indexOf(stage) + 1) })}
      </p>
      <PinPad entry={entry} busy={busy} locked={locked}>
        {busy ? (
          <p role="status" className="text-center text-on-inverse-muted">
            {t("changePin.saving")}
          </p>
        ) : null}
        {locked ? (
          <Alert tone="error">
            {t.rich("changePin.locked", {
              at: (): ReactNode => <Ltr>{formatDate(lockedUntil, locale, "time")}</Ltr>,
            })}
          </Alert>
        ) : message !== null ? (
          <Alert tone="error">{messages[message]}</Alert>
        ) : null}
      </PinPad>
    </DarkFrame>
  );
}
