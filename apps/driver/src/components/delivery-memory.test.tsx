import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { proofProcessed, useDeliveryMemory, type DeliveryMemory } from "./delivery-memory";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = "2026-12-09T10:00:00.000Z";
const A = "5d3a8c10-6b2e-4f41-9a77-1c0e2b8d4a01";
const port = { submitProof: vi.fn() };
vi.mock("@/lib/data", () => ({ missionPort: () => port }));

const refresh = vi.fn(() => Promise.resolve());
const seen: { memory: DeliveryMemory | null } = { memory: null };
const mem = (): DeliveryMemory => seen.memory as DeliveryMemory;
let root: Root;
let host: HTMLElement;

function Probe() {
  const memory = useDeliveryMemory({ noteServerTime: () => {}, refresh });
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

beforeEach(async () => {
  vi.clearAllMocks();
  host = document.createElement("div");
  root = createRoot(host);
  await act(async () => root.render(<Probe />));
  act(() => {
    mem().addWrong(A);
    mem().addWrong(A);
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
      expect(mem().parcelState(A)).toBe("pendingCheck");
      expect(mem().wrongCount(A)).toBe(2);
    },
  );

  it("T16 retry settles the parcel when the final check verifies, and takes the counted wrongs off", async () => {
    act(() => void mem().addWrong(A));
    port.submitProof.mockResolvedValue(verified);
    await retry();
    expect(mem().parcelState(A)).toBe("handedOver");
    expect(mem().pendingFor("m1")).toHaveLength(0);
    expect(mem().finished("m1")).not.toBeNull();
    // 3 unreported, the event carried 2: the one added since stays.
    expect(mem().wrongCount(A)).toBe(1);
  });

  it("T16 retry drops the proof with a reason on a 200 rejected, locks on codeInvalid, takes the wrongs off", async () => {
    port.submitProof.mockResolvedValue(
      answer({ ok: true, status: "rejected", reason: "codeInvalid", missionStatus: "arrived" }),
    );
    await retry();
    expect(mem().parcelState(A)).toBe("inTransit");
    expect(mem().problem(A)).toEqual({ kind: "rejected", reason: "codeInvalid" });
    expect(mem().isLocked(A)).toBe(true);
    expect(mem().wrongCount(A)).toBe(0);
  });

  it("T15 retry drops the proof on agentRequired, locks the parcel and takes the wrongs off", async () => {
    port.submitProof.mockResolvedValue(answer({ ok: false, reason: "agentRequired" }));
    await retry();
    expect(mem().problem(A)).toEqual({ kind: "refusal", reason: "agentRequired" });
    expect(mem().isLocked(A)).toBe(true);
    expect(mem().wrongCount(A)).toBe(0);
  });

  it("T16 retry drops the proof on a refusal that is not a count (400) and keeps the wrongs", async () => {
    port.submitProof.mockResolvedValue(answer({ ok: false, reason: "invalidTime" }));
    await retry();
    expect(mem().problem(A)).toEqual({ kind: "refusal", reason: "invalidTime" });
    expect(mem().pendingFor("m1")).toHaveLength(0);
    expect(mem().wrongCount(A)).toBe(2);
    expect(mem().isLocked(A)).toBe(false);
  });

  it("T16 proofProcessed: 200, codeInvalid and agentRequired are processed, the rest is not", () => {
    expect(proofProcessed(verified as never)).toBe(true);
    expect(proofProcessed(answer({ ok: false, reason: "codeInvalid" }) as never)).toBe(true);
    for (const reason of ["offline", "unavailable", "invalidRequest", "illegalMove"])
      expect(proofProcessed(answer({ ok: false, reason }) as never)).toBe(false);
  });
});
