import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as PhotoStoreModule from "@/lib/photo-store";
import type * as StorageModule from "@/lib/storage";
import { loadQueue, queueKey } from "@/lib/offline-queue";
import { resetSenders, RETRY_MS, type PendingAction, type PhotoFile } from "@/lib/delivery-sender";
import { useDeliveryMemory, type DeliveryMemory } from "./delivery-memory";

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
/** The app closed and opened again: only the row and the files stay. */
async function restart(driverId = "d1") {
  unmount();
  resetSenders();
  await mount(driverId);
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

/** Submits an action while there is no network: it waits in the queue. True when the phone could keep it. */
async function keep(item: PendingAction, list: PhotoFile[] = proofFiles()) {
  const calls = [port.uploadPhoto, port.submitProof, port.deliveryFailed];
  const before = calls.map((c) => c.getMockImplementation());
  for (const call of calls)
    call.mockImplementation(async () => ({
      ok: false,
      reason: call === port.uploadPhoto ? "unavailable" : "offline",
      offline: true,
      serverNow: NOW,
    }));
  let durable = false;
  await act(async () => {
    const out = await mem().submit(item, { files: list });
    durable = out.kind === "kept" && out.durable;
  });
  await settle();
  calls.forEach((call, i) => {
    call.mockClear();
    call.mockImplementation(before[i]!);
  });
  return durable;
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
  resetSenders();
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
    await restart();
    expect(mem().items).toHaveLength(1);
    expect(files.size).toBe(2);
    await retry();
    expect(mem().items).toEqual([]);
  });

  it("T16 LIV-10 order: proof, failure and cash of a mission go in that order", async () => {
    const order: string[] = [];
    port.submitProof.mockImplementation(async () => (order.push("proof"), verified));
    port.deliveryFailed.mockImplementation(async () => {
      order.push("failure");
      return answer({
        ok: true,
        mission: { status: "finished", items: [{ outcome: "failed" }], cashMillimes: null },
      });
    });
    cash.enterMissionCash.mockImplementation(async () => (order.push("cash"), { ok: true }));
    await keep(proofItem("p0"));
    await keep(failureItem, [{ id: "ff", blob: blob() }]);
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
    await keep(proofItem());
    port.submitProof.mockResolvedValueOnce(answer({ ok: false, reason: "offline" }));
    await retry();
    expect(mem().items).toHaveLength(1);
    expect(files.size).toBe(0);
    await retry();
    expect(port.uploadPhoto).toHaveBeenCalledTimes(2);
    expect(port.submitProof.mock.calls.map((c) => c[2].eventId)).toEqual(["e1", "e1"]);
    expect(mem().items).toEqual([]);
  });

  it("T16 LIV-10 a crash between upload and event resumes with the stored photo ids", async () => {
    await keep(proofItem());
    port.submitProof.mockImplementationOnce(() => new Promise(() => {}));
    act(() => void mem().retry());
    await settle();
    expect(loadQueue("d1").items).toHaveLength(1);
    await restart();
    await retry();
    expect(port.uploadPhoto).toHaveBeenCalledTimes(2);
    expect(port.submitProof.mock.calls[1]?.[2].proof.photoId).toBe("id-e1-kp");
    expect(mem().items).toEqual([]);
  });

  it("T16 LIV-10 a lost upload answer is retried with the same key and keeps the file", async () => {
    await keep(proofItem());
    port.uploadPhoto.mockResolvedValueOnce({ ok: false, reason: "unavailable" });
    await retry();
    expect(port.submitProof).not.toHaveBeenCalled();
    expect(files.size).toBe(2);
    await retry();
    expect(port.uploadPhoto.mock.calls.map((c) => c[2])).toEqual(["e1-ks", "e1-ks", "e1-kp"]);
  });

  it("T18 LIV-10 the failed delivery's one file is kept while another parcel needs it, then reported", async () => {
    await keep(failureItem, [{ id: "ff", blob: blob() }]);
    port.uploadPhoto
      .mockResolvedValueOnce({ ok: true, photoId: "id-k0" })
      .mockResolvedValueOnce({ ok: false, reason: "unavailable" });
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
      await keep(proofItem(A, "e1"));
      await keep(proofItem(B, "e2"), proofFiles("e2"));
      port.uploadPhoto.mockResolvedValueOnce({ ok: false, reason });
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
    // Only after a restart are the images gone for good: the running app still holds them.
    await restart();
    await retry();
    expect(mem().problem("m1", A)).toEqual({ kind: "photo", reason: "lost" });
    await restart();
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

  it("T16 LIV-10 storage full: it says the phone cannot keep it, and still sends it", async () => {
    broken.put = true;
    expect(await keep(proofItem())).toBe(false);
    expect(files.size).toBe(0);
    await retry();
    expect(mem().items).toEqual([]);
    expect(port.submitProof).toHaveBeenCalledTimes(1);
  });

  it("T16 LIV-10 a queue row that cannot be written: kept in memory only, and sent", async () => {
    broken.row = true;
    expect(await keep(proofItem())).toBe(false);
    expect(loadQueue("d1").items).toEqual([]);
    await retry();
    expect(port.submitProof).toHaveBeenCalledTimes(1);
  });

  it("T16 LIV-10 at start the driver's unused files are swept, another driver's stay", async () => {
    await keep(proofItem());
    files.set("orphan", { driverId: "d1" });
    files.set("theirs", { driverId: "d2" });
    await restart();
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
    await keep(proofItem());
    lostThenVerified();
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
    await keep(proofItem());
    lostThenVerified();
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
const cashEntry = {
  missionId: "m9",
  trackingCode: "FG-Y",
  collectedMillimes: null,
  expectedMillimes: 1000,
};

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
    expect(mem().items).toEqual([]);
    unmount();
    await mount("d1");
  }

  it("T16 LIV-10 during an upload: its photo id is kept, nothing else goes out, and the rest is sent when d1 is back", async () => {
    await keep(proofItem());
    await signOutDuring(port.uploadPhoto, { ok: true, photoId: "id-e1-ks" });
    await retry();
    expect(port.uploadPhoto.mock.calls.map((c) => c[2])).toEqual(["e1-kp"]);
    expect(port.submitProof.mock.calls[0]?.[2].eventId).toBe("e1");
    expect(mem().items).toEqual([]);
  });

  it("T16 LIV-10 during the proof: its answer is applied to d1, the next one waits for d1", async () => {
    await keep(proofItem());
    await keep(proofItem(B, "e2"), proofFiles("e2"));
    await signOutDuring(port.submitProof, verified);
    expect(loadQueue("d1").items.map((i) => i.kind === "proof" && i.parcelId)).toEqual([B]);
  });

  it("T18 LIV-10 during the failed delivery: its answer is applied to d1", async () => {
    await keep(failureItem, [{ id: "ff", blob: blob() }]);
    await signOutDuring(port.deliveryFailed, answer({ ok: true, mission: { status: "arrived" } }));
    expect(mem().parcelState("m1", A)).toBe("failed");
    expect(mem().items).toEqual([]);
  });

  it("T27 LIV-10 during the cash entry: its answer is applied to d1", async () => {
    // The entry is sent as soon as it is queued.
    await signOutDuring(cash.enterMissionCash, { ok: true }, () => mem().queueCash(cashEntry));
    expect(mem().items).toEqual([]);
  });
});

describe("LIV-10 nothing is lost by the phone", () => {
  it("T16 LIV-10 the sweep leaves the files of an item still being written", async () => {
    unmount();
    resetSenders();
    const listed = deferred();
    const second = deferred();
    broken.owners = listed.promise;
    broken.holdPut = { id: "e1-fp", until: second.promise };
    await mount();
    act(() => void mem().submit(proofItem(), { files: proofFiles() }));
    await settle();
    expect([...files.keys()]).toEqual(["e1-fs"]);
    await act(async () => listed.resolve());
    await settle();
    expect([...files.keys()]).toEqual(["e1-fs"]);
    await act(async () => second.resolve());
    await settle();
    expect(port.uploadPhoto).toHaveBeenCalledTimes(2);
  });

  it("T16 LIV-10 a store that cannot be read stops the run and keeps everything", async () => {
    await keep(proofItem());
    await restart();
    broken.get = true;
    await retry();
    expect(mem().items).toHaveLength(1);
    expect(mem().problems).toEqual([]);
    expect(files.size).toBe(2);
  });

  it("T16 LIV-10 an uploaded file stays while the row cannot say it is uploaded", async () => {
    await keep(proofItem());
    port.submitProof.mockResolvedValue(answer({ ok: false, reason: "offline" }));
    broken.row = true;
    await retry();
    expect(port.submitProof).toHaveBeenCalledTimes(1);
    expect(files.size).toBe(2);
  });

  it("T16 LIV-10 files stay while the row cannot say the item is dropped", async () => {
    await keep(proofItem());
    port.uploadPhoto.mockResolvedValue({ ok: false, reason: "photoRefused" });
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
    localStorage.setItem(queueKey("d1"), JSON.stringify({ items: [], wrong: { [`m1:${A}`]: 2 } }));
    await restart();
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

  it("T16 LIV-10 a second proof of a parcel that waits is not taken, and no file is left of it", async () => {
    await keep(proofItem());
    let out: unknown;
    await act(async () => void (out = await mem().submit(proofItem(A, "e2"), {})));
    expect(out).toMatchObject({ kind: "waiting" });
    expect(mem().items).toHaveLength(1);
    expect([...files.keys()].sort()).toEqual(["e1-fp", "e1-fs"]);
  });

  it("T16 LIV-10 a problem keeps the kind of the proof", async () => {
    port.submitProof.mockResolvedValue(
      answer({ ok: true, status: "rejected", reason: "timeOutOfWindow", missionStatus: "arrived" }),
    );
    await keep(proofItem());
    await retry();
    expect(mem().problemProof("m1", A)).toBe("signatureAndPhoto");
    await restart();
    expect(mem().problems[0]?.proof).toBe("signatureAndPhoto");
  });
});
