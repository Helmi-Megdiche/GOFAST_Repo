import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LIVE_POLL_MS, POLL_MS } from "@/lib/poll";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// #345: the reads of the duty state, one per read of the provider (off duty, a read asks nothing else).
const get = vi.fn();
const set = vi.fn();
vi.mock("@/lib/data", () => ({
  DutyRefused: class extends Error {},
  driverAuthPort: () => ({ restore: vi.fn() }),
  dutyPort: () => ({ get, set }),
  missionPort: () => ({}),
}));
vi.mock("@/lib/data/live-channel", () => ({ liveChannel: () => ({}) }));
vi.mock("@/lib/data/api-domains", () => ({ usesApi: () => true }));
const channel = { up: false };
vi.mock("@/lib/live-missions", () => ({ useLiveMissions: () => channel.up }));
vi.mock("@/components/require-session", () => ({ useSession: () => ({ driverId: "d1" }) }));
vi.mock("@/components/delivery-memory", () => ({
  useDeliveryMemory: () => ({ items: [], moved: {} }),
}));

const { MissionsProvider, useMissions } = await import("./missions-provider");
const { NetworkError } = await import("@/lib/data/api/errors");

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

describe("LIV-10 #622 reads slower than the poll", () => {
  let state: ReturnType<typeof useMissions>;
  function Probe() {
    state = useMissions();
    return null;
  }
  const show = () =>
    act(async () =>
      root.render(
        <MissionsProvider>
          <Probe />
        </MissionsProvider>,
      ),
    );
  const after = <T,>(ms: number, run: () => T) =>
    new Promise<T>((resolve, reject) =>
      setTimeout(() => {
        try {
          resolve(run());
        } catch (error) {
          reject(error as Error);
        }
      }, ms),
    );
  const lost = () =>
    after(10_000, () => {
      throw new NetworkError();
    });

  it("LIV-10 #622 reads that fail after 10 s are still said, with a poll every 5 s", async () => {
    get.mockImplementation(lost);
    await show();
    await tick(10_000);
    expect(state.failed).toBe("offline");
  });

  it("LIV-10 #622 answers that take 8 s are still shown", async () => {
    get.mockImplementation(() => after(8_000, () => ({ onDuty: false, since: null })));
    await show();
    await tick(8_000);
    expect(state.duty).toEqual({ onDuty: false, since: null });
  });

  it("LIV-10 #622 an older read that fails after a newer one succeeded says nothing", async () => {
    get.mockImplementationOnce(lost);
    await show();
    await tick(10_000);
    expect(state.failed).toBeNull();
  });

  it("LIV-02 #622 a duty change voids the reads asked before it", async () => {
    get.mockImplementationOnce(() => after(4_000, () => ({ onDuty: false, since: "old" })));
    set.mockResolvedValue({ onDuty: false, since: "new" });
    get.mockReturnValue(new Promise(() => {}));
    await show();
    await act(async () => void state.setOnDuty(false));
    await tick(4_000);
    expect(state.duty).toEqual({ onDuty: false, since: "new" });
  });
});
