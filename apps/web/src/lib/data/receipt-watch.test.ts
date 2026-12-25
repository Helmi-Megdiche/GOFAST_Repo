import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createReceiptWatch, RECEIPT_POLL_MAX, RECEIPT_POLL_MS } from "./receipt-watch";
import type { CashReceipt } from "./cash-receipts";
import type { RecipientLinkResult, RecipientLinkView } from "./recipient-links";

const RECEIPT: CashReceipt = {
  paidBy: "recipient",
  amountMillimes: 30_000,
  freightMillimes: 0,
  codMillimes: 30_000,
  paidAtUtc: "2026-11-04T10:00:00Z",
};

const view = (due: number, receipts: CashReceipt[] = []) =>
  ({ amountDueMillimes: due, cashReceipts: receipts }) as RecipientLinkView;

function setup(answers: RecipientLinkResult[] = []) {
  const read = vi.fn(
    async (): Promise<RecipientLinkResult> => answers.shift() ?? { status: "found", link: view(0) },
  );
  const onDead = vi.fn();
  const watch = createReceiptWatch({
    initial: view(30_000),
    read,
    // as the page does: a published view is the next one seen
    publish: (link) => watch.see(link),
    onDead,
  });
  return { watch, read, onDead };
}
const tick = (n = 1) => vi.advanceTimersByTimeAsync(n * RECEIPT_POLL_MS);

describe("LIV-08 the link is read again until the receipt of the cash shows", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("does not read while the amount to pay stays or rises", async () => {
    const { watch, read } = setup();
    watch.see(view(30_000));
    watch.see(view(45_000));
    await tick(3);
    expect(read).not.toHaveBeenCalled();
  });

  it("reads every 20 s once the amount drops, and stops at the receipt", async () => {
    const { watch, read } = setup([
      { status: "unavailable" },
      { status: "found", link: view(0) },
      { status: "found", link: view(0, [RECEIPT]) },
    ]);
    watch.see(view(0));
    expect(read).not.toHaveBeenCalled();
    await tick();
    expect(read).toHaveBeenCalledTimes(1);
    await tick(10);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("asks 15 times at most", async () => {
    const { watch, read } = setup();
    watch.see(view(0));
    await tick(40);
    expect(RECEIPT_POLL_MS).toBe(20_000);
    expect(RECEIPT_POLL_MAX).toBe(15);
    expect(read).toHaveBeenCalledTimes(15);
  });

  it("does not start when the lower amount comes with its receipt", async () => {
    const { watch, read } = setup();
    watch.see(view(0, [RECEIPT]));
    await tick(3);
    expect(read).not.toHaveBeenCalled();
  });

  it("a second drop waits for a second receipt", async () => {
    const { watch, read } = setup();
    watch.see(view(10_000, [RECEIPT]));
    watch.see(view(0, [RECEIPT]));
    await tick();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("stops on a dead link and says so", async () => {
    const { watch, read, onDead } = setup([{ status: "not-found" }]);
    watch.see(view(0));
    await tick(5);
    expect(read).toHaveBeenCalledTimes(1);
    expect(onDead).toHaveBeenCalledOnce();
  });

  it("a rejected read is one more try", async () => {
    const { watch, read } = setup();
    read.mockRejectedValueOnce(new Error("cut"));
    watch.see(view(0));
    await tick(2);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("stop ends it, also with a read in flight", async () => {
    let answer!: (result: RecipientLinkResult) => void;
    const publish = vi.fn();
    const watch = createReceiptWatch({
      initial: view(30_000),
      read: () => new Promise((resolve) => (answer = resolve)),
      publish,
      onDead: vi.fn(),
    });
    watch.see(view(0));
    await tick();
    watch.stop();
    answer({ status: "found", link: view(0) });
    await tick(3);
    expect(publish).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
