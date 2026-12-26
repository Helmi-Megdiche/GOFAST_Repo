import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LIVE_POLL_MS, POLL_MS } from "@/lib/poll";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// #345: the reads of the duty state, one per read of the provider (off duty, a read asks nothing else).
const get = vi.fn();
const set = vi.fn();
const offline = { save: vi.fn(), read: vi.fn() };
const memory = {
  items: [],
  moved: {} as Record<string, "arrived" | "ended">,
  parcelState: (_mission: string, _parcel: string) => "inTransit",
};
const list = vi.fn();
const open = vi.fn();
vi.mock("@/lib/data", () => ({
  DutyRefused: class extends Error {},
  driverAuthPort: () => ({ restore: vi.fn() }),
  dutyPort: () => ({ get, set }),
  offlineMissions: () => offline,
  missionPort: () => ({
    expireDue: () => Promise.resolve([]),
    list,
    offers: open,
  }),
}));
vi.mock("@/lib/data/live-channel", () => ({ liveChannel: () => ({}) }));
vi.mock("@/lib/data/api-domains", () => ({ usesApi: () => true }));
const channel = { up: false };
vi.mock("@/lib/live-missions", () => ({ useLiveMissions: () => channel.up }));
vi.mock("@/components/require-session", () => ({ useSession: () => ({ driverId: "d1" }) }));
vi.mock("@/components/delivery-memory", () => ({
  useDeliveryMemory: () => memory,
}));

const { FIXTURE_MISSIONS } = await import("@/lib/data/fixtures/missions");
const { MissionsProvider, useMissions } = await import("./missions-provider");
const { NetworkError } = await import("@/lib/data/api/errors");
const { serverClock } = await import("@/lib/server-clock");

let root: Root;
const render = () => act(async () => root.render(<MissionsProvider>{null}</MissionsProvider>));
const tick = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

beforeEach(() => {
  vi.useFakeTimers();
  get.mockReset();
  offline.save.mockReset();
  offline.read.mockReset();
  offline.read.mockResolvedValue(null);
  memory.moved = {};
  memory.parcelState = () => "inTransit";
  open.mockReset();
  open.mockResolvedValue({ missions: [], serverNow: "2026-12-09T10:00:00.000Z" });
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
    get.mockImplementationOnce(() =>
      after(8_000, () => {
        throw new NetworkError();
      }),
    );
    await show();
    // The poll at 5 s succeeded, the next one is at 10 s.
    await tick(8_000);
    expect(state.duty).not.toBeNull();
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

describe("LIV-10 #612 the missions of the offline copy", () => {
  const ON = { onDuty: true, since: "2026-12-09T09:00:00.000Z" };
  const OFF = { onDuty: false, since: null };
  const mission = (id: string) => ({ ...FIXTURE_MISSIONS[0]!, id, status: "accepted" as const });
  const serve = (...ids: string[]) =>
    list.mockResolvedValue({
      missions: ids.map(mission),
      serverNow: "2026-12-09T10:00:00.000Z",
    });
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
  const ids = () => state.missions.map((m) => m.id);

  it("LIV-10 #612 a first read that fails shows the copy, still says offline, and a success replaces it", async () => {
    offline.read.mockResolvedValue({ duty: ON, missions: [mission("kept")] });
    get.mockRejectedValue(new NetworkError());
    await show();
    expect(offline.read).toHaveBeenCalledWith("d1");
    expect(state.duty).toEqual(ON);
    expect(ids()).toEqual(["kept"]);
    expect(state.offers).toEqual([]);
    expect(state.failed).toBe("offline");
    expect(offline.save).toHaveBeenLastCalledWith("d1", {
      duty: ON,
      missions: [mission("kept")],
    });

    get.mockResolvedValue(ON);
    serve("new");
    await tick(POLL_MS);
    expect(ids()).toEqual(["new"]);
    expect(state.failed).toBeNull();
    expect(offline.save).toHaveBeenLastCalledWith("d1", { duty: ON, missions: [mission("new")] });
  });

  it("LIV-10 #612 a copy read that ends after a success changes nothing", async () => {
    let give!: (value: unknown) => void;
    offline.read.mockReturnValue(new Promise((resolve) => (give = resolve)));
    get.mockRejectedValueOnce(new NetworkError());
    get.mockResolvedValue(OFF);
    await show();
    await tick(POLL_MS);
    await act(async () => give({ duty: ON, missions: [mission("kept")] }));
    expect(state.duty).toEqual(OFF);
    expect(ids()).toEqual([]);
  });

  it("LIV-10 #612 after a success, a lost read keeps what is shown and reads no copy", async () => {
    get.mockResolvedValueOnce(OFF);
    get.mockRejectedValue(new NetworkError());
    await show();
    await tick(POLL_MS);
    expect(offline.read).not.toHaveBeenCalled();
    expect(state.duty).toEqual(OFF);
  });

  it("LIV-10 #612 a mission the server already ended is not saved", async () => {
    memory.moved = { done: "ended" };
    get.mockResolvedValue(ON);
    serve("done", "open");
    await show();
    const saved = offline.save.mock.lastCall![1] as { missions: { id: string; status: string }[] };
    expect(saved.missions.map((m) => [m.id, m.status])).toEqual([
      ["done", "finished"],
      ["open", "accepted"],
    ]);
  });

  it("LIV-10 R402 #612 a parcel the server saw handed over is saved as done, without its code check", async () => {
    const check = { alg: "x" } as never;
    const items = ["given", "failed", "kept", "left"].map((parcelId) => ({
      parcelId,
      barcode: parcelId,
      offlineCheck: check,
      outcome: null,
      agentValidation: null,
    }));
    const states: Record<string, string> = {
      given: "handedOver",
      failed: "failed",
      kept: "pendingCheck",
    };
    memory.parcelState = (_, parcel) => states[parcel] ?? "inTransit";
    get.mockResolvedValue(ON);
    list.mockResolvedValue({
      missions: [{ ...mission("m1"), items }],
      serverNow: "2026-12-09T10:00:00.000Z",
    });
    await show();
    const saved = offline.save.mock.lastCall![1] as { missions: { items: typeof items }[] };
    expect(saved.missions[0]!.items.map((i) => [i.parcelId, i.outcome, i.offlineCheck])).toEqual([
      ["given", "delivered", null],
      ["failed", "failed", null],
      ["kept", null, check],
      ["left", null, check],
    ]);
  });

  const parcel = (parcelId: string) => ({
    parcelId,
    barcode: parcelId,
    offlineCheck: null,
    outcome: null,
    agentValidation: null,
  });
  const savedIds = () =>
    (offline.save.mock.lastCall![1] as { missions: { id: string }[] }).missions.map((m) => m.id);
  const put = (id: string) => () =>
    act(async () => state.learned((known) => [...known, mission(id)]));

  it("LIV-10 what an answer said is shown and saved, though every read after it fails", async () => {
    get.mockResolvedValueOnce(ON);
    get.mockRejectedValue(new NetworkError());
    serve();
    await show();
    await put("taken")();
    await tick(POLL_MS);
    expect(state.failed).toBe("offline");
    expect(ids()).toEqual(["taken"]);
    expect(savedIds()).toEqual(["taken"]);
  });

  it("LIV-10 a read asked before an answer does not take it back", async () => {
    get.mockResolvedValue(ON);
    serve();
    await show();
    let give!: (value: unknown) => void;
    list.mockReturnValueOnce(new Promise((resolve) => (give = resolve)));
    await tick(POLL_MS);
    await put("taken")();
    await act(async () => give({ missions: [], serverNow: "2026-12-09T10:00:00.000Z" }));
    expect(ids()).toEqual(["taken"]);
    expect(savedIds()).toEqual(["taken"]);
  });

  it("LIV-10 a later read replaces what an answer said", async () => {
    get.mockResolvedValue(ON);
    serve();
    await show();
    await put("taken")();
    await tick(POLL_MS);
    expect(ids()).toEqual([]);
  });

  it("LIV-10 a mission learned as taken is no longer offered", async () => {
    get.mockResolvedValueOnce(ON);
    get.mockRejectedValue(new NetworkError());
    serve();
    open.mockResolvedValue({
      missions: [
        { ...mission("taken"), status: "proposed" },
        { ...mission("other"), status: "proposed" },
      ],
      serverNow: "2026-12-09T10:00:00.000Z",
    });
    await show();
    await put("taken")();
    expect(state.offers.map((o) => o.id)).toEqual(["other"]);
  });

  it.each([
    ["settled on the phone", { a: "handedOver", b: "failed" }, null],
    ["seen by the server", {}, "delivered" as const],
  ])(
    "LIV-10 a delivery with every parcel %s is not saved, and stays on screen",
    async (_, states: Record<string, string>, outcome) => {
      memory.parcelState = (_m, id) => states[id] ?? "inTransit";
      get.mockResolvedValue(ON);
      list.mockResolvedValue({
        missions: [
          {
            ...mission("done"),
            kind: "delivery",
            status: "arrived",
            items: [parcel("a"), parcel("b")].map((i) => ({ ...i, outcome })),
          },
          // Nothing says a pickup, or a delivery without its parcels yet, is over.
          {
            ...mission("pickup"),
            kind: "pickup",
            items: [{ ...parcel("c"), outcome: "delivered" }],
          },
          { ...mission("bare"), kind: "delivery", items: [] },
        ],
        serverNow: "2026-12-09T10:00:00.000Z",
      });
      await show();
      expect(savedIds()).toEqual(["pickup", "bare"]);
      expect(ids()).toEqual(["done", "pickup", "bare"]);
    },
  );

  it("LIV-10 a delivery with one of two parcels handed over is saved, the first one done", async () => {
    memory.parcelState = (_m, id) => (id === "a" ? "handedOver" : "inTransit");
    get.mockResolvedValue(ON);
    list.mockResolvedValue({
      missions: [{ ...mission("half"), kind: "delivery", items: [parcel("a"), parcel("b")] }],
      serverNow: "2026-12-09T10:00:00.000Z",
    });
    await show();
    const saved = offline.save.mock.lastCall![1] as {
      missions: { id: string; items: { outcome: string | null }[] }[];
    };
    expect(saved.missions.map((m) => m.items.map((i) => i.outcome))).toEqual([["delivered", null]]);
  });

  it("LIV-10 R402 the provider's time runs on the clock of the API answers", async () => {
    const at = Date.UTC(2030, 0, 1);
    vi.spyOn(serverClock, "nowMs").mockReturnValue(at);
    await show();
    expect(state.serverNowMs()).toBe(at);
    vi.restoreAllMocks();
  });
});
