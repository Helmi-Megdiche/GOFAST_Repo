import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useTranslations } from "use-intl";
import { useMissions } from "@/components/missions-provider";
import { useSession } from "@/components/require-session";
import { now } from "@/lib/clock";
import { positionPort } from "@/lib/data";
import { LOST_AFTER_MS } from "@/lib/positions/constants";
import { isIphoneApp } from "@/lib/positions/platform";
import { createPositionSender, type PositionSender } from "@/lib/positions/sender";
import { createPositionSource, type PositionSource } from "@/lib/positions/source";

export type PositionStatus = "sharing" | "approximate" | "denied" | "unavailable" | "off";

type PositionState = {
  status: PositionStatus;
  /** R305, IP05: whole minutes the app was off the screen, once it came back after the warning time. Null otherwise. */
  lostMinutes: number | null;
  /** True on an iPhone or iPad (IP04 line). */
  iphone: boolean;
  /** "Reprendre le service": clears the warning and asks for a fresh point. */
  resume(): void;
};

const OFF: PositionState = { status: "off", lostMinutes: null, iphone: false, resume: () => {} };
const PositionContext = createContext<PositionState>(OFF);

/** Without a provider (a test of one screen) the position is simply off. */
export function usePosition(): PositionState {
  return useContext(PositionContext);
}

/**
 * LIV-02, R305: sends the driver's position while, and only while, he is on duty. Starts when the duty state is on, stops (and drops
 * what was not sent) when it is off and at sign-out (the provider unmounts). Sits under MissionsProvider and RequireSession.
 * The source is swappable (`lib/positions/source.ts`).
 */
export function PositionTracker({
  children,
  source,
}: {
  children: ReactNode;
  source?: PositionSource;
}) {
  const { driverId } = useSession();
  const { duty } = useMissions();
  const onDuty = duty?.onDuty === true;
  const [reading, setReading] = useState<"pending" | Exclude<PositionStatus, "off">>("pending");
  const [lostMinutes, setLostMinutes] = useState<number | null>(null);
  const [run, setRun] = useState(0);
  const iphone = isIphoneApp();
  // The Android notification. Memoised on the texts: a re-render must not restart the source.
  const t = useTranslations("driverApp.position");
  const title = t("notificationTitle");
  const body = t("notificationBody");
  const reader = useMemo(
    () => source ?? createPositionSource({ title, body }),
    [source, title, body],
  );
  const senderRef = useRef<PositionSender | null>(null);
  const stopSourceRef = useRef<() => void>(() => {});
  const endedRef = useRef(false);

  // One sender for the whole duty period: "Reprendre le service" restarts the source only, so unsent points survive.
  useEffect(() => {
    if (!onDuty) return;
    const sender = createPositionSender({
      send: (items) => positionPort().send(driverId, items),
      onEnded: () => {
        // The server ended the session: nothing is sent any more, so the status must not say "sharing".
        endedRef.current = true;
        stopSourceRef.current();
        stopSourceRef.current = () => {};
        setReading("unavailable");
      },
    });
    endedRef.current = false;
    sender.start();
    senderRef.current = sender;
    return () => {
      sender.stop();
      senderRef.current = null;
    };
  }, [onDuty, driverId]);

  useEffect(() => {
    if (!onDuty) return;
    const stop = reader.start(
      (sample) => {
        if (endedRef.current) return;
        senderRef.current?.add(sample);
        setReading(sample.approximate ? "approximate" : "sharing");
      },
      (error) => setReading(error),
    );
    stopSourceRef.current = stop;
    return () => {
      stop();
      stopSourceRef.current = () => {};
      setReading("pending");
    };
  }, [onDuty, driverId, run, reader]);

  useEffect(() => {
    if (!onDuty || !iphone) return;
    let hiddenAt: number | null = null;
    const onChange = () => {
      if (document.visibilityState === "hidden") {
        hiddenAt = now();
        return;
      }
      if (hiddenAt !== null && now() - hiddenAt >= LOST_AFTER_MS)
        setLostMinutes(Math.floor((now() - hiddenAt) / 60_000));
      hiddenAt = null;
    };
    document.addEventListener("visibilitychange", onChange);
    return () => {
      document.removeEventListener("visibilitychange", onChange);
      setLostMinutes(null);
    };
  }, [onDuty, iphone]);

  const resume = useCallback(() => {
    setLostMinutes(null);
    setRun((n) => n + 1);
  }, []);

  const status: PositionStatus = !onDuty || reading === "pending" ? "off" : reading;
  const value = useMemo(
    () => ({ status, lostMinutes: onDuty ? lostMinutes : null, iphone, resume }),
    [status, lostMinutes, onDuty, iphone, resume],
  );
  return <PositionContext value={value}>{children}</PositionContext>;
}
