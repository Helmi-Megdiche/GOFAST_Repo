import {
  DRIVER_ANSWER_MAX_AGE_MS,
  DRIVER_POLL_MS,
  NO_DRIVER,
  type DeliveryDriverView,
} from "./delivery-driver";

export type WatchedDocument = {
  visibilityState: string;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
};

/**
 * SUI-06: asks where the driver is, at once and then every DRIVER_POLL_MS, never while the tab is
 * hidden (at once when it shows again) and never twice at a time. A failed read keeps the last
 * answer; its position is dropped DRIVER_ANSWER_MAX_AGE_MS after that answer. When an answer goes from
 * on the way to none, `onOver` reads the page again; it answers false when that failed, and is called
 * again with the next turn. A null answer (the order or the link is not there any more) is told to
 * `onOver` too and ends the driver reads: each one would count as a miss of the link. Returns how to stop.
 */
export function watchDriver({
  read,
  publish,
  onOver,
  doc,
}: {
  read: () => Promise<DeliveryDriverView | null>;
  publish: (view: DeliveryDriverView) => void;
  onOver: () => Promise<boolean>;
  doc: WatchedDocument;
}): () => void {
  let stopped = false;
  let busy = false;
  let gone = false;
  /** The page still has to be read again. */
  let over = false;
  let last: { view: DeliveryDriverView; at: number } | null = null;
  let next: ReturnType<typeof setTimeout> | undefined;
  let stale: ReturnType<typeof setTimeout> | undefined;

  const drop = () => {
    if (!last?.view.position) return;
    last = { ...last, view: { ...last.view, position: null } };
    publish(last.view);
  };

  const readDriver = async () => {
    const answer = await read();
    if (stopped) return;
    gone = answer === null;
    const view = answer ?? NO_DRIVER;
    if (view.state === "onTheWay") over = false;
    else if (gone || last?.view.state === "onTheWay") over = true;
    last = { view, at: Date.now() };
    publish(view);
    clearTimeout(stale);
    if (view.position) stale = setTimeout(drop, DRIVER_ANSWER_MAX_AGE_MS);
  };

  const turn = async () => {
    clearTimeout(next);
    if (stopped || busy || doc.visibilityState === "hidden" || (gone && !over)) return;
    busy = true;
    try {
      if (!gone) await readDriver();
      if (over && !stopped) over = !(await onOver());
    } catch {
      // The last answer stays.
    } finally {
      busy = false;
      if (!stopped) next = setTimeout(turn, DRIVER_POLL_MS);
    }
  };

  const onVisibility = () => {
    if (doc.visibilityState === "hidden") return;
    // A hidden tab's timers run late: what is too old goes before the new answer comes.
    if (last && Date.now() - last.at >= DRIVER_ANSWER_MAX_AGE_MS) drop();
    void turn();
  };
  doc.addEventListener("visibilitychange", onVisibility);
  void turn();

  return () => {
    stopped = true;
    clearTimeout(next);
    clearTimeout(stale);
    doc.removeEventListener("visibilitychange", onVisibility);
  };
}
