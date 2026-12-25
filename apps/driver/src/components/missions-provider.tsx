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
import { useDeliveryMemory, type DeliveryMemory } from "@/components/delivery-memory";
import { useSession } from "@/components/require-session";
import { missionView } from "@/lib/mission-view";
import { createServerClock } from "@/lib/server-clock";
import {
  DutyRefused,
  driverAuthPort,
  dutyPort,
  missionPort,
  type DutyState,
  type Mission,
} from "@/lib/data";
import { liveChannel } from "@/lib/data/live-channel";
import { usesApi } from "@/lib/data/api-domains";
import { useLiveMissions, type LiveSignal } from "@/lib/live-missions";
import { LIVE_POLL_MS, POLL_MS } from "@/lib/poll";

type MissionsState = {
  /** null until the first read. */
  duty: DutyState | null;
  /**
   * Every mission of the driver (the list groups them); empty while off duty. LIV-10: moved on by what the driver pressed and the
   * phone keeps or saw answered (`lib/mission-view.ts`).
   */
  missions: Mission[];
  /** Missions offered to the driver and not yet answered or expired, oldest first. Empty while off duty. */
  offers: Mission[];
  failed: boolean;
  /** The server refused going off duty because a mission is accepted or arrived (LIV-02). Cleared by the next change or read. */
  activeMission: boolean;
  busy: boolean;
  setOnDuty(onDuty: boolean): Promise<void>;
  /** Reads the duty state and the missions again now. */
  refresh(): Promise<void>;
  /** The server's time now (epoch ms): the phone clock plus the offset of the last answer. The countdown and the expiry read this. */
  serverNowMs(): number;
  /** Keeps the server time of an answer (`serverNow`) for `serverNowMs`. */
  noteServerTime(serverNowIso: string): void;
  /** LIV-06, R402: the settled parcels (memory) and the offline queue, stored per driver (LIV-10), which sign-out keeps. */
  delivery: DeliveryMemory;
  /** True while the live channel is up (always false on the mock). */
  live: boolean;
  /** XC4: hears the channel's `ready`, `resync` and other events through the one socket. Returns the way to stop. */
  subscribeLive(listener: (signal: LiveSignal) => void): () => void;
};

const MissionsContext = createContext<MissionsState | null>(null);

export function useMissions(): MissionsState {
  const state = useContext(MissionsContext);
  if (state === null) throw new Error("useMissions outside MissionsProvider");
  return state;
}

/**
 * The duty state and the missions of the signed-in driver, read again every POLL_MS, on focus, when the tab shows again and
 * when another tab writes the storage. LIVE3: on the API, also at once when the live channel says a mission changed (an offer comes
 * in, expires or is taken back), and after each (re)connect; while the channel is up the poll slows to LIVE_POLL_MS. One place for them, so every screen (and the alert) sees the same duty state (RV-33).
 * It sits under RequireSession, which remounts it for another driver (RV-17).
 */
export function MissionsProvider({ children }: { children: ReactNode }) {
  const { driverId } = useSession();
  const [duty, setDuty] = useState<DutyState | null>(null);
  const [missions, setMissions] = useState<Mission[]>([]);
  const [offers, setOffers] = useState<Mission[]>([]);
  const [failed, setFailed] = useState(false);
  const [activeMission, setActiveMission] = useState(false);
  const [busy, setBusy] = useState(false);
  // A read that was asked earlier must not overwrite a newer one.
  const latest = useRef(0);
  const [clock] = useState(() => createServerClock());
  const serverNowMs = useCallback(() => clock.nowMs(), [clock]);
  const noteServerTime = useCallback((iso: string) => clock.observe(iso), [clock]);

  const refresh = useCallback(async () => {
    const mine = ++latest.current;
    // A read says what is true now: the refusal of an earlier change must not outlive the mission it was about.
    setActiveMission(false);
    try {
      const state = await dutyPort().get(driverId);
      let list: Mission[] = [];
      let offered: Mission[] = [];
      if (state.onDuty) {
        // Mock only: the real server expires an offer by itself. Not being able to say so must not hide the missions.
        await missionPort()
          .expireDue(clock.nowMs())
          .catch(() => []);
        const [all, open] = await Promise.all([
          missionPort().list(driverId),
          missionPort().offers(driverId),
        ]);
        // Both answers carry the server time; the later one is the closest to now.
        clock.observe(all.serverNow);
        clock.observe(open.serverNow);
        list = all.missions;
        offered = open.missions;
      }
      if (mine !== latest.current) return;
      setDuty(state);
      setMissions(list);
      setOffers(offered);
      setFailed(false);
    } catch {
      if (mine === latest.current) setFailed(true);
    }
  }, [driverId, clock]);

  const [listeners] = useState(() => new Set<(signal: LiveSignal) => void>());
  const subscribeLive = useCallback(
    (listener: (signal: LiveSignal) => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    [listeners],
  );

  const live = useLiveMissions({
    enabled: usesApi("missions"),
    refresh,
    onSessionEnded: () => void driverAuthPort().restore(),
    onSignal: (signal) => listeners.forEach((listener) => listener(signal)),
    ...liveChannel(),
  });

  // Apart from the timer below: the channel coming up or going down changes its delay and reads nothing by itself (#345).
  useEffect(() => {
    const again = () => void refresh();
    // First read: a microtask, so no state is set inside the effect body itself.
    queueMicrotask(again);
    const onVisible = () => {
      if (document.visibilityState === "visible") again();
    };
    window.addEventListener("focus", again);
    window.addEventListener("storage", again);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", again);
      window.removeEventListener("storage", again);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refresh]);

  useEffect(() => {
    const timer = window.setInterval(() => void refresh(), live ? LIVE_POLL_MS : POLL_MS);
    return () => window.clearInterval(timer);
  }, [refresh, live]);

  const setOnDuty = useCallback(
    async (onDuty: boolean) => {
      setBusy(true);
      setFailed(false);
      setActiveMission(false);
      try {
        const state = await dutyPort().set(driverId, onDuty);
        latest.current += 1;
        setDuty(state);
        // The read below fills in the missions and the offers; going off duty empties both at once.
        if (!state.onDuty) {
          setMissions([]);
          setOffers([]);
        }
        await refresh();
      } catch (error) {
        // The refusal is not a failure: the duty stays as it was and the screen says why.
        if (error instanceof DutyRefused) setActiveMission(true);
        else setFailed(true);
      } finally {
        setBusy(false);
      }
    },
    [driverId, refresh],
  );

  const delivery = useDeliveryMemory({ driverId, noteServerTime, refresh });

  const shown = useMemo(
    () => missionView(missions, delivery.items, delivery.moved),
    [missions, delivery.items, delivery.moved],
  );

  const value = useMemo(
    () => ({
      duty,
      missions: shown,
      offers,
      failed,
      activeMission,
      busy,
      setOnDuty,
      refresh,
      serverNowMs,
      noteServerTime,
      delivery,
      live,
      subscribeLive,
    }),
    [
      duty,
      shown,
      offers,
      failed,
      activeMission,
      busy,
      setOnDuty,
      refresh,
      serverNowMs,
      noteServerTime,
      delivery,
      live,
      subscribeLive,
    ],
  );
  return <MissionsContext value={value}>{children}</MissionsContext>;
}
