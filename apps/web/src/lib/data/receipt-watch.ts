import type { WatchedDocument } from "./driver-watch";
import type { RecipientLinkResult, RecipientLinkView } from "./recipient-links";

export const RECEIPT_POLL_MS = 20_000;
export const RECEIPT_POLL_MAX = 15;

/**
 * LIV-08: the driver enters the cash some seconds after the finish, so a page open at the door sees
 * the amount to pay drop before the receipt exists. Then the link is read again every RECEIPT_POLL_MS,
 * RECEIPT_POLL_MAX times at most, until a new receipt or a dead link. Never while the tab is hidden (at
 * once when it shows again) and never twice at a time. `see` takes every view the page shows, those this
 * watch publishes included; a read that another view overtook is dropped, it may be older than it.
 */
export function createReceiptWatch({
  initial,
  read,
  publish,
  onDead,
  doc,
}: {
  initial: RecipientLinkView;
  read: () => Promise<RecipientLinkResult>;
  publish: (link: RecipientLinkView) => void;
  onDead: () => void;
  doc: WatchedDocument;
}): { see: (link: RecipientLinkView) => void; stop: () => void } {
  let previous = initial;
  /** How many views `see` got: a read is only published when none came meanwhile. */
  let views = 0;
  /** The wait that runs; null when none does. */
  let wait: {
    receipts: number;
    left: number;
    busy: boolean;
    timer?: ReturnType<typeof setTimeout>;
  } | null = null;

  const stop = () => {
    clearTimeout(wait?.timer);
    wait = null;
    doc.removeEventListener("visibilitychange", onVisibility);
  };

  const schedule = (current: NonNullable<typeof wait>) => {
    current.timer = setTimeout(turn, RECEIPT_POLL_MS);
  };

  const turn = async () => {
    const current = wait;
    if (!current || current.busy || doc.visibilityState === "hidden") return;
    clearTimeout(current.timer);
    current.busy = true;
    current.left -= 1;
    const seen = views;
    const result = await read().catch(() => null);
    current.busy = false;
    if (wait !== current) return;
    if (result?.status === "not-found") {
      stop();
      onDead();
      return;
    }
    const fresh = result?.status === "found" && views === seen ? result.link : null;
    if (fresh) publish(fresh);
    // `publish` may have ended or restarted the wait through `see`.
    if (wait !== current) return;
    if (fresh && fresh.cashReceipts.length > current.receipts) stop();
    else if (current.left > 0) schedule(current);
    else stop();
  };

  const onVisibility = () => {
    if (doc.visibilityState !== "hidden") void turn();
  };

  return {
    see(link) {
      const before = previous;
      previous = link;
      if (link !== before) views += 1;
      if (wait && link.cashReceipts.length > wait.receipts) stop();
      if (
        link.amountDueMillimes < before.amountDueMillimes &&
        link.cashReceipts.length <= before.cashReceipts.length
      ) {
        stop();
        wait = { receipts: link.cashReceipts.length, left: RECEIPT_POLL_MAX, busy: false };
        doc.addEventListener("visibilitychange", onVisibility);
        schedule(wait);
      }
    },
    stop,
  };
}
