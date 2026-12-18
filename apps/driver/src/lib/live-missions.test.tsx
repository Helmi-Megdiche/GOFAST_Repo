import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LIVE_OFFER, LIVE_OTHER, LIVE_READY } from "./data/fixtures/live-frames";
import { parseFrame, type LiveOptions } from "./live";
import { useLiveMissions } from "./live-missions";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

function mount(enabled: boolean) {
  const refresh = vi.fn();
  const onSessionEnded = vi.fn();
  const closed = vi.fn();
  let opts: LiveOptions | null = null;
  const connect = vi.fn((o: LiveOptions) => {
    opts = o;
    return { close: closed };
  });
  const seen: boolean[] = [];
  function Probe() {
    seen.push(
      useLiveMissions({ enabled, refresh, onSessionEnded, connect, url: () => "ws://x/v1/live" }),
    );
    return null;
  }
  const el = document.createElement("div");
  root = createRoot(el);
  act(() => root!.render(<Probe />));
  // Feeds a recorded frame the way the channel hands it on.
  const feed = (raw: string) => {
    const f = parseFrame(raw)!;
    act(() => {
      if (f.type === "ready") {
        opts!.onConnectedChange?.(true);
        opts!.onSync();
      } else if (f.type === "event") opts!.onEvent(f.name, f.data);
    });
  };
  return { refresh, onSessionEnded, closed, connect, seen, feed, opts: () => opts };
}

describe("LIVE3 the missions follow the live channel", () => {
  it("T42 LIV-03: on the API, ready and a driver.mission event read the missions again at once; another event does not", () => {
    const m = mount(true);
    expect(m.connect).toHaveBeenCalledTimes(1);
    m.feed(LIVE_READY);
    expect(m.refresh).toHaveBeenCalledTimes(1);
    expect(m.seen.at(-1)).toBe(true);
    m.feed(LIVE_OFFER);
    expect(m.refresh).toHaveBeenCalledTimes(2);
    m.feed(LIVE_OTHER);
    expect(m.refresh).toHaveBeenCalledTimes(2);
    act(() => m.opts()!.onSessionEnded());
    expect(m.onSessionEnded).toHaveBeenCalledTimes(1);
    act(() => root!.unmount());
    root = null;
    expect(m.closed).toHaveBeenCalledTimes(1);
  });

  it("LIVE3 on the mock nothing is opened and the poll keeps its pace", () => {
    const m = mount(false);
    expect(m.connect).not.toHaveBeenCalled();
    expect(m.seen.every((v) => v === false)).toBe(true);
  });
});
