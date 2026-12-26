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
import { createServerClock, serverClock } from "@/lib/server-clock";
import {
  DutyRefused,
  driverAuthPort,
  dutyPort,
  missionPort,
  offlineMissions,
  type DutyState,
  type Mission,
} from "@/lib/data";
import { NetworkError } from "@/lib/data/api/errors";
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
  /** #622: why the last read failed: no answer came ("offline"), or a bad one. */
  failed: ReadFailure;
  /** The same for a press on the duty switch. Cleared by the next press and the next read that succeeds. */
  dutyFailed: ReadFailure;
  /** The server refused going off duty because a mission is accepted or arrived (LIV-02). Cleared by the next change or read. */
  activeMission: boolean;
  busy: boolean;
  setOnDuty(onDuty: boolean): Promise<void>;
  /** Reads the duty state and the missions again now. */
  refresh(): Promise<void>;
  /** LIV-10: what an answer said, ahead of the next read, so that it stays on screen and in the copy when that read fails. */
  learned(change: (missions: Mission[]) => Mission[]): void;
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

export type ReadFailure = null | "offline" | "error";

const failureOf = (error: unknown) => (error instanceof NetworkError ? "offline" : "error");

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
  const [failed, setFailed] = useState<ReadFailure>(null);
  const [dutyFailed, setDutyFailed] = useState<ReadFailure>(null);
  const [activeMission, setActiveMission] = useState(false);
  const [busy, setBusy] = useState(false);
  // Reads are numbered: one asked earlier than the last applied success says nothing. A newer read merely being asked voids
  // nothing, or reads slower than the poll would all be dropped (#622).
  const asked = useRef(0);
  const applied = useRef(0);
  // On the shared clock: a code checked offline after a restart needs the server's time, before any read here succeeds.
  const [clock] = useState(() => createServerClock(() => serverClock.nowMs()));
  const serverNowMs = useCallback(() => clock.nowMs(), [clock]);
  const noteServerTime = useCallback((iso: string) => clock.observe(iso), [clock]);

  const refresh = useCallback(async () => {
    const mine = ++asked.current;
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
      if (mine <= applied.current) return;
      applied.current = mine;
      setDuty(state);
      setMissions(list);
      setOffers(offered);
      setFailed(null);
      setDutyFailed(null);
    } catch (error) {
      if (mine <= applied.current) return;
      if (applied.current === 0) {
        // #612: nothing read since the app opened: what was kept for this driver, until an answer comes.
        const kept = await offlineMissions()?.read(driverId);
        if (applied.current !== 0) return;
        if (kept) {
          setDuty(kept.duty);
          setMissions(kept.missions);
        }
      }
      setFailed(failureOf(error));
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
      setDutyFailed(null);
      setActiveMission(false);
      try {
        const state = await dutyPort().set(driverId, onDuty);
        applied.current = asked.current;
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
        else setDutyFailed(failureOf(error));
      } finally {
        setBusy(false);
      }
    },
    [driverId, refresh],
  );

  const learned = useCallback((change: (missions: Mission[]) => Mission[]) => {
    // A read asked before the answer does not know it.
    applied.current = asked.current;
    setMissions(change);
  }, []);

  const delivery = useDeliveryMemory({ driverId, noteServerTime, refresh });

  // #612: kept for a reopen without network. What the server answered since the last read is memory only: it is saved with it, or a
  // mission it ended, or a parcel it saw handed over, would come back as work to do.
  useEffect(() => {
    if (duty === null) return;
    void offlineMissions()?.save(driverId, {
      duty,
      missions: missionView(missions, [], delivery.moved)
        .map((m) => ({
          ...m,
          items: m.items.map((item) => {
            const known = delivery.parcelState(m.id, item.parcelId);
            return known === "handedOver" || known === "failed"
              ? {
                  ...item,
                  outcome: known === "failed" ? ("failed" as const) : ("delivered" as const),
                  offlineCheck: null,
                }
              : item;
          }),
        }))
        // A delivery with nothing left to hand over is over: kept, it would come back as work to do. The screens keep it until a read.
        .filter(
          (m) =>
            m.kind !== "delivery" ||
            m.items.length === 0 ||
            m.items.some((item) => item.outcome === null),
        ),
    });
  }, [driverId, duty, missions, delivery]);

  const shown = useMemo(
    () => missionView(missions, delivery.items, delivery.moved),
    [missions, delivery.items, delivery.moved],
  );

  // A mission taken is no longer an offer, also while no read can say so.
  const open = useMemo(
    () =>
      offers.filter(
        (offer) =>
          !missions.some(
            (m) => m.id === offer.id && (m.status === "accepted" || m.status === "arrived"),
          ),
      ),
    [offers, missions],
  );

  const value = useMemo(
    () => ({
      duty,
      missions: shown,
      offers: open,
      failed,
      dutyFailed,
      activeMission,
      busy,
      setOnDuty,
      refresh,
      learned,
      serverNowMs,
      noteServerTime,
      delivery,
      live,
      subscribeLive,
    }),
    [
      duty,
      shown,
      open,
      failed,
      dutyFailed,
      activeMission,
      busy,
      setOnDuty,
      refresh,
      learned,
      serverNowMs,
      noteServerTime,
      delivery,
      live,
      subscribeLive,
    ],
  );
  return <MissionsContext value={value}>{children}</MissionsContext>;
}
