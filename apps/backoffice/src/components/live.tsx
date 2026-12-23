"use client";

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
import { fetchMe } from "@/lib/api";
import {
  LIVE_EVENTS,
  SESSION_ENDED,
  addAlert,
  backoffDelay,
  createSeen,
  liveUrl,
  parseAlert,
  parseAlertUpdate,
  parseFrame,
  sameId,
  type LiveAlert,
} from "@/lib/live";
import { useSession } from "./session";

/** The contract's provisional heartbeat (packages/contract/live.md), used until `ready` says the real one. */
const DEFAULT_HEARTBEAT_SECONDS = 25;

/** Narrows an event by its data (an order id, a driver id, an alert kind): false means this screen is not concerned. */
export type LiveFilter = (name: string, data: Record<string, unknown>) => boolean;

type Listener = { names: readonly string[]; onChange: () => void; when: LiveFilter };

type Value = {
  subscribe: (listener: Listener) => () => void;
  alerts: LiveAlert[];
  dismiss: (alertId: string) => void;
};

const LiveContext = createContext<Value | null>(null);

/**
 * The live channel of the signed-in shell (packages/contract/live.md). One WebSocket on the session cookie: `ready` then `heartbeat`,
 * `event` and `resync`. Nothing is replayed, so after a reconnect and after every `resync` the screens read again (`useLive` calls
 * back). A repeated event id is ignored. Close 4401 (or a refused handshake that GET /v1/me confirms) means the session ended: the
 * session reads again, which sends the person to sign-in. Any other close, or no frame for twice the heartbeat, reconnects with a backoff.
 */
export function LiveProvider({ children }: { children: ReactNode }) {
  const { client, reload: reloadSession } = useSession();
  const listeners = useRef(new Set<Listener>());
  const [alerts, setAlerts] = useState<LiveAlert[]>([]);
  const reloadRef = useRef(reloadSession);
  useEffect(() => {
    reloadRef.current = reloadSession;
  }, [reloadSession]);

  useEffect(() => {
    if (typeof WebSocket === "undefined") return;
    let stopped = false;
    let socket: WebSocket | null = null;
    let attempt = 0;
    let wasReady = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let silence: ReturnType<typeof setTimeout> | undefined;
    const seen = createSeen();

    // No event means "anything may have changed" (reconnect, resync): everyone reads again, whatever their filter.
    const notify = (event?: { name: string; data: Record<string, unknown> }) => {
      for (const l of [...listeners.current])
        if (!event || (l.names.includes(event.name) && l.when(event.name, event.data)))
          l.onChange();
    };
    // Before `ready` the heartbeat is not known: the default of the contract (25 s) applies until the first frame says otherwise.
    const armSilence = (seconds: number, ws: WebSocket) => {
      clearTimeout(silence);
      silence = setTimeout(() => dropSilent(ws), 2 * seconds * 1000);
    };
    // A half-open link may never answer a close: drop its handlers, close it and reconnect at once.
    const dropSilent = (ws: WebSocket) => {
      if (stopped || socket !== ws) return;
      ws.onopen = ws.onmessage = ws.onclose = null;
      socket = null;
      try {
        ws.close();
      } catch {
        // already closed
      }
      retry = setTimeout(connect, backoffDelay(attempt++));
    };

    const connect = () => {
      if (stopped) return;
      let opened = false;
      let beat = DEFAULT_HEARTBEAT_SECONDS;
      const ws = new WebSocket(liveUrl(window.location));
      socket = ws;
      ws.onopen = () => {
        opened = true;
        armSilence(beat, ws);
      };
      ws.onmessage = (e) => {
        if (stopped || socket !== ws) return;
        const frame = parseFrame(e.data);
        if (!frame) return;
        armSilence(beat, ws);
        if (frame.type === "ready") {
          beat = frame.heartbeatSeconds;
          armSilence(beat, ws);
          attempt = 0;
          if (wasReady) notify();
          wasReady = true;
        } else if (frame.type === "resync") notify();
        else if (frame.type === "event") {
          if (!(LIVE_EVENTS as readonly string[]).includes(frame.name)) return;
          if (!seen.add(frame.id)) return;
          if (frame.name === "alert.created") {
            const alert = parseAlert(frame.data);
            if (alert) setAlerts((list) => addAlert(list, alert));
          }
          if (frame.name === "alert.updated") {
            // Handled by a colleague or closed by the server: its notice has nothing left to say (RA7).
            const update = parseAlertUpdate(frame.data);
            if (update?.state === "handled")
              setAlerts((list) => list.filter((a) => !sameId(a.alert_id, update.alert_id)));
          }
          notify(frame);
        }
      };
      ws.onclose = (e) => {
        if (stopped || socket !== ws) return;
        clearTimeout(silence);
        socket = null;
        if (e.code === SESSION_ENDED) {
          reloadRef.current();
          return;
        }
        const again = () => {
          retry = setTimeout(connect, backoffDelay(attempt++));
        };
        // A refused handshake shows as a bare close: one read of the session tells an ended session from a service that is down.
        if (opened) again();
        else
          void fetchMe(client).then((answer) => {
            if (stopped) return;
            if (answer.status === "none") reloadRef.current();
            else again();
          });
      };
    };
    connect();
    return () => {
      stopped = true;
      clearTimeout(retry);
      clearTimeout(silence);
      const ws = socket;
      socket = null;
      if (ws) {
        ws.onclose = null;
        ws.onmessage = null;
        ws.close();
      }
    };
  }, [client]);

  // `subscribe` and `dismiss` never change, so a screen does not subscribe again on every alert.
  const subscribe = useCallback<Value["subscribe"]>((listener) => {
    listeners.current.add(listener);
    return () => {
      listeners.current.delete(listener);
    };
  }, []);
  const dismiss = useCallback<Value["dismiss"]>(
    (id) => setAlerts((list) => list.filter((a) => a.alert_id !== id)),
    [],
  );
  const value = useMemo<Value>(
    () => ({ subscribe, alerts, dismiss }),
    [subscribe, alerts, dismiss],
  );
  return <LiveContext.Provider value={value}>{children}</LiveContext.Provider>;
}

/**
 * Calls `onChange` when an event named in `names` arrives, and after a reconnect or a `resync` (nothing is replayed, so the screen reads
 * again). `when` narrows the events by their data; a reconnect and a `resync` call back whatever it says. Outside a LiveProvider (sign-in
 * pages, tests) it does nothing.
 */
export function useLive(names: readonly string[], onChange: () => void, when?: LiveFilter): void {
  const live = useContext(LiveContext);
  const change = useRef(onChange);
  const filter = useRef(when);
  useEffect(() => {
    change.current = onChange;
    filter.current = when;
  });
  const key = names.join(",");
  const subscribe = live?.subscribe;
  useEffect(() => {
    if (!subscribe) return;
    return subscribe({
      names: key.split(","),
      onChange: () => change.current(),
      when: (name, data) => filter.current?.(name, data) ?? true,
    });
  }, [subscribe, key]);
}

export function useLiveAlerts(): Pick<Value, "alerts" | "dismiss"> {
  const live = useContext(LiveContext);
  return { alerts: live?.alerts ?? [], dismiss: live?.dismiss ?? (() => {}) };
}
