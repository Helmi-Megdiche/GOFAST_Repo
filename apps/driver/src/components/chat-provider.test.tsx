import { act, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MissionChat } from "@/lib/data";
import type { LiveSignal } from "@/lib/live-missions";
import { POLL_MS } from "@/lib/poll";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const port = { read: vi.fn(), send: vi.fn(), markRead: vi.fn() };
vi.mock("@/lib/data", () => ({ chatPort: () => port }));

type M = { id: string; kind: "pickup" | "delivery"; status: string };
const state = {
  missions: [] as M[],
  live: false,
  listener: null as ((s: LiveSignal) => void) | null,
};
const subscribeLive = (listener: (s: LiveSignal) => void) => {
  state.listener = listener;
  return () => {
    state.listener = null;
  };
};
vi.mock("@/components/missions-provider", () => ({
  useMissions: () => ({ missions: state.missions, live: state.live, subscribeLive }),
}));

const { ChatProvider, useChats } = await import("./chat-provider");

const open = (texts: string[] = []): MissionChat => ({
  state: "open",
  unread: texts.length,
  messages: texts.map((text, i) => ({
    id: `c${i}`,
    from: "customer",
    text,
    sentAt: "2026-12-09T10:00:00.000Z",
  })),
});
const delivery: M = { id: "d1", kind: "delivery", status: "accepted" };

let root: Root;
let chats: ReturnType<typeof useChats>;
function Probe() {
  const value = useChats();
  useLayoutEffect(() => {
    chats = value;
  });
  return null;
}
const render = () =>
  act(async () =>
    root.render(
      <ChatProvider>
        <Probe />
      </ChatProvider>,
    ),
  );
const signal = (s: LiveSignal) => act(async () => state.listener!(s));
const message = (id: string) =>
  signal({ type: "event", name: "driver.message", data: { mission_id: id, from: "customer" } });
const tick = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  state.missions = [delivery];
  state.live = true;
  port.read.mockResolvedValue(open());
  port.markRead.mockResolvedValue(true);
  root = createRoot(document.createElement("div"));
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

describe("XC4 the one reader of the chats", () => {
  it("ESP-07 reads only accepted and arrived deliveries, at start and when one appears", async () => {
    state.missions = [
      delivery,
      { id: "p1", kind: "pickup", status: "accepted" },
      { id: "d9", kind: "delivery", status: "proposed" },
    ];
    await render();
    expect(port.read.mock.calls).toEqual([["d1"]]);
    state.missions = [...state.missions, { id: "d2", kind: "delivery", status: "arrived" }];
    await render();
    expect(port.read.mock.calls).toEqual([["d1"], ["d2"]]);
  });

  it("ESP-07 T42 reads again on ready/resync and on driver.message for that mission only; no poll while the channel is up", async () => {
    await render();
    await signal({ type: "sync" });
    expect(port.read).toHaveBeenCalledTimes(2);
    await message("d1");
    expect(port.read).toHaveBeenCalledTimes(3);
    await message("another");
    await signal({ type: "event", name: "other.event", data: { mission_id: "d1" } });
    await tick(POLL_MS * 3);
    expect(port.read).toHaveBeenCalledTimes(3);
  });

  it("ESP-07 polls while the channel is down, or after a read that failed, which keeps the messages", async () => {
    state.live = false;
    port.read.mockResolvedValueOnce(open(["a"]));
    await render();
    port.read.mockResolvedValueOnce(null);
    await tick(POLL_MS);
    expect(chats.view("d1")).toMatchObject({ stale: true, chat: { unread: 1 } });
    await tick(POLL_MS);
    expect(chats.view("d1").stale).toBe(false);

    state.live = true;
    await render();
    port.read.mockClear();
    port.read.mockResolvedValueOnce(null);
    await message("d1");
    await tick(POLL_MS);
    expect(port.read).toHaveBeenCalledTimes(2);
    await tick(POLL_MS);
    expect(port.read).toHaveBeenCalledTimes(2);
  });

  it("ESP-07 keeps one read at a time: events during a read cause one more", async () => {
    let answer: (chat: MissionChat) => void = () => {};
    port.read.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    await render();
    await message("d1");
    await message("d1");
    expect(port.read).toHaveBeenCalledTimes(1);
    await act(async () => answer(open()));
    expect(port.read).toHaveBeenCalledTimes(2);
  });

  it("ESP-07 drops a mission that is over, and the late answer of its read", async () => {
    port.read.mockResolvedValueOnce(open(["a"]));
    await render();
    let answer: (chat: MissionChat) => void = () => {};
    port.read.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    await message("d1");
    state.missions = [];
    await render();
    await act(async () => answer(open(["late"])));
    expect(chats.view("d1").chat).toBeNull();
    expect(chats.views.size).toBe(0);
  });

  it("ESP-07 a failed send keeps the text and its key, never sends by itself; a changed text takes a new key", async () => {
    state.live = false;
    await render();
    port.send.mockResolvedValue({ ok: false, reason: "failed" });
    await act(async () => chats.write("d1", "J'arrive"));
    await act(async () => chats.send("d1"));
    expect(chats.composer("d1")).toMatchObject({ text: "J'arrive", error: "failed" });
    await tick(POLL_MS * 4);
    await signal({ type: "sync" });
    expect(port.send).toHaveBeenCalledTimes(1);
    await act(async () => chats.send("d1"));
    await act(async () => chats.write("d1", "J'arrive dans 5 minutes"));
    port.send.mockResolvedValue({ ok: true, id: "n1", sentAt: "2026-12-09T10:01:00.000Z" });
    await act(async () => chats.send("d1"));
    const keys = port.send.mock.calls.map((call) => call[2] as string);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
    expect(chats.composer("d1")).toMatchObject({ text: "", error: null });
  });

  it("ESP-07 R202 a text cleared after a failed send, then written again, takes a new key", async () => {
    await render();
    port.send.mockResolvedValue({ ok: false, reason: "failed" });
    await act(async () => chats.write("d1", "Oui"));
    await act(async () => chats.send("d1"));
    await act(async () => chats.write("d1", ""));
    await act(async () => chats.write("d1", "Oui"));
    await act(async () => chats.send("d1"));
    const keys = port.send.mock.calls.map((call) => call[2] as string);
    expect(keys[1]).not.toBe(keys[0]);
  });

  it("ESP-07 R202 a message stored while its answer is lost is not said as unsent; an older one with the same text is not it", async () => {
    const mine = (id: string) =>
      ({ id, from: "driver", text: "Oui", sentAt: "2026-12-09T10:00:00.000Z" }) as const;
    port.read.mockResolvedValue({ ...open(), messages: [mine("old")] });
    await render();
    port.send.mockResolvedValue({ ok: false, reason: "failed" });
    await act(async () => chats.write("d1", "Oui"));
    await act(async () => chats.send("d1"));
    expect(chats.composer("d1")).toMatchObject({ text: "Oui", error: "failed" });
    port.read.mockResolvedValue({ ...open(), messages: [mine("old"), mine("new")] });
    await message("d1");
    expect(chats.composer("d1")).toMatchObject({ text: "", error: null });
  });

  it("ESP-07 keeps a text that was not sent when the mission is over", async () => {
    await render();
    await act(async () => chats.write("d1", "J'arrive"));
    state.missions = [];
    await render();
    expect(chats.composer("d1").text).toBe("J'arrive");
  });

  it("ESP-07 does not send a blank text, nor twice while one is on its way", async () => {
    await render();
    await act(async () => chats.write("d1", "   "));
    await act(async () => chats.send("d1"));
    expect(chats.composer("d1").error).toBe("required");
    expect(port.send).not.toHaveBeenCalled();
    port.send.mockImplementation(() => new Promise(() => {}));
    await act(async () => chats.write("d1", "x"));
    await act(async () => {
      void chats.send("d1");
      void chats.send("d1");
    });
    expect(port.send).toHaveBeenCalledTimes(1);
  });

  it("ESP-07 marks read once per last id, and again if it was not stored", async () => {
    port.read.mockResolvedValue(open(["a"]));
    await render();
    port.markRead.mockResolvedValueOnce(false);
    await act(async () => chats.markRead("d1"));
    await act(async () => chats.markRead("d1"));
    await act(async () => chats.markRead("d1"));
    expect(port.markRead.mock.calls).toEqual([
      ["d1", "c0"],
      ["d1", "c0"],
    ]);
  });
});
