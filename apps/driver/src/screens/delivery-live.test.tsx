import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messages } from "@fastgo/i18n";
import type * as PhotoStoreModule from "@/lib/photo-store";
import { useDeliveryMemory, type DeliveryMemory } from "@/components/delivery-memory";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The photo and code screens on the real delivery memory: what the mocks of the screen tests cannot show. */
const NOW = "2026-12-09T10:00:00.000Z";
const A = "5d3a8c10-6b2e-4f41-9a77-1c0e2b8d4a01";
const B = "5d3a8c10-6b2e-4f41-9a77-1c0e2b8d4a02";
const port = { submitProof: vi.fn(), uploadPhoto: vi.fn(), deliveryFailed: vi.fn() };
vi.mock("@/lib/data", () => ({ missionPort: () => port, cashPort: () => ({}) }));
vi.mock("@/lib/position", () => ({
  currentPosition: () => Promise.resolve({ lat: 36.8, lng: 10.18, accuracyM: 12 }),
}));
vi.mock("@/lib/photo", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  preparePhoto: () => Promise.resolve(new Blob(["x"])),
}));
vi.mock("@/lib/photo-store", async (original) => {
  const real = await original<typeof PhotoStoreModule>();
  const { memoryPhotoBackend } = await import("@/lib/photo-store.fake");
  return { ...real, photoStore: real.createPhotoStore(memoryPhotoBackend().backend) };
});
const provider: { delivery: DeliveryMemory | null } = { delivery: null };
const noteServerTime = () => {};
const refresh = () => Promise.resolve();
vi.mock("@/components/missions-provider", () => ({
  useMissions: () => ({
    refresh,
    noteServerTime,
    serverNowMs: () => Date.parse(NOW),
    delivery: provider.delivery,
  }),
}));
vi.mock("@/components/signature-pad", () => ({ SignaturePad: () => null }));

const { PhotoStep } = await import("./delivery-photo");

let root: Root;
let host: HTMLElement;
let path = "";
function Path() {
  const { pathname } = useLocation();
  useEffect(() => {
    path = pathname;
  });
  return null;
}
const mission = {
  id: "m1",
  kind: "delivery",
  status: "arrived",
  trackingCode: "FG-X",
  proofLevel: "codeOrPhotoWithPosition",
  cashMillimes: 48_500,
  delivery: { name: null },
  items: [A, B].map((parcelId, i) => ({
    parcelId,
    barcode: `FG-X-${i}`,
    offlineCheck: null,
    agentValidation: null,
  })),
} as never;

function App() {
  const memory = useDeliveryMemory({ driverId: "d1", noteServerTime, refresh });
  Object.assign(provider, { delivery: memory });
  return (
    <IntlProvider locale="fr" messages={messages.fr}>
      <MemoryRouter>
        <Path />
        <PhotoStep mission={mission} parcelId={B} />
      </MemoryRouter>
    </IntlProvider>
  );
}

async function settle() {
  for (let i = 0; i < 30; i += 1) await act(async () => void (await Promise.resolve()));
}
async function photoAndSend() {
  const file = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  await act(async () => {
    Object.defineProperty(file, "files", {
      value: [new File(["x"], "p.jpg", { type: "image/jpeg" })],
      configurable: true,
    });
    file.dispatchEvent(new Event("change", { bubbles: true }));
  });
  // With the position the level allows the photo alone: no signature.
  await act(async () => host.querySelector("form")!.requestSubmit());
  await settle();
}

const offline = { ok: false, reason: "offline", serverNow: NOW };

beforeEach(async () => {
  vi.clearAllMocks();
  localStorage.clear();
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  URL.createObjectURL = () => "blob:x";
  URL.revokeObjectURL = () => {};
  port.uploadPhoto.mockResolvedValue({ ok: true, photoId: "ph" });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

describe("LIV-10 the photo screen on the real memory", () => {
  it("LIV-10 LIV-08 a parcel refused by the run before this one is queued is still to hand over: no AL12", async () => {
    await act(async () => root.render(<App />));
    await act(async () => {
      provider.delivery!.queue({
        missionId: "m1",
        parcelId: A,
        trackingCode: "FG-X",
        request: {
          eventId: "ea",
          occurredAt: NOW,
          clientSentAt: NOW,
          proof: { kind: "code", code: "1111", checkedOffline: true, offlineFailedAttempts: 0 },
        },
      });
    });
    port.submitProof
      .mockResolvedValueOnce({ ok: false, reason: "parcelState", serverNow: NOW })
      .mockResolvedValue(offline);
    await photoAndSend();
    expect(provider.delivery!.problem("m1", A)).not.toBeNull();
    expect(provider.delivery!.parcelState("m1", B)).toBe("pendingCheck");
    expect(provider.delivery!.finished("m1")).toBeNull();
    expect(path).not.toContain("especes");
  });

  it("LIV-10 a proof being sent live holds an accept until it is answered", async () => {
    await act(async () => root.render(<App />));
    let answer: (v: unknown) => void = () => {};
    port.submitProof.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    await photoAndSend();
    expect(port.submitProof).toHaveBeenCalledTimes(1);
    const other: { value: boolean | null } = { value: null };
    act(() => void provider.delivery!.drain().then((v) => (other.value = v)));
    await settle();
    expect(other.value).toBeNull();
    await act(async () =>
      answer({
        ok: true,
        status: "verified",
        reason: null,
        missionStatus: "arrived",
        serverNow: NOW,
      }),
    );
    await settle();
    expect(other.value).toBe(true);
  });

  it("LIV-10 signed out while the photo is uploading: no proof under the next session, the action joins this driver's row as it is now", async () => {
    await act(async () => root.render(<App />));
    let answer: (v: unknown) => void = () => {};
    port.uploadPhoto.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    await photoAndSend();
    act(() => root.unmount());
    // The driver came back meanwhile and queued something else: that must stay.
    const { EMPTY_STORED, loadQueue, saveQueue } = await import("@/lib/offline-queue");
    const other = {
      kind: "proof" as const,
      missionId: "m9",
      parcelId: A,
      trackingCode: "FG-Y",
      queuedAt: NOW,
      request: {
        eventId: "e9",
        occurredAt: NOW,
        clientSentAt: NOW,
        proof: { kind: "code" as const, code: "1", checkedOffline: true, offlineFailedAttempts: 0 },
      },
    };
    saveQueue("d1", { ...EMPTY_STORED, items: [other] });
    answer({ ok: false, reason: "notFound" });
    await settle();
    expect(port.submitProof).not.toHaveBeenCalled();
    const items = loadQueue("d1").items;
    expect(items.map((x) => x.missionId)).toEqual(["m9", "m1"]);
    expect(items[1]).toMatchObject({ photos: [{ photoId: null }] });
    root = createRoot(host);
  });
});
