import {
  DRIVER_POLL_MS,
  DRIVER_POSITION_MAX_AGE_MS,
  driverShown,
  type DeliveryDriverView,
} from "./delivery-driver";

type WatchedDocument = {
  visibilityState: string;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
};

/**
 * SUI-06: asks where the driver is, at once and then every DRIVER_POLL_MS, never while the tab is
 * hidden (at once when it shows again) and never twice at a time. A failed read keeps the last
 * answer; its position is dropped when it gets too old, answer or not. `onOver` is told when an
 * answer goes from on the way to none. Returns how to stop.
 */
export function watchDriver({
  read,
  publish,
  onOver,
  doc,
}: {
  read: () => Promise<DeliveryDriverView>;
  publish: (view: DeliveryDriverView) => void;
  onOver: () => void;
  doc: WatchedDocument;
}): () => void {
  let stopped = false;
  let reading = false;
  let last: DeliveryDriverView | null = null;
  let next: ReturnType<typeof setTimeout> | undefined;
  let stale: ReturnType<typeof setTimeout> | undefined;

  const show = () => {
    if (!last) return;
    clearTimeout(stale);
    const shown = driverShown(last, Date.now());
    publish(shown);
    if (shown.position) {
      const left = Date.parse(shown.position.atUtc) + DRIVER_POSITION_MAX_AGE_MS - Date.now();
      stale = setTimeout(show, left + 1);
    }
  };

  const ask = async () => {
    clearTimeout(next);
    if (stopped || reading || doc.visibilityState === "hidden") return;
    reading = true;
    try {
      const answer = await read();
      if (stopped) return;
      const over = last?.state === "onTheWay" && answer.state === "none";
      last = answer;
      show();
      if (over) onOver();
    } catch {
      // The last answer stays.
    } finally {
      reading = false;
      if (!stopped) next = setTimeout(ask, DRIVER_POLL_MS);
    }
  };

  const onVisibility = () => {
    if (doc.visibilityState === "hidden") return;
    // A hidden tab's timers run late: what is too old goes before the new answer comes.
    show();
    void ask();
  };
  doc.addEventListener("visibilitychange", onVisibility);
  void ask();

  return () => {
    stopped = true;
    clearTimeout(next);
    clearTimeout(stale);
    doc.removeEventListener("visibilitychange", onVisibility);
  };
}
