import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as PhotoStoreModule from "@/lib/photo-store";
import type * as StorageModule from "@/lib/storage";
import { loadQueue, queueKey } from "@/lib/offline-queue";
import { DRAIN_CAP_MS, RETRY_MS, useDeliveryMemory, type DeliveryMemory } from "./delivery-memory";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = "2026-12-09T10:00:00.000Z";
const A = "5d3a8c10-6b2e-4f41-9a77-1c0e2b8d4a01";
const B = "5d3a8c10-6b2e-4f41-9a77-1c0e2b8d4a02";
const port = { submitProof: vi.fn(), uploadPhoto: vi.fn(), deliveryFailed: vi.fn() };
const cash = { enterMissionCash: vi.fn() };
vi.mock("@/lib/data", () => ({ missionPort: () => port, cashPort: () => cash }));
const files = vi.hoisted(() => new Map<string, { driverId: string }>());
const broken = vi.hoisted(() => ({
  put: false,
  row: false,
  get: false,
  /** Holds the next sweep's listing, and the put of this file, until released. */
  owners: null as null | Promise<void>,
  holdPut: null as null | { id: string; until: Promise<void> },
}));
vi.mock("@/lib/storage", async (original) => {
  const real = await original<typeof StorageModule>();
  return {
    ...real,
    writeItem: (key: string, value: string) => !broken.row && real.writeItem(key, value),
  };
});
vi.mock("@/lib/photo-store", async (original) => {
  const real = await original<typeof PhotoStoreModule>();
  const { memoryPhotoBackend } = await import("@/lib/photo-store.fake");
  const { backend } = memoryPhotoBackend(files as never);
  const put = backend.put;
  backend.put = async (id, photo) => {
    if (broken.put) throw new Error("full");
    if (broken.holdPut?.id === id) await broken.holdPut.until;
    await put(id, photo);
  };
  const get = backend.get;
  backend.get = async (id) => {
    if (broken.get) throw new Error("closed");
    return get(id);
  };
  const owners = backend.owners;
  backend.owners = async () => {
    await broken.owners;
    return owners();
  };
  return { ...real, photoStore: real.createPhotoStore(backend) };
});

const refresh = vi.fn(() => Promise.resolve());
const seen: { memory: DeliveryMemory | null } = { memory: null };
const mem = (): DeliveryMemory => seen.memory as DeliveryMemory;
let root: Root | null = null;

// Stable, as in the provider.
const noteServerTime = () => {};
function Probe({ driverId }: { driverId: string }) {
  const memory = useDeliveryMemory({ driverId, noteServerTime, refresh });
  useEffect(() => {
    seen.memory = memory;
  });
  return null;
}

/** Lets the async steps of a run (store, port, state) finish. */
async function settle() {
  for (let i = 0; i < 20; i += 1) await act(async () => void (await Promise.resolve()));
}
async function mount(driverId = "d1") {
  root = createRoot(document.createElement("div"));
  await act(async () => root?.render(<Probe driverId={driverId} />));
  await settle();
}
function unmount() {
  act(() => root?.unmount());
  root = null;
}
async function retry() {
  await act(async () => {
    await mem().retry();
  });
  await settle();
}

const onLine = (value: boolean) => vi.spyOn(navigator, "onLine", "get").mockReturnValue(value);
const answer = (extra: Record<string, unknown>) => ({ serverNow: NOW, ...extra });
const verified = answer({ ok: true, status: "verified", reason: null, missionStatus: "arrived" });
const blob = () => new Blob(["photo"], { type: "image/jpeg" });

const proofItem = (parcelId = A, eventId = "e1") => ({
  kind: "proof" as const,
  missionId: "m1",
  parcelId,
  trackingCode: "FG-X",
  request: {
    eventId,
    occurredAt: "2026-12-09T09:59:00.000Z",
    clientSentAt: "x",
    proof: {
      kind: "signatureAndPhoto" as const,
      signaturePhotoId: `${eventId}-ks`,
      photoId: `${eventId}-kp`,
    },
  },
  photos: [
    { key: `${eventId}-ks`, file: `${eventId}-fs`, bytes: 5, photoId: null },
    { key: `${eventId}-kp`, file: `${eventId}-fp`, bytes: 5, photoId: null },
  ],
});
const proofFiles = (eventId = "e1") => [
  { id: `${eventId}-fs`, blob: blob() },
  { id: `${eventId}-fp`, blob: blob() },
];
const failureItem = {
  kind: "failure" as const,
  missionId: "m1",
  trackingCode: "FG-X",
  failure: {
    eventId: "f1",
    occurredAt: "2026-12-09T09:59:30.000Z",
    parcels: [A, B].map((parcelId, i) => ({
      parcelId,
      reasonCode: "recipientAbsent" as const,
      photoId: `k${i}`,
      offlineFailedAttempts: 0,
    })),
  },
  photos: [
    { key: "k0", file: "ff", bytes: 5, photoId: null },
    { key: "k1", file: "ff", bytes: 5, photoId: null },
  ],
};

async function keep(item: Parameters<DeliveryMemory["queueWithPhotos"]>[0], list = proofFiles()) {
  let stored = false;
  await act(async () => {
    stored = await mem().queueWithPhotos(item, list);
  });
  return stored;
}
const uploadOk = () =>
  port.uploadPhoto.mockImplementation(async (_m: string, _b: Blob, key: string) => ({
    ok: true,
    photoId: `id-${key}`,
  }));

beforeEach(async () => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  localStorage.clear();
  files.clear();
  broken.put = false;
  broken.row = false;
  broken.get = false;
  broken.owners = null;
  broken.holdPut = null;
  onLine(false);
  uploadOk();
  port.submitProof.mockResolvedValue(verified);
  port.deliveryFailed.mockResolvedValue(answer({ ok: true, mission: { status: "arrived" } }));
  cash.enterMissionCash.mockResolvedValue({ ok: true });
  await mount();
});
afterEach(() => {
  if (root !== null) unmount();
  vi.useRealTimers();
});

describe("LIV-10 photos kept on the phone and sent later", () => {
  it("T16 LIV-10 uploads each file with its key, swaps the ids in and removes the files", async () => {
    expect(await keep(proofItem())).toBe(true);
    expect(mem().parcelState("m1", A)).toBe("pendingCheck");
    expect(files.size).toBe(2);
    await retry();
    expect(port.uploadPhoto.mock.calls.map((c) => c[2])).toEqual(["e1-ks", "e1-kp"]);
    expect(port.submitProof.mock.calls[0]?.[2]).toMatchObject({
      eventId: "e1",
      occurredAt: "2026-12-09T09:59:00.000Z",
      proof: { kind: "signatureAndPhoto", signaturePhotoId: "id-e1-ks", photoId: "id-e1-kp" },
    });
    expect(mem().items).toEqual([]);
    expect(files.size).toBe(0);
    expect(mem().parcelState("m1", A)).toBe("handedOver");
  });

  it("T16 LIV-10 a queued item and its files survive a reload", async () => {
    await keep(proofItem());
    unmount();
    await mount();
    expect(mem().items).toHaveLength(1);
    expect(files.size).toBe(2);
    await retry();
    expect(mem().items).toEqual([]);
  });

  it("T16 LIV-10 order: proof, failure and cash go first in, first out", async () => {
    const order: string[] = [];
    port.submitProof.mockImplementation(async () => (order.push("proof"), verified));
    port.deliveryFailed.mockImplementation(async () => {
      order.push("failure");
      return answer({ ok: true, mission: { status: "finished" } });
    });
    cash.enterMissionCash.mockImplementation(async () => (order.push("cash"), { ok: true }));
    await keep(proofItem("p0"));
    await keep(failureItem, [{ id: "ff", blob: blob() }]);
    cash.enterMissionCash.mockClear();
    await act(async () =>
      mem().queueCash({
        missionId: "m1",
        trackingCode: "FG-X",
        collectedMillimes: null,
        expectedMillimes: 1000,
      }),
    );
    await settle();
    expect(order).toEqual(["proof", "failure", "cash"]);
  });

  it("T16 LIV-10 an upload that worked is not repeated after the event is lost; same event id", async () => {
    port.submitProof.mockResolvedValueOnce(answer({ ok: false, reason: "offline" }));
    await keep(proofItem());
    await retry();
    expect(mem().items).toHaveLength(1);
    expect(files.size).toBe(0);
    await retry();
    expect(port.uploadPhoto).toHaveBeenCalledTimes(2);
    expect(port.submitProof.mock.calls.map((c) => c[2].eventId)).toEqual(["e1", "e1"]);
    expect(mem().items).toEqual([]);
  });

  it("T16 LIV-10 a crash between upload and event resumes with the stored photo ids", async () => {
    port.submitProof.mockImplementationOnce(() => new Promise(() => {}));
    await keep(proofItem());
    act(() => void mem().retry());
    await settle();
    unmount();
    expect(loadQueue("d1").items).toHaveLength(1);
    await mount();
    await retry();
    expect(port.uploadPhoto).toHaveBeenCalledTimes(2);
    expect(port.submitProof.mock.calls[1]?.[2].proof.photoId).toBe("id-e1-kp");
    expect(mem().items).toEqual([]);
  });

  it("T16 LIV-10 a lost upload answer is retried with the same key and keeps the file", async () => {
    port.uploadPhoto.mockResolvedValueOnce({ ok: false, reason: "unavailable" });
    await keep(proofItem());
    await retry();
    expect(port.submitProof).not.toHaveBeenCalled();
    expect(files.size).toBe(2);
    await retry();
    expect(port.uploadPhoto.mock.calls.map((c) => c[2])).toEqual(["e1-ks", "e1-ks", "e1-kp"]);
  });

  it("T18 LIV-10 the failed delivery's one file is kept while another parcel needs it, then reported", async () => {
    port.uploadPhoto
      .mockResolvedValueOnce({ ok: true, photoId: "id-k0" })
      .mockResolvedValueOnce({ ok: false, reason: "unavailable" });
    await keep(failureItem, [{ id: "ff", blob: blob() }]);
    expect(mem().parcelState("m1", B)).toBe("pendingFailure");
    expect(mem().pendingFailureCount("m1")).toBe(2);
    await retry();
    expect(files.size).toBe(1);
    await retry();
    expect(files.size).toBe(0);
    expect(
      port.deliveryFailed.mock.calls[0]?.[1].parcels.map((p: { photoId: string }) => p.photoId),
    ).toEqual(["id-k0", "id-k1"]);
    expect(mem().parcelState("m1", A)).toBe("failed");
  });

  it.each(["invalidPhoto", "photoRefused", "missionEnded", "notFound", "illegalMove"])(
    "T16 LIV-10 an upload refused for good (%s) drops the item, shows a problem and does not block the next",
    async (reason) => {
      port.uploadPhoto.mockResolvedValueOnce({ ok: false, reason });
      await keep(proofItem(A, "e1"));
      await keep(proofItem(B, "e2"), proofFiles("e2"));
      await retry();
      expect(mem().items).toEqual([]);
      expect(files.size).toBe(0);
      expect(mem().problem("m1", A)).not.toBeNull();
      expect(mem().parcelState("m1", B)).toBe("handedOver");
      expect(mem().problems).toMatchObject([
        { parcelId: A, action: "proof", trackingCode: "FG-X" },
      ]);
    },
  );

  it("T16 LIV-10 a file lost from the phone drops the item with its own words; problems survive a reload until dismissed", async () => {
    await keep(proofItem());
    files.clear();
    await retry();
    expect(mem().problem("m1", A)).toEqual({ kind: "photo", reason: "lost" });
    unmount();
    await mount();
    expect(mem().problem("m1", A)).toEqual({ kind: "photo", reason: "lost" });
    await act(async () => mem().clearProblem("m1", A));
    expect(loadQueue("d1").problems).toEqual({});
  });

  it("T18 LIV-10 a failed delivery refused for good puts a problem on each of its parcels", async () => {
    port.deliveryFailed.mockResolvedValue(answer({ ok: false, reason: "parcelState" }));
    await keep(failureItem, [{ id: "ff", blob: blob() }]);
    await retry();
    expect(mem().items).toEqual([]);
    expect(mem().problems.map((p) => [p.parcelId, p.action])).toEqual([
      [A, "failure"],
      [B, "failure"],
    ]);
  });

  it("T16 LIV-10 storage full: nothing is queued and it says so", async () => {
    broken.put = true;
    expect(await keep(proofItem())).toBe(false);
    expect(mem().items).toEqual([]);
    expect(files.size).toBe(0);
  });

  it("T16 LIV-10 a queue row that cannot be written rolls the files back", async () => {
    broken.row = true;
    expect(await keep(proofItem())).toBe(false);
    expect(mem().items).toEqual([]);
    expect(files.size).toBe(0);
  });

  it("T16 LIV-10 at start the driver's unused files are swept, another driver's stay", async () => {
    await keep(proofItem());
    files.set("orphan", { driverId: "d1" });
    files.set("theirs", { driverId: "d2" });
    unmount();
    await mount();
    expect([...files.keys()].sort()).toEqual(["e1-fp", "e1-fs", "theirs"]);
  });

  it("T16 LIV-10 a row written before photos still loads", () => {
    localStorage.setItem(
      queueKey("d3"),
      JSON.stringify({
        items: [
          {
            kind: "proof",
            missionId: "m1",
            parcelId: A,
            trackingCode: "FG-X",
            queuedAt: NOW,
            request: {
              eventId: "e",
              occurredAt: NOW,
              proof: { kind: "code", code: "1111", checkedOffline: true },
            },
          },
        ],
        wrong: {},
        locked: {},
        finished: {},
      }),
    );
    expect(loadQueue("d3").items).toHaveLength(1);
    expect(loadQueue("d3").problems).toEqual({});
  });
});

describe("LIV-10 #448 the queue retries without a tap", () => {
  const lostThenVerified = () =>
    port.submitProof
      .mockResolvedValueOnce(answer({ ok: false, reason: "offline" }))
      .mockResolvedValue(verified);

  it("#448 by timer, 30 s after the end of the last run", async () => {
    vi.useFakeTimers();
    onLine(true);
    lostThenVerified();
    await keep(proofItem());
    await act(async () => vi.advanceTimersByTimeAsync(RETRY_MS));
    await settle();
    expect(port.submitProof).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(RETRY_MS - 1));
    expect(port.submitProof).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    await settle();
    expect(port.submitProof).toHaveBeenCalledTimes(2);
    expect(mem().items).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["visibilitychange", "focus"])("#448 on %s", async (name) => {
    lostThenVerified();
    await keep(proofItem());
    await retry();
    onLine(true);
    await act(async () => {
      (name === "focus" ? window : document).dispatchEvent(new Event(name));
    });
    await settle();
    expect(mem().items).toEqual([]);
  });

  it("#448 no timer when nothing waits, and none after unmount", async () => {
    vi.useFakeTimers();
    onLine(true);
    expect(vi.getTimerCount()).toBe(0);
    await keep(proofItem());
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});

const deferred = <T = void,>() => {
  let resolve: (v: T) => void = () => {};
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};
const drain = () => {
  const out: { value: boolean | null } = { value: null };
  act(
    () =>
      void mem()
        .drain()
        .then((v) => (out.value = v)),
  );
  return out;
};
const cashEntry = {
  missionId: "m9",
  trackingCode: "FG-Y",
  collectedMillimes: null,
  expectedMillimes: 1000,
};

describe("LIV-10 drain: nothing live overtakes a waiting proof", () => {
  it("LIV-10 true at once when nothing waits", async () => {
    expect(await mem().drain()).toBe(true);
    expect(port.submitProof).not.toHaveBeenCalled();
  });

  it("LIV-10 a waiting failed delivery or cash entry holds nothing back, but is sent", async () => {
    port.deliveryFailed.mockImplementation(() => new Promise(() => {}));
    await keep(failureItem, [{ id: "ff", blob: blob() }]);
    const out = drain();
    await settle();
    expect(out.value).toBe(true);
    expect(port.deliveryFailed).toHaveBeenCalledTimes(1);
  });

  it("LIV-10 joins the run in progress: one send, true once the proof is answered", async () => {
    const answerIt = deferred<unknown>();
    port.submitProof.mockImplementationOnce(() => answerIt.promise);
    await keep(proofItem());
    act(() => void mem().retry());
    await settle();
    const out = drain();
    await settle();
    expect(out.value).toBeNull();
    await act(async () => answerIt.resolve(verified));
    await settle();
    expect(out.value).toBe(true);
    expect(port.submitProof).toHaveBeenCalledTimes(1);
  });

  it("LIV-10 true as soon as no proof waits, whatever is still being sent behind", async () => {
    cash.enterMissionCash.mockImplementation(() => new Promise(() => {}));
    await keep(proofItem());
    await act(async () => mem().queueCash(cashEntry));
    const out = drain();
    await settle();
    expect(out.value).toBe(true);
    expect(mem().items.map((i) => i.kind)).toEqual(["cash"]);
  });

  it("LIV-10 false when the run stopped with a proof waiting", async () => {
    port.submitProof.mockResolvedValue(answer({ ok: false, reason: "unavailable" }));
    await keep(proofItem());
    const out = drain();
    await settle();
    expect(out.value).toBe(false);
  });

  it("LIV-10 false after the cap", async () => {
    vi.useFakeTimers();
    port.submitProof.mockImplementation(() => new Promise(() => {}));
    await keep(proofItem());
    const out = drain();
    await act(async () => vi.advanceTimersByTimeAsync(DRAIN_CAP_MS - 1));
    expect(out.value).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(out.value).toBe(false);
  });

  const inFlight = (work: () => Promise<unknown>) =>
    act(() => void mem().liveProof(new Date().toISOString(), work));

  it("LIV-10 a live proof in flight counts as waiting; a drain asked before it does not wait for it", async () => {
    const sendIt = deferred();
    const own = drain();
    inFlight(() => sendIt.promise);
    const other = drain();
    await settle();
    expect(own.value).toBe(true);
    expect(other.value).toBeNull();
    await act(async () => sendIt.resolve());
    await settle();
    expect(other.value).toBe(true);
  });

  it("LIV-10 a live proof that ends up queued is sent before the drain says yes", async () => {
    const lost = deferred();
    inFlight(async () => {
      await lost.promise;
      await mem().queueWithPhotos(proofItem(), proofFiles());
    });
    const out = drain();
    await act(async () => lost.resolve());
    await settle();
    expect(port.submitProof).toHaveBeenCalledTimes(1);
    expect(out.value).toBe(true);
  });

  it("LIV-10 false after the cap while a live proof is still in flight", async () => {
    vi.useFakeTimers();
    inFlight(() => new Promise(() => {}));
    const out = drain();
    await act(async () => vi.advanceTimersByTimeAsync(DRAIN_CAP_MS));
    expect(out.value).toBe(false);
  });

  it("LIV-10 isLast reads what the phone knows now, not at the press", async () => {
    const mission = { id: "m1", items: [{ parcelId: A }, { parcelId: B }] };
    await keep(proofItem());
    const atPress = mem();
    expect(atPress.isLast(mission, B)).toBe(true);
    port.submitProof.mockResolvedValue(answer({ ok: false, reason: "parcelState" }));
    await retry();
    expect(atPress.isLast(mission, B)).toBe(false);
    expect(atPress.isLast(mission, A, B)).toBe(true);
  });
});

describe("LIV-10 a run stops with its provider (sign-out)", () => {
  /** Driver d1's run is held in `call`; d1 signs out, d2 signs in, then the answer arrives. */
  async function signOutDuring(
    call: ReturnType<typeof vi.fn>,
    result: unknown,
    start: () => void = () => void mem().retry(),
  ) {
    const held = deferred<unknown>();
    call.mockImplementationOnce(() => held.promise);
    act(start);
    await settle();
    const before = localStorage.getItem(queueKey("d1"));
    const kept = [...files.keys()].sort();
    unmount();
    await mount("d2");
    port.uploadPhoto.mockClear();
    port.submitProof.mockClear();
    port.deliveryFailed.mockClear();
    refresh.mockClear();
    await act(async () => held.resolve(result));
    await settle();
    expect(port.uploadPhoto).not.toHaveBeenCalled();
    expect(port.submitProof).not.toHaveBeenCalled();
    expect(port.deliveryFailed).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    expect(localStorage.getItem(queueKey("d1"))).toBe(before);
    expect([...files.keys()].sort()).toEqual(kept);
    unmount();
    await mount("d1");
  }

  it("T16 LIV-10 during an upload: nothing else goes out, and it is all sent when d1 is back", async () => {
    await keep(proofItem());
    await signOutDuring(port.uploadPhoto, { ok: true, photoId: "id-e1-ks" });
    await retry();
    expect(port.uploadPhoto.mock.calls.map((c) => c[2])).toEqual(["e1-ks", "e1-kp"]);
    expect(port.submitProof.mock.calls[0]?.[2].eventId).toBe("e1");
    expect(mem().items).toEqual([]);
  });

  it("T16 LIV-10 during the proof", async () => {
    await keep(proofItem());
    await keep(proofItem(B, "e2"), proofFiles("e2"));
    await signOutDuring(port.submitProof, verified);
    expect(mem().items).toHaveLength(2);
  });

  it("T18 LIV-10 during the failed delivery", async () => {
    await keep(failureItem, [{ id: "ff", blob: blob() }]);
    await signOutDuring(port.deliveryFailed, answer({ ok: true, mission: { status: "arrived" } }));
    expect(mem().items).toHaveLength(1);
  });

  it("T27 LIV-10 during the cash entry", async () => {
    // The entry is sent as soon as it is queued.
    await signOutDuring(cash.enterMissionCash, { ok: true }, () => mem().queueCash(cashEntry));
    expect(mem().items).toHaveLength(1);
  });
});

describe("LIV-10 nothing is lost by the phone", () => {
  it("T16 LIV-10 the sweep leaves the files of an item still being written", async () => {
    unmount();
    const listed = deferred();
    const second = deferred();
    broken.owners = listed.promise;
    broken.holdPut = { id: "e1-fp", until: second.promise };
    await mount();
    let stored: Promise<boolean> = Promise.resolve(false);
    act(() => void (stored = mem().queueWithPhotos(proofItem(), proofFiles())));
    await settle();
    expect([...files.keys()]).toEqual(["e1-fs"]);
    await act(async () => listed.resolve());
    await settle();
    expect([...files.keys()]).toEqual(["e1-fs"]);
    await act(async () => second.resolve());
    expect(await stored).toBe(true);
  });

  it("T16 LIV-10 a store that cannot be read stops the run and keeps everything", async () => {
    await keep(proofItem());
    broken.get = true;
    await retry();
    expect(mem().items).toHaveLength(1);
    expect(mem().problems).toEqual([]);
    expect(files.size).toBe(2);
  });

  it("T16 LIV-10 an uploaded file stays while the row cannot say it is uploaded", async () => {
    port.submitProof.mockResolvedValue(answer({ ok: false, reason: "offline" }));
    await keep(proofItem());
    broken.row = true;
    await retry();
    expect(port.submitProof).toHaveBeenCalledTimes(1);
    expect(files.size).toBe(2);
  });

  it("T16 LIV-10 files stay while the row cannot say the item is dropped", async () => {
    port.uploadPhoto.mockResolvedValue({ ok: false, reason: "photoRefused" });
    await keep(proofItem());
    broken.row = true;
    await retry();
    expect(mem().items).toEqual([]);
    expect(files.size).toBe(2);
  });

  it.each([
    ["hidden", () => vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden")],
    ["offline", () => onLine(false)],
  ])("#448 no retry by itself while %s", async (_n, make) => {
    vi.useFakeTimers();
    await keep(proofItem());
    onLine(true);
    make();
    await act(async () => vi.advanceTimersByTimeAsync(RETRY_MS * 2));
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await settle();
    expect(port.submitProof).not.toHaveBeenCalled();
  });

  it("T18 LIV-10 a queued failed delivery takes its wrong codes off when the server counts them", async () => {
    await act(async () => {
      mem().addWrong("m1", A);
      mem().addWrong("m1", A);
    });
    const counted = {
      ...failureItem,
      failure: {
        ...failureItem.failure,
        parcels: failureItem.failure.parcels.map((p) => ({ ...p, offlineFailedAttempts: 1 })),
      },
    };
    await keep(counted, [{ id: "ff", blob: blob() }]);
    await retry();
    expect(mem().wrongCount("m1", A)).toBe(1);
    expect(mem().wrongCount("m1", B)).toBe(0);
  });

  it("T16 LIV-10 a newer proof of a parcel removes the older one's files once the row is stored", async () => {
    await keep(proofItem());
    broken.row = true;
    expect(await keep(proofItem(A, "e2"), proofFiles("e2"))).toBe(false);
    expect([...files.keys()].sort()).toEqual(["e1-fp", "e1-fs"]);
    broken.row = false;
    await keep(proofItem(A, "e3"), proofFiles("e3"));
    await settle();
    expect([...files.keys()].sort()).toEqual(["e3-fp", "e3-fs"]);
    const code = { ...proofItem(A, "e4"), photos: [] };
    await act(async () => void mem().queue(code));
    await settle();
    expect(files.size).toBe(0);
  });

  it("T16 LIV-10 a problem keeps the kind of the proof", async () => {
    port.submitProof.mockResolvedValue(
      answer({ ok: true, status: "rejected", reason: "timeOutOfWindow", missionStatus: "arrived" }),
    );
    await keep(proofItem());
    await retry();
    expect(mem().problemProof("m1", A)).toBe("signatureAndPhoto");
    unmount();
    await mount();
    expect(mem().problems[0]?.proof).toBe("signatureAndPhoto");
  });
});
