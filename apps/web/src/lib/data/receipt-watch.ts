import type { RecipientLinkResult, RecipientLinkView } from "./recipient-links";

export const RECEIPT_POLL_MS = 20_000;
export const RECEIPT_POLL_MAX = 15;

/**
 * LIV-08: the driver enters the cash some seconds after the finish, so a page open at the door sees
 * the amount to pay drop before the receipt exists. Then the link is read again every RECEIPT_POLL_MS,
 * RECEIPT_POLL_MAX times at most, until a new receipt or a dead link. `see` takes every view the page
 * shows, those this watch publishes included.
 */
export function createReceiptWatch({
  initial,
  read,
  publish,
  onDead,
}: {
  initial: RecipientLinkView;
  read: () => Promise<RecipientLinkResult>;
  publish: (link: RecipientLinkView) => void;
  onDead: () => void;
}): { see: (link: RecipientLinkView) => void; stop: () => void } {
  let previous = initial;
  /** The wait that runs; null when none does. */
  let wait: { receipts: number; left: number; timer?: ReturnType<typeof setTimeout> } | null = null;

  const stop = () => {
    clearTimeout(wait?.timer);
    wait = null;
  };

  const schedule = (current: NonNullable<typeof wait>) => {
    current.timer = setTimeout(async () => {
      current.left -= 1;
      const result = await read().catch(() => null);
      if (wait !== current) return;
      if (result?.status === "not-found") {
        stop();
        onDead();
        return;
      }
      if (result?.status === "found") publish(result.link);
      // `publish` may have ended or restarted the wait through `see`.
      if (wait !== current) return;
      if (result?.status === "found" && result.link.cashReceipts.length > current.receipts) stop();
      else if (current.left > 0) schedule(current);
      else stop();
    }, RECEIPT_POLL_MS);
  };

  return {
    see(link) {
      const before = previous;
      previous = link;
      if (wait && link.cashReceipts.length > wait.receipts) stop();
      if (
        link.amountDueMillimes < before.amountDueMillimes &&
        link.cashReceipts.length <= before.cashReceipts.length
      ) {
        stop();
        wait = { receipts: link.cashReceipts.length, left: RECEIPT_POLL_MAX };
        schedule(wait);
      }
    },
    stop,
  };
}
