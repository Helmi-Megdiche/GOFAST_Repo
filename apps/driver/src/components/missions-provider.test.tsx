import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LIVE_POLL_MS, POLL_MS } from "@/lib/poll";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// #345: the reads of the duty state, one per read of the provider (off duty, a read asks nothing else).
const get = vi.fn();
vi.mock("@/lib/data", () => ({
  DutyRefused: class extends Error {},
  driverAuthPort: () => ({ restore: vi.fn() }),
  dutyPort: () => ({ get, set: vi.fn() }),
  missionPort: () => ({}),
}));
vi.mock("@/lib/data/live-channel", () => ({ liveChannel: () => ({}) }));
vi.mock("@/lib/data/api-domains", () => ({ usesApi: () => true }));
const channel = { up: false };
vi.mock("@/lib/live-missions", () => ({ useLiveMissions: () => channel.up }));
vi.mock("@/components/require-session", () => ({ useSession: () => ({ driverId: "d1" }) }));
vi.mock("@/components/delivery-memory", () => ({
  useDeliveryMemory: () => ({ items: [], moved: [] }),
}));

const { MissionsProvider } = await import("./missions-provider");

let root: Root;
const render = () => act(async () => root.render(<MissionsProvider>{null}</MissionsProvider>));
const tick = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

beforeEach(() => {
  vi.useFakeTimers();
  get.mockReset();
  get.mockResolvedValue({ onDuty: false });
  channel.up = false;
  root = createRoot(document.createElement("div"));
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

describe("#345: the first read and the poll of the missions", () => {
  it("the channel coming up or going down changes the delay of the poll, and reads nothing by itself", async () => {
    await render();
    expect(get).toHaveBeenCalledTimes(1);
    await tick(POLL_MS);
    expect(get).toHaveBeenCalledTimes(2);

    channel.up = true;
    await render();
    expect(get).toHaveBeenCalledTimes(2);
    await tick(LIVE_POLL_MS - 1);
    expect(get).toHaveBeenCalledTimes(2);
    await tick(1);
    expect(get).toHaveBeenCalledTimes(3);

    channel.up = false;
    await render();
    expect(get).toHaveBeenCalledTimes(3);
    await tick(POLL_MS);
    expect(get).toHaveBeenCalledTimes(4);
  });
});
