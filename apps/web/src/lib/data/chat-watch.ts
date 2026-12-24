import { CHAT_POLL_MS, type OrderChatView } from "./chat";

type WatchedDocument = {
  visibilityState: string;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
};

export type ChatChannelHandlers = {
  onSync(): void;
  onEvent(name: string, data: Record<string, unknown>): void;
  onSessionEnded(): void;
  onConnectedChange(connected: boolean): void;
};

export type ChatWatchState = {
  /** The last answer; null before the first one, or when the order is not there. */
  view: OrderChatView | null;
  /** The last read failed: `view` is the one before it. */
  stale: boolean;
};

/**
 * ESP-07: keeps the chat of one order read. Once at start; then, while the chat is open and the tab
 * visible, the live channel is kept open and says when to read again (`connect` is null when there is
 * none), and the chat is also read every CHAT_POLL_MS while the channel is not connected. A closed chat
 * has neither. One read at a time: what is asked during one is read after it. A failed read keeps the
 * last answer and is tried again.
 */
export function watchOrderChat({
  read,
  publish,
  connect,
  doc,
}: {
  read: () => Promise<OrderChatView | null>;
  publish: (state: ChatWatchState) => void;
  connect: ((handlers: ChatChannelHandlers) => { close(): void }) | null;
  doc: WatchedDocument;
}): { refresh(): void; stop(): void } {
  let stopped = false;
  let busy = false;
  let again = false;
  let gone = false;
  let connected = false;
  let last: ChatWatchState = { view: null, stale: false };
  let channel: { close(): void } | null = null;
  let next: ReturnType<typeof setTimeout> | undefined;

  const hidden = () => doc.visibilityState === "hidden";
  const closeChannel = () => {
    const open = channel;
    channel = null;
    connected = false;
    open?.close();
  };
  const schedule = () => {
    clearTimeout(next);
    next = undefined;
    if (stopped || busy || hidden() || gone) return;
    const closed = last.view?.state === "closed";
    if (last.stale || (!connected && !closed)) next = setTimeout(turn, CHAT_POLL_MS);
  };
  const stop = () => {
    stopped = true;
    clearTimeout(next);
    closeChannel();
    doc.removeEventListener("visibilitychange", onVisibility);
  };

  const handlers: ChatChannelHandlers = {
    onSync: () => void turn(),
    onEvent: (name, data) => {
      if (name === "order.message" && data.order_id === last.view?.orderId) void turn();
    },
    // The read gets the 401 that signs the person out.
    onSessionEnded: () => {
      stop();
      void read().catch(() => undefined);
    },
    onConnectedChange: (value) => {
      connected = value;
      schedule();
    },
  };

  const syncChannel = () => {
    if (stopped || hidden()) return;
    if (last.view?.state !== "open") closeChannel();
    else if (!channel && connect) channel = connect(handlers);
  };

  async function turn(): Promise<void> {
    if (stopped || hidden() || gone) return;
    if (busy) {
      again = true;
      return;
    }
    busy = true;
    again = false;
    clearTimeout(next);
    try {
      const view = await read();
      if (stopped) return;
      gone = view === null;
      last = { view, stale: false };
    } catch {
      if (stopped) return;
      last = { ...last, stale: true };
    } finally {
      busy = false;
    }
    publish(last);
    if (gone) closeChannel();
    else syncChannel();
    if (again) void turn();
    else schedule();
  }

  function onVisibility() {
    if (hidden()) {
      clearTimeout(next);
      closeChannel();
    } else void turn();
  }

  doc.addEventListener("visibilitychange", onVisibility);
  void turn();
  return { refresh: () => void turn(), stop };
}
