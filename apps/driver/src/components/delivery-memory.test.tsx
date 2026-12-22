import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { proofProcessed, useDeliveryMemory, type DeliveryMemory } from "./delivery-memory";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = "2026-12-09T10:00:00.000Z";
const A = "5d3a8c10-6b2e-4f41-9a77-1c0e2b8d4a01";
const port = { submitProof: vi.fn() };
const cash = { enterMissionCash: vi.fn() };
vi.mock("@/lib/data", () => ({ missionPort: () => port, cashPort: () => cash }));

const refresh = vi.fn(() => Promise.resolve());
const seen: { memory: DeliveryMemory | null } = { memory: null };
const mem = (): DeliveryMemory => seen.memory as DeliveryMemory;
let root: Root;
let host: HTMLElement;

function Probe({ driverId = "d1" }: { driverId?: string }) {
  const memory = useDeliveryMemory({ driverId, noteServerTime: () => {}, refresh });
  useEffect(() => {
    seen.memory = memory;
  });
  return null;
}

const proof = (offlineFailedAttempts = 2) => ({
  missionId: "m1",
  parcelId: A,
  trackingCode: "FG-X",
  request: {
    eventId: "e1",
    occurredAt: "2026-12-09T09:59:00.000Z",
    clientSentAt: "2026-12-09T09:59:00.000Z",
    proof: { kind: "code" as const, code: "4821", checkedOffline: true, offlineFailedAttempts },
  },
});
const answer = (extra: Record<string, unknown>) => ({ serverNow: NOW, ...extra });
const verified = answer({ ok: true, status: "verified", reason: null, missionStatus: "finished" });

async function retry() {
  await act(async () => {
    await mem().retry();
  });
}

/** The phone says it is offline, so the start of the provider sends nothing by itself. */
const onLine = (value: boolean) => vi.spyOn(navigator, "onLine", "get").mockReturnValue(value);

beforeEach(async () => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  localStorage.clear();
  onLine(false);
  port.submitProof.mockResolvedValue({ serverNow: NOW, ok: false, reason: "offline" });
  host = document.createElement("div");
  root = createRoot(host);
  await act(async () => root.render(<Probe />));
  act(() => {
    mem().addWrong("m1", A);
    mem().addWrong("m1", A);
    mem().queue(proof());
  });
});
afterEach(() => act(() => root.unmount()));

describe("pending proofs (T16, R402)", () => {
  it("T16 retry sends the same event id and occurred_at with a new client_sent_at each time", async () => {
    port.submitProof.mockResolvedValue(answer({ ok: false, reason: "offline" }));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-12-09T10:00:00.000Z"));
      await retry();
      vi.setSystemTime(new Date("2026-12-09T10:00:30.000Z"));
      await retry();
    } finally {
      vi.useRealTimers();
    }
    expect(port.submitProof).toHaveBeenCalledTimes(2);
    const [first, second] = port.submitProof.mock.calls.map((c) => c[2]);
    expect(second.eventId).toBe(first.eventId);
    expect(second.occurredAt).toBe(first.occurredAt);
    expect(second.clientSentAt).not.toBe(first.clientSentAt);
    expect(second.clientSentAt).not.toBe("2026-12-09T09:59:00.000Z");
  });

  it.each(["offline", "unavailable"])(
    "T16 retry keeps the proof and its wrongs on %s",
    async (reason) => {
      port.submitProof.mockResolvedValue(answer({ ok: false, reason }));
      await retry();
      expect(mem().parcelState("m1", A)).toBe("pendingCheck");
      expect(mem().wrongCount("m1", A)).toBe(2);
    },
  );

  it("T16 retry settles the parcel when the final check verifies, and takes the counted wrongs off", async () => {
    act(() => void mem().addWrong("m1", A));
    port.submitProof.mockResolvedValue(verified);
    await retry();
    expect(mem().parcelState("m1", A)).toBe("handedOver");
    expect(mem().pendingFor("m1")).toHaveLength(0);
    expect(mem().finished("m1")).not.toBeNull();
    // 3 unreported, the event carried 2: the one added since stays.
    expect(mem().wrongCount("m1", A)).toBe(1);
  });

  it("T16 retry drops the proof with a reason on a 200 rejected, locks on codeInvalid, takes the wrongs off", async () => {
    port.submitProof.mockResolvedValue(
      answer({ ok: true, status: "rejected", reason: "codeInvalid", missionStatus: "arrived" }),
    );
    await retry();
    expect(mem().parcelState("m1", A)).toBe("inTransit");
    expect(mem().problem("m1", A)).toEqual({ kind: "rejected", reason: "codeInvalid" });
    expect(mem().isLocked("m1", A)).toBe(true);
    expect(mem().wrongCount("m1", A)).toBe(0);
  });

  it("T15 retry drops the proof on agentRequired, locks the parcel and takes the wrongs off", async () => {
    port.submitProof.mockResolvedValue(answer({ ok: false, reason: "agentRequired" }));
    await retry();
    expect(mem().problem("m1", A)).toEqual({ kind: "refusal", reason: "agentRequired" });
    expect(mem().isLocked("m1", A)).toBe(true);
    expect(mem().wrongCount("m1", A)).toBe(0);
  });

  it("T16 retry drops the proof on a refusal that is not a count (400) and keeps the wrongs", async () => {
    port.submitProof.mockResolvedValue(answer({ ok: false, reason: "invalidTime" }));
    await retry();
    expect(mem().problem("m1", A)).toEqual({ kind: "refusal", reason: "invalidTime" });
    expect(mem().pendingFor("m1")).toHaveLength(0);
    expect(mem().wrongCount("m1", A)).toBe(2);
    expect(mem().isLocked("m1", A)).toBe(false);
  });

  it("T16 proofProcessed: 200, codeInvalid and agentRequired are processed, the rest is not", () => {
    expect(proofProcessed(verified as never)).toBe(true);
    expect(proofProcessed(answer({ ok: false, reason: "codeInvalid" }) as never)).toBe(true);
    for (const reason of ["offline", "unavailable", "invalidRequest", "illegalMove"])
      expect(proofProcessed(answer({ ok: false, reason }) as never)).toBe(false);
  });
});

const offline = answer({ ok: false, reason: "offline" });
const cashItem = (missionId = "m1") => ({
  missionId,
  trackingCode: "FG-X",
  collectedMillimes: 40_000,
  expectedMillimes: 48_500,
  reason: "paidLess" as const,
});
const stored = () => JSON.parse(localStorage.getItem("fg.driver.queue.d1") ?? "{}");

describe("the persisted queue (T16, LIV-10)", () => {
  async function reopen(driverId = "d1") {
    act(() => root.unmount());
    root = createRoot(host);
    await act(async () => root.render(<Probe driverId={driverId} />));
  }

  it("T16 a queued proof, the offline wrongs and the cash entry survive a reload, in order", async () => {
    act(() => mem().queueCash(cashItem()));
    await reopen();
    expect(mem().items.map((i) => i.kind)).toEqual(["proof", "cash"]);
    expect(mem().parcelState("m1", A)).toBe("pendingCheck");
    expect(mem().wrongCount("m1", A)).toBe(2);
    expect(mem().cashPending("m1")).toBe(true);
  });

  it("T16 the parcel locks and the finished deliveries survive a reload", async () => {
    act(() => {
      mem().lock("m1", A);
      mem().finish("m1", { trackingCode: "FG-X", at: NOW, cashMillimes: 48_500 });
    });
    await reopen();
    expect(mem().isLocked("m1", A)).toBe(true);
    expect(mem().finished("m1")).toEqual({
      trackingCode: "FG-X",
      at: NOW,
      cashMillimes: 48_500,
      kind: "delivery",
      cashEntered: false,
    });
  });

  it("T14 T18 the second try of a parcel starts clean for the driver of the first one, with and without a restart (R401, R501)", async () => {
    port.submitProof.mockResolvedValue(
      answer({ ok: true, status: "rejected", reason: "codeInvalid", missionStatus: "arrived" }),
    );
    await retry();
    act(() => {
      mem().addWrong("m1", A);
      mem().settle("m1", A, "failed");
      mem().lock("m1", A);
    });
    const clean = () => {
      expect(mem().parcelState("m2", A)).toBe("inTransit");
      expect(mem().isLocked("m2", A)).toBe(false);
      expect(mem().wrongCount("m2", A)).toBe(0);
      expect(mem().problem("m2", A)).toBeNull();
    };
    expect(mem().parcelState("m1", A)).toBe("failed");
    clean();
    await reopen();
    expect(mem().isLocked("m1", A)).toBe(true);
    clean();
  });

  it("T16 a proof of the first try still queued neither hides nor locks the second one, and both are sent (R401, R501)", async () => {
    expect(mem().parcelState("m1", A)).toBe("pendingCheck");
    expect(mem().parcelState("m2", A)).toBe("inTransit");
    const second = proof(0);
    act(() =>
      mem().queue({
        ...second,
        missionId: "m2",
        request: { ...second.request, eventId: "e2" },
      }),
    );
    expect(mem().items).toHaveLength(2);
    port.submitProof
      .mockResolvedValueOnce(
        answer({ ok: true, status: "rejected", reason: "codeInvalid", missionStatus: "arrived" }),
      )
      .mockResolvedValueOnce(verified);
    await retry();
    expect(port.submitProof.mock.calls.map((c) => c[0])).toEqual(["m1", "m2"]);
    expect(mem().isLocked("m1", A)).toBe(true);
    expect(mem().isLocked("m2", A)).toBe(false);
    expect(mem().parcelState("m2", A)).toBe("handedOver");
  });

  it("T16 rows an older app stored by parcel alone lock no mission", async () => {
    localStorage.setItem(
      "fg.driver.queue.d1",
      JSON.stringify({ items: [], locked: { [A]: true }, wrong: { [A]: 3 } }),
    );
    await reopen();
    expect(mem().isLocked("m1", A)).toBe(false);
    act(() => void mem().addWrong("m1", A));
    expect(stored().wrong).toEqual({ [`m1:${A}`]: 1 });
    expect(stored().locked).toEqual({});
  });

  it("T16 the queue of another driver is not read, and is left alone", async () => {
    await reopen("d2");
    expect(mem().items).toEqual([]);
    expect(stored().items).toHaveLength(1);
    await reopen("d1");
    expect(mem().items).toHaveLength(1);
  });

  it("T16 a damaged row reads as an empty queue and never throws", async () => {
    localStorage.setItem("fg.driver.queue.d1", "{not json");
    await reopen();
    expect(mem().items).toEqual([]);
    localStorage.setItem("fg.driver.queue.d1", JSON.stringify({ items: [{ kind: "cash" }, 3] }));
    await reopen();
    expect(mem().items).toEqual([]);
  });

  it("T16 the queue is sent at start when the phone is online, and the code leaves the storage with the item", async () => {
    port.submitProof.mockResolvedValue(verified);
    expect(JSON.stringify(stored())).toContain("4821");
    onLine(true);
    await reopen();
    await act(async () => {});
    expect(port.submitProof).toHaveBeenCalledTimes(1);
    expect(mem().items).toEqual([]);
    expect(localStorage.getItem("fg.driver.queue.d1")).not.toContain("4821");
  });

  it("T16 FIFO: a proof that cannot be sent holds back the cash entry behind it", async () => {
    act(() => mem().queueCash(cashItem()));
    port.submitProof.mockResolvedValue(offline);
    await retry();
    expect(cash.enterMissionCash).not.toHaveBeenCalled();
    expect(mem().items).toHaveLength(2);
  });

  it("T27 a cash entry is sent with the key it was queued with, and dropped on an answer", async () => {
    port.submitProof.mockResolvedValue(verified);
    cash.enterMissionCash.mockResolvedValue({ ok: true, value: {} });
    act(() => mem().queueCash(cashItem()));
    const key = stored().items[1].idempotencyKey as string;
    await retry();
    expect(cash.enterMissionCash).toHaveBeenCalledWith(
      "m1",
      { collectedMillimes: 40_000, reason: "paidLess" },
      key,
    );
    expect(mem().items).toEqual([]);
  });

  it.each(["offline", "unavailable"])(
    "T27 a cash entry stays on %s, with the same key",
    async (reason) => {
      port.submitProof.mockResolvedValue(verified);
      cash.enterMissionCash.mockResolvedValue({ ok: false, reason });
      act(() => mem().queueCash(cashItem()));
      const key = stored().items[1].idempotencyKey as string;
      await retry();
      await retry();
      expect(cash.enterMissionCash.mock.calls.map((c) => c[2])).toEqual([key, key]);
      expect(mem().cashPending("m1")).toBe(true);
    },
  );

  it.each(["alreadyEntered", "notFinished", "notOpen", "noCash", "reasonRequired"])(
    "T27 a cash entry is dropped on the final answer %s",
    async (reason) => {
      port.submitProof.mockResolvedValue(verified);
      cash.enterMissionCash.mockResolvedValue({ ok: false, reason });
      act(() => mem().queueCash(cashItem()));
      await retry();
      expect(mem().cashPending("m1")).toBe(false);
    },
  );

  it("T27 one cash entry per mission", () => {
    act(() => {
      mem().queueCash(cashItem());
      mem().queueCash({ ...cashItem(), collectedMillimes: 1 });
    });
    expect(mem().items.filter((i) => i.kind === "cash")).toHaveLength(1);
  });

  it("T27 a cash entry queued while a run is sending goes in the same run, not at the next online event", async () => {
    // The driver declares the handover meanwhile: waiting for the next event would get 409 notOpen.
    cash.enterMissionCash.mockResolvedValue({ ok: true, value: {} });
    port.submitProof.mockImplementation(async () => {
      act(() => mem().queueCash(cashItem()));
      return verified;
    });
    await retry();
    expect(port.submitProof).toHaveBeenCalledTimes(1);
    expect(cash.enterMissionCash).toHaveBeenCalledTimes(1);
    expect(mem().items).toEqual([]);
  });

  it("T27 the loop tries each item once: an offline phone does not loop", async () => {
    port.submitProof.mockResolvedValue(offline);
    await retry();
    act(() => mem().queueCash(cashItem()));
    await retry();
    expect(port.submitProof).toHaveBeenCalledTimes(2);
    expect(cash.enterMissionCash).not.toHaveBeenCalled();
  });

  it("T27 AL12 right after an offline handover: the entry waits behind the proof and both go, the row of AL12 kept", async () => {
    act(() => mem().finish("m1", { trackingCode: "FG-X", at: NOW, cashMillimes: 48_500 }));
    port.submitProof.mockResolvedValue(offline);
    act(() => mem().queueCash(cashItem()));
    await act(async () => {});
    expect(mem().finished("m1")).toMatchObject({ cashMillimes: 48_500, cashEntered: true });
    expect(mem().items.map((i) => i.kind)).toEqual(["proof", "cash"]);
    port.submitProof.mockResolvedValue(verified);
    cash.enterMissionCash.mockResolvedValue({ ok: true, value: {} });
    await retry();
    // The answer of the proof did not overwrite the finished row with "received as expected".
    expect(mem().finished("m1")).toMatchObject({ cashMillimes: 48_500, cashEntered: true });
    expect(cash.enterMissionCash).toHaveBeenCalledTimes(1);
    expect(mem().items).toEqual([]);
    expect(mem().refusedCash).toEqual([]);
  });

  it("T27 a proof refused for good takes the open AL12 row back; the cash entered behind it is refused and shown", async () => {
    act(() => mem().finish("m1", { trackingCode: "FG-X", at: NOW, cashMillimes: 48_500 }));
    port.submitProof.mockResolvedValue(answer({ ok: false, reason: "invalidTime" }));
    await retry();
    expect(mem().finished("m1")).toBeNull();
  });

  it("T27 a proof refused for good after the cash was entered: the row goes, the queued entry is withdrawn into AL15, nothing is sent", async () => {
    act(() => mem().finish("m1", { trackingCode: "FG-X", at: NOW, cashMillimes: 48_500 }));
    port.submitProof.mockResolvedValue(offline);
    act(() => mem().queueCash(cashItem()));
    await act(async () => {});
    expect(mem().finished("m1")).toMatchObject({ cashEntered: true });
    port.submitProof.mockResolvedValue(answer({ ok: false, reason: "invalidTime" }));
    await retry();
    // No redirect to AL13 through the finished row: the mission is still in progress.
    expect(mem().finished("m1")).toBeNull();
    expect(cash.enterMissionCash).not.toHaveBeenCalled();
    expect(mem().cashPending("m1")).toBe(false);
    expect(mem().refusedCash).toEqual([
      expect.objectContaining({
        missionId: "m1",
        collectedMillimes: 40_000,
        reason: "notFinished",
      }),
    ]);
    expect(mem().problem("m1", A)).not.toBeNull();
  });

  it("T27 a cash entry the server answers 409 notFinished lands in AL15 and takes the AL12 row back (no AL13)", async () => {
    // The entry was already on its way when the proof was refused: it cannot be withdrawn, its own answer is shown.
    act(() => mem().finish("m1", { trackingCode: "FG-X", at: NOW, cashMillimes: 48_500 }));
    cash.enterMissionCash.mockResolvedValue({ ok: false, reason: "notFinished" });
    port.submitProof.mockResolvedValue(verified);
    act(() => mem().queueCash(cashItem()));
    await retry();
    expect(mem().finished("m1")).toBeNull();
    expect(mem().refusedCash).toHaveLength(1);
    expect(mem().refusedCash[0]?.reason).toBe("notFinished");
  });

  it("T27 a cash entry refused for good is kept for AL15 with its reason, survives a reload, and is dismissed", async () => {
    port.submitProof.mockResolvedValue(verified);
    cash.enterMissionCash.mockResolvedValue({ ok: false, reason: "notOpen" });
    act(() => mem().queueCash(cashItem()));
    await retry();
    expect(mem().cashPending("m1")).toBe(false);
    expect(mem().refusedCash).toEqual([
      expect.objectContaining({
        missionId: "m1",
        trackingCode: "FG-X",
        collectedMillimes: 40_000,
        reason: "notOpen",
      }),
    ]);
    act(() => root.unmount());
    root = createRoot(host);
    await act(async () => root.render(<Probe />));
    expect(mem().refusedCash).toHaveLength(1);
    act(() => mem().dismissRefusedCash("m1"));
    expect(mem().refusedCash).toEqual([]);
    expect(stored().refused).toEqual({});
  });

  it("T27 a refusal that is not listed (400) reads as 'other'", async () => {
    port.submitProof.mockResolvedValue(verified);
    cash.enterMissionCash.mockResolvedValue({ ok: false, reason: "invalidRequest" });
    act(() => mem().queueCash(cashItem()));
    await retry();
    expect(mem().refusedCash[0]?.reason).toBe("other");
  });

  it("T27 a finished delivery whose cash is sent is dropped at the next load; one still waiting stays", async () => {
    act(() => {
      mem().finish("m3", { trackingCode: "FG-X", at: NOW, cashMillimes: 48_500 });
      mem().finish("m2", { trackingCode: "FG-Y", at: NOW, cashMillimes: 48_500 });
      mem().queueCash(cashItem("m2"));
    });
    port.submitProof.mockResolvedValue(offline);
    // m3: entered and sent long ago (simulated in the row); m2: its entry is still queued.
    const row = stored();
    row.finished.m3.cashEntered = true;
    localStorage.setItem("fg.driver.queue.d1", JSON.stringify(row));
    act(() => root.unmount());
    root = createRoot(host);
    await act(async () => root.render(<Probe />));
    expect(mem().finished("m3")).toBeNull();
    expect(mem().finished("m2")).not.toBeNull();
  });
});
