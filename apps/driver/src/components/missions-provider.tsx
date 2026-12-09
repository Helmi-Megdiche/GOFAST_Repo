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
import { useSession } from "@/components/require-session";
import { dutyPort, missionPort, type DutyState, type Mission } from "@/lib/data";

/** How often the app asks the port again (mock: every 5 s), besides on focus and when another tab changes the storage. */
export const POLL_MS = 5000;

type MissionsState = {
  /** null until the first read. */
  duty: DutyState | null;
  /** Every mission of the driver (the list groups them); empty while off duty. */
  missions: Mission[];
  failed: boolean;
  busy: boolean;
  setOnDuty(onDuty: boolean): Promise<void>;
  /** Reads the duty state and the missions again now. */
  refresh(): Promise<void>;
};

const MissionsContext = createContext<MissionsState | null>(null);

export function useMissions(): MissionsState {
  const state = useContext(MissionsContext);
  if (state === null) throw new Error("useMissions outside MissionsProvider");
  return state;
}

/**
 * The duty state and the missions of the signed-in driver, read again every POLL_MS, on focus, when the tab shows again and
 * when another tab writes the storage. One place for them, so every screen (and the alert) sees the same duty state (RV-33).
 * It sits under RequireSession, which remounts it for another driver (RV-17).
 */
export function MissionsProvider({ children }: { children: ReactNode }) {
  const { driverId } = useSession();
  const [duty, setDuty] = useState<DutyState | null>(null);
  const [missions, setMissions] = useState<Mission[]>([]);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  // A read that was asked earlier must not overwrite a newer one.
  const latest = useRef(0);

  const refresh = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const state = await dutyPort().get(driverId);
      const list = state.onDuty ? await missionPort().list(driverId) : [];
      if (mine !== latest.current) return;
      setDuty(state);
      setMissions(list);
      setFailed(false);
    } catch {
      if (mine === latest.current) setFailed(true);
    }
  }, [driverId]);

  useEffect(() => {
    const again = () => void refresh();
    // First read: a microtask, so no state is set inside the effect body itself.
    queueMicrotask(again);
    const onVisible = () => {
      if (document.visibilityState === "visible") again();
    };
    const timer = window.setInterval(again, POLL_MS);
    window.addEventListener("focus", again);
    window.addEventListener("storage", again);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", again);
      window.removeEventListener("storage", again);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refresh]);

  const setOnDuty = useCallback(
    async (onDuty: boolean) => {
      setBusy(true);
      setFailed(false);
      try {
        const state = await dutyPort().set(driverId, onDuty);
        latest.current += 1;
        setDuty(state);
        setMissions(state.onDuty ? await missionPort().list(driverId) : []);
      } catch {
        setFailed(true);
      } finally {
        setBusy(false);
      }
    },
    [driverId],
  );

  const value = useMemo(
    () => ({ duty, missions, failed, busy, setOnDuty, refresh }),
    [duty, missions, failed, busy, setOnDuty, refresh],
  );
  return <MissionsContext value={value}>{children}</MissionsContext>;
}
