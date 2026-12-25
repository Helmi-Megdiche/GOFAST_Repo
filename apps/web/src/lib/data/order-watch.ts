import { DRIVER_POLL_MS } from "./delivery-driver";
import type { WatchedDocument } from "./driver-watch";

/**
 * GH-616: reads an order again every DRIVER_POLL_MS, never while the tab is hidden (at once when it
 * shows again), never twice at a time, and not while `blocked` (a pop-up is open). The first read
 * waits its turn, since the page has just read the order. A failed read is tried again with the next
 * turn. Returns how to stop.
 */
export function watchOrder({
  refresh,
  blocked,
  doc,
}: {
  refresh: () => Promise<unknown>;
  blocked: () => boolean;
  doc: WatchedDocument;
}): () => void {
  let stopped = false;
  let busy = false;
  let next: ReturnType<typeof setTimeout> | undefined;

  const wait = () => {
    clearTimeout(next);
    if (!stopped) next = setTimeout(turn, DRIVER_POLL_MS);
  };

  const turn = async () => {
    clearTimeout(next);
    if (stopped || busy || doc.visibilityState === "hidden") return;
    if (blocked()) return wait();
    busy = true;
    try {
      await refresh();
    } catch {
      // What is shown stays.
    } finally {
      busy = false;
      wait();
    }
  };

  const onVisibility = () => void turn();
  doc.addEventListener("visibilitychange", onVisibility);
  wait();

  return () => {
    stopped = true;
    clearTimeout(next);
    doc.removeEventListener("visibilitychange", onVisibility);
  };
}
