import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NO_CHAT, type OrderChatView } from "./chat";
import { watchOrderChat, type ChatChannelHandlers, type ChatWatchState } from "./chat-watch";

const OPEN: OrderChatView = { ...NO_CHAT, orderId: "order-1", state: "open" };
const CLOSED: OrderChatView = { ...NO_CHAT, orderId: "order-1" };

function fakeDoc() {
  const listeners = new Set<() => void>();
  const doc = {
    visibilityState: "visible" as "visible" | "hidden",
    addEventListener: (_: string, fn: () => void) => void listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => void listeners.delete(fn),
  };
  const set = (state: "visible" | "hidden") => {
    doc.visibilityState = state;
    listeners.forEach((fn) => fn());
  };
  return { doc, set, listeners };
}

function start(read: () => Promise<OrderChatView | null>, { live = true } = {}) {
  const page = fakeDoc();
  const published: ChatWatchState[] = [];
  const reader = vi.fn(read);
  const channels: { handlers: ChatChannelHandlers; close: ReturnType<typeof vi.fn> }[] = [];
  const watch = watchOrderChat({
    read: reader,
    publish: (state) => void published.push(state),
    connect: live
      ? (handlers) => {
          const close = vi.fn();
          channels.push({ handlers, close });
          return { close };
        }
      : null,
    doc: page.doc,
  });
  return {
    ...page,
    ...watch,
    published,
    reader,
    channels,
    handlers: () => channels.at(-1)!.handlers,
    last: () => published.at(-1),
  };
}

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("ESP-07 watchOrderChat", () => {
  it("ESP-07 reads at once and opens one channel while the chat is open", async () => {
    const w = start(async () => OPEN);
    await pass(0);
    expect(w.reader).toHaveBeenCalledTimes(1);
    expect(w.channels).toHaveLength(1);
    expect(w.last()).toEqual({ view: OPEN, stale: false });
    w.handlers().onSync();
    await pass(0);
    expect(w.reader).toHaveBeenCalledTimes(2);
    expect(w.channels).toHaveLength(1);
    w.stop();
  });

  it("ESP-07 polls every 30 s only while the channel is not connected", async () => {
    const w = start(async () => OPEN);
    await pass(30_000);
    expect(w.reader).toHaveBeenCalledTimes(2);
    w.handlers().onConnectedChange(true);
    await pass(120_000);
    expect(w.reader).toHaveBeenCalledTimes(2);
    w.handlers().onConnectedChange(false);
    await pass(30_000);
    expect(w.reader).toHaveBeenCalledTimes(3);
    w.stop();
  });

  it("ESP-07 without a channel (mock) polls while open", async () => {
    const w = start(async () => OPEN, { live: false });
    await pass(60_000);
    expect(w.reader).toHaveBeenCalledTimes(3);
    expect(w.channels).toHaveLength(0);
    w.stop();
  });

  it("ESP-07 reads again on order.message of this order only", async () => {
    const w = start(async () => OPEN);
    await pass(0);
    w.handlers().onEvent("order.message", { order_id: "order-2" });
    w.handlers().onEvent("order.status", { order_id: "order-1" });
    await pass(0);
    expect(w.reader).toHaveBeenCalledTimes(1);
    w.handlers().onEvent("order.message", { order_id: "order-1" });
    await pass(0);
    expect(w.reader).toHaveBeenCalledTimes(2);
    w.stop();
  });

  it("ESP-07 reads once at a time, and once more after events during a read", async () => {
    let answer: (view: OrderChatView) => void = () => undefined;
    const w = start(() => new Promise<OrderChatView>((resolve) => (answer = resolve)));
    w.refresh();
    w.refresh();
    expect(w.reader).toHaveBeenCalledTimes(1);
    answer(OPEN);
    await pass(0);
    expect(w.reader).toHaveBeenCalledTimes(2);
    answer(OPEN);
    await pass(0);
    expect(w.reader).toHaveBeenCalledTimes(2);
    w.stop();
  });

  it("ESP-07 keeps the last answer after a failed read, says stale and tries again", async () => {
    let fail = false;
    const w = start(async () => {
      if (fail) throw new Error("cut");
      return OPEN;
    });
    await pass(0);
    w.handlers().onConnectedChange(true);
    fail = true;
    w.refresh();
    await pass(0);
    expect(w.last()).toEqual({ view: OPEN, stale: true });
    fail = false;
    await pass(30_000);
    expect(w.last()).toEqual({ view: OPEN, stale: false });
    w.stop();
  });

  it("ESP-07 closes the channel and stops while hidden, and reads first when shown", async () => {
    const w = start(async () => OPEN);
    await pass(0);
    w.set("hidden");
    expect(w.channels[0]!.close).toHaveBeenCalledTimes(1);
    await pass(120_000);
    expect(w.reader).toHaveBeenCalledTimes(1);
    w.set("visible");
    expect(w.reader).toHaveBeenCalledTimes(2);
    await pass(0);
    expect(w.channels).toHaveLength(2);
    w.stop();
  });

  it("ESP-07 a closed chat has no channel and no poll", async () => {
    const w = start(async () => CLOSED);
    await pass(120_000);
    expect(w.reader).toHaveBeenCalledTimes(1);
    expect(w.channels).toHaveLength(0);
    w.stop();
  });

  it("ESP-07 closes the channel when the chat closes", async () => {
    let view = OPEN;
    const w = start(async () => view);
    await pass(0);
    view = CLOSED;
    w.handlers().onSync();
    await pass(120_000);
    expect(w.channels[0]!.close).toHaveBeenCalled();
    expect(w.reader).toHaveBeenCalledTimes(2);
  });

  it("ESP-07 an order that is not there ends the reads", async () => {
    const w = start(async () => null);
    await pass(120_000);
    w.refresh();
    expect(w.reader).toHaveBeenCalledTimes(1);
    expect(w.last()).toEqual({ view: null, stale: false });
    expect(w.channels).toHaveLength(0);
  });

  it("ESP-07 reads once more when the session ended, then stops", async () => {
    const w = start(async () => OPEN);
    await pass(0);
    w.handlers().onSessionEnded();
    await pass(120_000);
    expect(w.reader).toHaveBeenCalledTimes(2);
    expect(w.channels[0]!.close).toHaveBeenCalled();
    expect(w.listeners.size).toBe(0);
  });

  it("ESP-07 stop cleans everything, and a read under way publishes nothing", async () => {
    const w = start(async () => OPEN);
    w.stop();
    await pass(120_000);
    expect(w.published).toEqual([]);
    expect(w.reader).toHaveBeenCalledTimes(1);
    expect(w.channels).toHaveLength(0);
    expect(w.listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
