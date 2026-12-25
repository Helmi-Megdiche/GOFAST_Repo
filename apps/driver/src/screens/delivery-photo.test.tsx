import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messages } from "@fastgo/i18n";
import type * as PhotoStoreModule from "@/lib/photo-store";
import { resetSenders, senderFor } from "@/lib/delivery-sender";
import { loadQueue, queueKey } from "@/lib/offline-queue";
import { RealDelivery, seen } from "./real-delivery.test-utils";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = messages.fr.driverApp;
const NOW = "2026-12-09T10:00:00.000Z";
const PARCEL = "5d3a8c10-6b2e-4f41-9a77-1c0e2b8d4a01";
const POSITION = { lat: 36.8, lng: 10.18, accuracyM: 12 };
const port = {
  submitProof: vi.fn(),
  uploadPhoto: vi.fn(),
  deliveryFailed: vi.fn(),
  requestAgentValidation: vi.fn(),
};
const row = () => loadQueue("d1");
const broken = vi.hoisted(() => ({ put: false }));
const files = vi.hoisted(() => new Map<string, unknown>());
const position = vi.fn();

vi.mock("@/lib/data", () => ({ missionPort: () => port, cashPort: () => ({}) }));
vi.mock("@/lib/photo-store", async (original) => {
  const real = await original<typeof PhotoStoreModule>();
  const { memoryPhotoBackend } = await import("@/lib/photo-store.fake");
  const { backend } = memoryPhotoBackend(files as never);
  const put = backend.put;
  backend.put = async (id, photo) => {
    if (broken.put) throw new Error("full");
    await put(id, photo);
  };
  return { ...real, photoStore: real.createPhotoStore(backend) };
});
vi.mock("@/lib/position", () => ({ currentPosition: (ms: number) => position(ms) }));
const preparePhoto = vi.hoisted(() => vi.fn());
vi.mock("@/lib/photo", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  preparePhoto,
}));
vi.mock(
  "@/components/missions-provider",
  async () => (await import("./real-delivery.test-utils")).providerMock,
);

vi.mock("@/components/signature-pad", () => ({
  SignaturePad: ({
    canvasRef,
    onSignedChange,
  }: {
    canvasRef: { current: unknown };
    onSignedChange: (v: boolean) => void;
  }) => (
    <button
      type="button"
      data-sign
      onClick={() => {
        canvasRef.current = { toBlob: (cb: (b: Blob) => void) => cb(new Blob(["s"])) };
        onSignedChange(true);
      }}
    >
      sign
    </button>
  ),
}));

const { PhotoStep } = await import("./delivery-photo");
const { CodeStep } = await import("./delivery-code");
const { FailStep } = await import("./delivery-failed");

let root: Root;
let host: HTMLElement;
const mission = (
  proofLevel = "codeOrPhotoWithPosition",
  agentValidation: { requestedAt: string; validatedAt: string | null } | null = null,
) =>
  ({
    id: "m1",
    kind: "delivery",
    status: "arrived",
    trackingCode: "FG-X",
    proofLevel,
    cashMillimes: null,
    delivery: { name: null },
    items: [{ parcelId: PARCEL, barcode: "FG-X-1", offlineCheck: null, agentValidation }],
  }) as never;

async function render(node: React.ReactNode) {
  await act(async () => {
    root.render(
      <IntlProvider locale="fr" messages={messages.fr}>
        <MemoryRouter>
          <RealDelivery>{node}</RealDelivery>
        </MemoryRouter>
      </IntlProvider>,
    );
  });
}

async function takePhotoAndSend() {
  const file = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  await act(async () => {
    Object.defineProperty(file, "files", {
      value: [new File(["x"], "p.jpg", { type: "image/jpeg" })],
      configurable: true,
    });
    file.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => {
    host.querySelector("form")!.requestSubmit();
  });
  await settle();
}
async function settle() {
  for (let i = 0; i < 20; i += 1) await act(async () => void (await Promise.resolve()));
}
/** Stores a row before the app starts. */
const seed = (stored: object) => localStorage.setItem(queueKey("d1"), JSON.stringify(stored));
/** A failed delivery of another parcel of the mission that gets no answer: what waits ahead. */
const ahead = {
  items: [
    {
      kind: "failure",
      missionId: "m1",
      trackingCode: "FG-X",
      queuedAt: NOW,
      failure: {
        eventId: "f1",
        occurredAt: NOW,
        parcels: [
          {
            parcelId: "other",
            reasonCode: "recipientAbsent",
            photoId: "k",
            offlineFailedAttempts: 0,
          },
        ],
      },
      photos: [{ key: "k", file: "f", bytes: 1, photoId: "ph" }],
    },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  preparePhoto.mockImplementation(() => Promise.resolve(new Blob(["x"])));
  localStorage.clear();
  resetSenders();
  files.clear();
  broken.put = false;
  URL.createObjectURL = () => "blob:x";
  URL.revokeObjectURL = () => {};
  position.mockResolvedValue(POSITION);
  port.uploadPhoto.mockResolvedValue({ ok: true, photoId: "ph-1" });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

/** Two change events handled by the same render, as when both arrive before the screen draws again. */
async function chooseTwiceInOneRender(file: HTMLInputElement) {
  const key = Object.keys(file).find((k) => k.startsWith("__reactProps$"))!;
  const { onChange } = (file as unknown as Record<string, { onChange(e: unknown): void }>)[key]!;
  const event = { target: { files: [new File(["x"], "p.jpg")], value: "" } };
  await act(async () => {
    onChange(event);
    onChange(event);
  });
}

const refused = (reason: string) => ({ ok: false, reason, serverNow: NOW });

describe("delivery photo screen (R401, R403, T15)", () => {
  it("R502 #322 while the photo is prepared the screen says so and send waits", async () => {
    let ready: (v: Blob) => void = () => {};
    preparePhoto.mockReturnValue(new Promise<Blob>((resolve) => (ready = resolve)));
    await render(<PhotoStep mission={mission()} parcelId={PARCEL} />);
    const file = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    await act(async () => {
      Object.defineProperty(file, "files", {
        value: [new File(["x"], "p.jpg", { type: "image/jpeg" })],
        configurable: true,
      });
      file.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const status = () =>
      [...host.querySelectorAll('[role="status"]')].find(
        (e) => e.textContent === t.pickup.photoPreparing,
      ) ?? null;
    const send = () => host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(status()).not.toBeNull();
    expect(send().disabled).toBe(true);
    expect(file.disabled).toBe(false);
    await act(async () => {
      host.querySelector("form")!.requestSubmit();
    });
    expect(port.uploadPhoto).not.toHaveBeenCalled();
    expect(port.submitProof).not.toHaveBeenCalled();
    expect(host.textContent).not.toContain(t.deliveryProof.photoMissing);
    await act(async () => ready(new Blob(["x"])));
    expect(status()).toBeNull();
    expect(send().disabled).toBe(false);
  });

  it("R502 #322 a second photo chosen while one is prepared is ignored, on each photo screen", async () => {
    for (const node of [
      <PhotoStep key="p" mission={mission()} parcelId={PARCEL} />,
      <FailStep key="f" mission={mission()} />,
    ]) {
      preparePhoto.mockClear();
      let ready: (v: Blob) => void = () => {};
      preparePhoto.mockReturnValue(new Promise<Blob>((resolve) => (ready = resolve)));
      await render(node);
      const file = host.querySelector<HTMLInputElement>('input[type="file"]')!;
      for (const name of ["a.jpg", "b.jpg"]) {
        await act(async () => {
          Object.defineProperty(file, "files", {
            value: [new File(["x"], name, { type: "image/jpeg" })],
            configurable: true,
          });
          file.dispatchEvent(new Event("change", { bubbles: true }));
        });
      }
      expect(preparePhoto).toHaveBeenCalledTimes(1);
      await act(async () => ready(new Blob(["x"])));
      expect(host.textContent).not.toContain(t.pickup.photoPreparing);
    }
  });

  it("R502 #324 two changes before the screen renders again prepare one photo, on each photo screen", async () => {
    for (const node of [
      <PhotoStep key="p" mission={mission()} parcelId={PARCEL} />,
      <FailStep key="f" mission={mission()} />,
    ]) {
      preparePhoto.mockClear();
      preparePhoto.mockReturnValue(new Promise<Blob>(() => {}));
      await render(node);
      await chooseTwiceInOneRender(host.querySelector<HTMLInputElement>('input[type="file"]')!);
      expect(preparePhoto).toHaveBeenCalledTimes(1);
    }
  });

  const cod = "codeOrAgentPhoneWithSignatureAndPhoto";
  const sendButton = () => host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const button = (name: string) =>
    [...host.querySelectorAll("button")].find((b) => b.textContent === name);
  const sign = () =>
    act(async () => {
      host.querySelector<HTMLButtonElement>("[data-sign]")!.click();
    });
  const asked = { requestedAt: NOW, validatedAt: null };
  const granted = { requestedAt: NOW, validatedAt: NOW };

  it("T15 agentRequired on a photo proof asks for an agent and keeps the photo, no send until validated", async () => {
    await render(<PhotoStep mission={mission()} parcelId={PARCEL} />);
    port.submitProof.mockResolvedValue(refused("agentRequired"));
    await takePhotoAndSend();
    expect(host.textContent).toContain(t.deliveryProof.agent.locked);
    expect(host.textContent).not.toContain("Le serveur a refusé ces données");
    expect(row().locked).toEqual({ [`m1:${PARCEL}`]: true });
    expect(button(t.deliveryProof.agent.ask)).toBeDefined();
    expect(sendButton().disabled).toBe(true);
    expect(sendButton().textContent).toBe(t.deliveryProof.agent.waiting);
    expect(host.querySelector("img")).not.toBeNull();
    expect(host.querySelector("[data-sign]")).not.toBeNull();
    expect(port.submitProof).toHaveBeenCalledTimes(1);
  });

  it("T15 a parcel locked on the code screen: the code screen says so and 'Pas de code' opens the agent path", async () => {
    seed({ items: [], locked: { [`m1:${PARCEL}`]: true } });
    await render(<PhotoStep mission={mission()} parcelId={PARCEL} />);
    expect(host.textContent).toContain(t.deliveryProof.agent.locked);
    expect(button(t.deliveryProof.agent.ask)).toBeDefined();
    expect(host.textContent).not.toContain(t.deliveryProof.positionOk);
    await act(async () => root.unmount());
    root = createRoot(host);
    await render(<CodeStep mission={mission()} parcelId={PARCEL} />);
    expect(host.textContent).toContain(t.code.locked);
    expect(host.querySelector<HTMLInputElement>("input")!.disabled).toBe(true);
    expect(host.querySelector('a[href$="/photo"]')).not.toBeNull();
  });

  it("T15 COD: ask, wait, validated: the send is impossible before and sends signature and photo after", async () => {
    let answer: (v: unknown) => void = () => {};
    port.requestAgentValidation.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await render(<PhotoStep mission={mission(cod)} parcelId={PARCEL} />);
    expect(host.textContent).toContain(t.code.agentOnly);
    expect(sendButton().disabled).toBe(true);
    expect(sendButton().textContent).toBe(t.deliveryProof.agent.waiting);
    // A double tap asks once.
    await act(async () => {
      button(t.deliveryProof.agent.ask)!.click();
      button(t.deliveryProof.agent.ask)?.click();
    });
    expect(port.requestAgentValidation).toHaveBeenCalledTimes(1);
    expect(port.requestAgentValidation).toHaveBeenCalledWith("m1", PARCEL);
    await act(async () => answer({ ok: true, validation: asked, serverNow: NOW }));
    expect(host.querySelector('[role="status"]')!.textContent).toContain(
      t.deliveryProof.agent.waiting,
    );
    expect(button(t.deliveryProof.agent.ask)).toBeUndefined();
    await sign();
    await takePhotoAndSend();
    expect(port.uploadPhoto).not.toHaveBeenCalled();
    expect(port.submitProof).not.toHaveBeenCalled();
    // The next read says validated: the photo and the signature are still there.
    await render(<PhotoStep mission={mission(cod, granted)} parcelId={PARCEL} />);
    expect(host.textContent).toContain(t.deliveryProof.agent.validated);
    expect(host.querySelector("img")).not.toBeNull();
    expect(sendButton().disabled).toBe(false);
    expect(sendButton().textContent).toBe(t.deliveryProof.send);
    port.submitProof.mockResolvedValue({
      ok: true,
      status: "verified",
      reason: null,
      missionStatus: "arrived",
      serverNow: NOW,
    });
    await act(async () => {
      host.querySelector("form")!.requestSubmit();
    });
    expect(port.submitProof.mock.calls[0]![2]).toMatchObject({
      proof: { kind: "signatureAndPhoto" },
    });
    expect(seen.delivery!.parcelState("m1", PARCEL)).toBe("handedOver");
  });

  it("T15 the waiting state comes from the mission item (leaving and coming back shows it again)", async () => {
    await render(<PhotoStep mission={mission(cod, asked)} parcelId={PARCEL} />);
    expect(host.textContent).toContain(t.deliveryProof.agent.waiting);
    expect(button(t.deliveryProof.agent.ask)).toBeUndefined();
    expect(sendButton().disabled).toBe(true);
  });

  it.each(["offline", "illegalMove", "sessionEnded", "unavailable"] as const)(
    "T15 the ask answered %s: a clear message and a retry",
    async (reason) => {
      port.requestAgentValidation.mockResolvedValue(refused(reason));
      await render(<PhotoStep mission={mission(cod)} parcelId={PARCEL} />);
      await act(async () => button(t.deliveryProof.agent.ask)!.click());
      const key = reason === "illegalMove" ? "notArrived" : reason;
      expect(host.querySelector('[role="alert"] p')!.textContent).toBe(t.deliveryProof.agent[key]);
      expect(sendButton().disabled).toBe(true);
      await act(async () => button(t.deliveryProof.agent.retry)!.click());
      expect(port.requestAgentValidation).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["agentRequired", "proofKindNotAllowed"])(
    "T15 %s after a validated send shows the ask again, keeps signature and photo and uploads nothing twice",
    async (reason) => {
      await render(<PhotoStep mission={mission(cod, granted)} parcelId={PARCEL} />);
      port.submitProof.mockResolvedValue(refused(reason));
      await sign();
      await takePhotoAndSend();
      expect(host.textContent).toContain(t.deliveryProof.agent.refused);
      expect(sendButton().disabled).toBe(true);
      expect(host.querySelector("img")).not.toBeNull();
      port.requestAgentValidation.mockResolvedValue({
        ok: true,
        validation: granted,
        serverNow: NOW,
      });
      await act(async () => button(t.deliveryProof.agent.ask)!.click());
      expect(sendButton().disabled).toBe(false);
      await act(async () => {
        host.querySelector("form")!.requestSubmit();
      });
      expect(port.submitProof).toHaveBeenCalledTimes(2);
      expect(port.uploadPhoto).toHaveBeenCalledTimes(2);
    },
  );

  it("T15 R402 on the agent path occurredAt is the time of the send, after the validation, and a retry keeps it with the event id", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime("2026-12-09T10:00:00.000Z");
      await render(<PhotoStep mission={mission(cod, asked)} parcelId={PARCEL} />);
      await sign();
      // the photo is taken while the agent has not validated yet
      await takePhotoAndSend();
      expect(port.submitProof).not.toHaveBeenCalled();
      vi.setSystemTime("2026-12-09T10:03:00.000Z");
      const validatedAt = "2026-12-09T10:03:00.000Z";
      await render(
        <PhotoStep
          mission={mission(cod, { requestedAt: asked.requestedAt, validatedAt })}
          parcelId={PARCEL}
        />,
      );
      // The phone cannot keep the photos and nothing gets through, so the driver stays on the screen and sends again.
      broken.put = true;
      port.uploadPhoto.mockResolvedValue({ ok: false, reason: "unavailable" });
      vi.setSystemTime("2026-12-09T10:04:00.000Z");
      await act(async () => host.querySelector("form")!.requestSubmit());
      await settle();
      const first = row().items[0] as never as { request: { eventId: string; occurredAt: string } };
      vi.setSystemTime("2026-12-09T10:05:00.000Z");
      port.uploadPhoto.mockResolvedValue({ ok: true, photoId: "ph-1" });
      port.submitProof.mockResolvedValue(refused("unavailable"));
      await act(async () => host.querySelector("form")!.requestSubmit());
      await settle();
      const sent = port.submitProof.mock.calls[0]![2];
      expect(sent.occurredAt).toBe("2026-12-09T10:04:00.000Z");
      expect([sent.eventId, sent.occurredAt]).toEqual([
        first.request.eventId,
        first.request.occurredAt,
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("T15 R402 off the agent path occurredAt is the time of the press too, not of the photo", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime("2026-12-09T10:00:00.000Z");
      await render(<PhotoStep mission={mission()} parcelId={PARCEL} />);
      port.submitProof.mockResolvedValue(refused("unavailable"));
      const file = host.querySelector<HTMLInputElement>('input[type="file"]')!;
      await act(async () => {
        Object.defineProperty(file, "files", {
          value: [new File(["x"], "p.jpg", { type: "image/jpeg" })],
          configurable: true,
        });
        file.dispatchEvent(new Event("change", { bubbles: true }));
      });
      vi.setSystemTime("2026-12-09T10:04:00.000Z");
      await act(async () => host.querySelector("form")!.requestSubmit());
      expect(port.submitProof.mock.calls[0]![2].occurredAt).toBe("2026-12-09T10:04:00.000Z");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["timeOutOfWindow", "clockUntrusted"] as const)(
    "T15 R402 a validated send answered rejected %s says to sign and take the photo again, and sends again without a new ask",
    async (reason) => {
      await render(<PhotoStep mission={mission(cod, granted)} parcelId={PARCEL} />);
      port.submitProof.mockResolvedValueOnce({
        ok: true,
        status: "rejected",
        reason,
        missionStatus: "arrived",
        serverNow: NOW,
      });
      await sign();
      await takePhotoAndSend();
      expect(host.querySelector('[role="alert"]')!.textContent).toBe(t.deliveryProof.agent[reason]);
      expect(button(t.deliveryProof.agent.ask)).toBeUndefined();
      expect(sendButton().disabled).toBe(false);
      port.submitProof.mockResolvedValue(refused("unavailable"));
      // Past the first send, so that a reused time would show.
      await new Promise((done) => setTimeout(done, 5));
      await sign();
      await takePhotoAndSend();
      expect(port.submitProof).toHaveBeenCalledTimes(2);
      expect(port.requestAgentValidation).not.toHaveBeenCalled();
      // A final refusal ends that event: the next send is a new one, at the time of its own press.
      const [first, second] = port.submitProof.mock.calls.map(
        (c) => c[2] as { eventId: string; occurredAt: string },
      );
      expect(second!.eventId).not.toBe(first!.eventId);
      expect(Date.parse(second!.occurredAt)).toBeGreaterThan(Date.parse(first!.occurredAt));
    },
  );

  it("T15 a rejected photo proof shows its reason and uploads fresh photos on the next send", async () => {
    await render(<PhotoStep mission={mission()} parcelId={PARCEL} />);
    port.submitProof.mockResolvedValue({
      ok: true,
      status: "rejected",
      reason: "clockUntrusted",
      missionStatus: "arrived",
      serverNow: NOW,
    });
    await takePhotoAndSend();
    expect(host.textContent).toContain(t.delivery.problem.clockUntrustedPhoto);
    port.uploadPhoto.mockResolvedValue({ ok: true, photoId: "ph-2" });
    port.submitProof.mockResolvedValue(refused("unavailable"));
    await act(async () => {
      host.querySelector("form")!.requestSubmit();
    });
    expect(port.uploadPhoto).toHaveBeenCalledTimes(2);
  });

  it.each(["missionEnded", "stateChanged"] as const)(
    "T15 a validated send answered rejected %s is final: the reason, no ask, no other send, back to the mission",
    async (reason) => {
      await render(<PhotoStep mission={mission(cod, granted)} parcelId={PARCEL} />);
      port.submitProof.mockResolvedValue({
        ok: true,
        status: "rejected",
        reason,
        missionStatus: "arrived",
        serverNow: NOW,
      });
      await sign();
      await takePhotoAndSend();
      expect(host.querySelector('[role="alert"]')!.textContent).toBe(t.delivery.problem[reason]);
      expect(button(t.deliveryProof.agent.ask)).toBeUndefined();
      expect(host.textContent).not.toContain(t.deliveryProof.agent.validated);
      expect(sendButton()).toBeNull();
      expect(host.querySelector<HTMLInputElement>('input[type="file"]')!.disabled).toBe(true);
      expect(host.querySelector('a[href$="/missions/m1"]')).not.toBeNull();
      expect(host.querySelector('a[href*="/remise/"]')).toBeNull();
      await act(async () => {
        host.querySelector("form")!.requestSubmit();
      });
      expect(port.submitProof).toHaveBeenCalledTimes(1);
    },
  );

  it("T15 the position is sent with a signature proof when the phone gives one, one short try (R403)", async () => {
    await render(<PhotoStep mission={mission("codeOrSignatureAndPhoto")} parcelId={PARCEL} />);
    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-sign]")!.click();
    });
    port.submitProof.mockResolvedValue(refused("unavailable"));
    await takePhotoAndSend();
    expect(position).toHaveBeenCalledTimes(1);
    expect(position.mock.calls[0]![0]).toBeLessThanOrEqual(5000);
    expect(port.submitProof.mock.calls[0]![2]).toMatchObject({
      position: POSITION,
      proof: { kind: "signatureAndPhoto" },
    });
  });

  it("T15 no position never blocks a signature proof", async () => {
    position.mockResolvedValue(null);
    await render(<PhotoStep mission={mission("codeOrSignatureAndPhoto")} parcelId={PARCEL} />);
    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-sign]")!.click();
    });
    port.submitProof.mockResolvedValue(refused("unavailable"));
    await takePhotoAndSend();
    expect(port.submitProof).toHaveBeenCalledTimes(1);
    expect(port.submitProof.mock.calls[0]![2].position).toBeUndefined();
  });
});

describe("failed delivery screen (R502, T18)", () => {
  it("R502 #322 while the photo is prepared the screen says so and send waits", async () => {
    let ready: (v: Blob) => void = () => {};
    preparePhoto.mockReturnValue(new Promise<Blob>((resolve) => (ready = resolve)));
    await render(<FailStep mission={mission()} />);
    await act(async () => {
      host.querySelector<HTMLInputElement>('input[type="radio"]')!.click();
    });
    const file = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    await act(async () => {
      Object.defineProperty(file, "files", {
        value: [new File(["x"], "p.jpg", { type: "image/jpeg" })],
        configurable: true,
      });
      file.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const status = () =>
      [...host.querySelectorAll('[role="status"]')].find(
        (e) => e.textContent === t.pickup.photoPreparing,
      ) ?? null;
    const send = () => host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(status()).not.toBeNull();
    expect(send().disabled).toBe(true);
    expect(file.disabled).toBe(false);
    await act(async () => {
      host.querySelector("form")!.requestSubmit();
    });
    expect(port.uploadPhoto).not.toHaveBeenCalled();
    expect(port.deliveryFailed).not.toHaveBeenCalled();
    expect(host.textContent).not.toContain(t.deliveryFail.photoMissing);
    await act(async () => ready(new Blob(["x"])));
    expect(status()).toBeNull();
    expect(send().disabled).toBe(false);
  });
});

describe("LIV-10 photos taken without network (T16, T18)", () => {
  let path = "";
  function Where() {
    path = useLocation().pathname;
    return null;
  }
  const cod = "codeOrAgentPhoneWithSignatureAndPhoto";
  const granted = { requestedAt: NOW, validatedAt: NOW };
  /** The queued item, as stored. */
  type Stored = {
    kind: string;
    request: { eventId: string; occurredAt: string; proof: { kind: string } };
    failure: { eventId: string; occurredAt: string; parcels: { photoId: string }[] };
    photos: { key: string; file: string; photoId: string | null }[];
  };
  const queued = () => row().items[0] as never as Stored;
  // No position by default here: the signature comes with the photo.
  beforeEach(() => position.mockResolvedValue(null));
  const show = (node: React.ReactNode) =>
    render(
      <>
        {node}
        <Where />
      </>,
    );
  async function signAndSend() {
    await act(async () => host.querySelector<HTMLButtonElement>("[data-sign]")!.click());
    await takePhotoAndSend();
  }

  it("T16 LIV-10 a lost upload queues the proof with its keys and files, and leaves the screen", async () => {
    port.uploadPhoto.mockResolvedValue({ ok: false, reason: "unavailable" });
    await show(<PhotoStep mission={mission()} parcelId={PARCEL} />);
    await signAndSend();
    expect(port.submitProof).not.toHaveBeenCalled();
    const action = queued();
    expect(action.kind).toBe("proof");
    expect(action.photos).toHaveLength(2);
    const [signature, photo] = action.photos as [Stored["photos"][0], Stored["photos"][0]];
    expect(action.request.proof).toEqual({
      kind: "signatureAndPhoto",
      signaturePhotoId: signature.key,
      photoId: photo.key,
    });
    expect([signature.photoId, photo.photoId]).toEqual([null, null]);
    expect(signature.key).toBe(port.uploadPhoto.mock.calls[0]![2]);
    expect([...files.keys()]).toEqual([signature.file, photo.file]);
    expect(path).toBe("/fr/missions/m1");
  });

  it("T16 LIV-10 a lost event queues with the photo ids obtained, the same event id and occurred_at, and no file", async () => {
    port.submitProof.mockResolvedValue(refused("offline"));
    await show(<PhotoStep mission={mission()} parcelId={PARCEL} />);
    await signAndSend();
    const sent = port.submitProof.mock.calls[0]![2];
    const action = queued();
    expect([action.request.eventId, action.request.occurredAt]).toEqual([
      sent.eventId,
      sent.occurredAt,
    ]);
    expect(action.photos.map((p) => p.photoId)).toEqual(["ph-1", "ph-1"]);
    expect(files.size).toBe(0);
  });

  it("T16 LIV-10 behind a waiting action the proof is queued with no live call", async () => {
    seed(ahead);
    port.deliveryFailed.mockResolvedValue(refused("unavailable"));
    await show(<PhotoStep mission={mission()} parcelId={PARCEL} />);
    await signAndSend();
    expect(port.uploadPhoto).not.toHaveBeenCalled();
    expect(port.submitProof).not.toHaveBeenCalled();
    expect(row().items).toHaveLength(2);
    expect(files.size).toBe(2);
  });

  it("T16 LIV-10 no room: the screen stays with a message, and the retry sends the same event", async () => {
    port.uploadPhoto.mockResolvedValue({ ok: false, reason: "unavailable", offline: true });
    broken.put = true;
    await show(<PhotoStep mission={mission()} parcelId={PARCEL} />);
    await signAndSend();
    expect(host.textContent).toContain(t.offline.noRoom);
    expect(host.querySelector("img")).not.toBeNull();
    expect(path).toBe("/");
    const kept = queued().request;
    port.uploadPhoto.mockResolvedValue({ ok: true, photoId: "ph-1" });
    port.submitProof.mockResolvedValue(refused("offline"));
    await act(async () => host.querySelector("form")!.requestSubmit());
    await settle();
    const sent = port.submitProof.mock.calls[0]![2];
    expect([sent.eventId, sent.occurredAt]).toEqual([kept.eventId, kept.occurredAt]);
    expect(path).toBe("/fr/missions/m1");
  });

  it.each(["verified", "refused"])(
    "T16 LIV-10 no room, then %s without a press: the screen says so itself",
    async (how) => {
      port.uploadPhoto.mockResolvedValue({ ok: false, reason: "unavailable", offline: true });
      broken.put = true;
      const cash = { ...(mission() as object), cashMillimes: 48_500 } as never;
      await show(<PhotoStep mission={cash} parcelId={PARCEL} />);
      await signAndSend();
      expect(host.textContent).toContain(t.offline.noRoom);
      port.uploadPhoto.mockResolvedValue({ ok: true, photoId: "ph-1" });
      port.submitProof.mockResolvedValue(
        how === "verified"
          ? { ok: true, status: "verified", missionStatus: "finished", serverNow: NOW }
          : refused("invalidTime"),
      );
      await act(() => senderFor("d1").retry());
      await settle();
      if (how === "verified") {
        expect(path).toBe("/fr/missions/m1/especes");
        expect(row().finished.m1).toMatchObject({ cashMillimes: 48_500, cashEntered: false });
      } else {
        expect(host.textContent).not.toContain(t.offline.noRoom);
        expect(host.querySelector('[role="alert"]')).not.toBeNull();
        expect(row().problems).toEqual({});
      }
    },
  );

  const withCash = () => ({ ...(mission() as object), cashMillimes: 48_500 }) as never;
  const verified = { ok: true, status: "verified", missionStatus: "finished", serverNow: NOW };

  it("LIV-08 #490 no room, the screen left: the proof goes out later and nothing jumps to AL12", async () => {
    port.uploadPhoto.mockResolvedValue({ ok: false, reason: "unavailable", offline: true });
    broken.put = true;
    await show(<PhotoStep mission={withCash()} parcelId={PARCEL} />);
    await signAndSend();
    await show(null);
    port.uploadPhoto.mockResolvedValue({ ok: true, photoId: "ph-1" });
    port.submitProof.mockResolvedValue(verified);
    await act(() => senderFor("d1").retry());
    await settle();
    expect(path).toBe("/");
    expect(row().finished.m1).toMatchObject({ cashMillimes: 48_500, cashEntered: false });
    expect(seen.delivery!.cashDue).toEqual([{ missionId: "m1", trackingCode: "FG-X" }]);
  });

  it.each([verified, { ok: false, reason: "offline", serverNow: NOW }])(
    "LIV-08 #490 the screen left before the answer (%o): no jump to AL12",
    async (answer) => {
      let reply: () => void = () => {};
      port.submitProof.mockImplementation(
        () => new Promise((resolve) => (reply = () => resolve(answer))),
      );
      await show(<PhotoStep mission={withCash()} parcelId={PARCEL} />);
      await signAndSend();
      await show(null);
      await act(async () => reply());
      await settle();
      expect(path).toBe("/");
      expect(seen.delivery!.cashDue).toHaveLength(1);
    },
  );

  /** Another tab queued a failed delivery of these parcels after this screen was drawn. */
  const elsewhere = (parcelIds: string[]) =>
    seed({
      items: [
        {
          ...ahead.items[0],
          failure: {
            eventId: "f-other",
            occurredAt: NOW,
            parcels: parcelIds.map((parcelId) => ({
              parcelId,
              reasonCode: "recipientAbsent",
              photoId: "k",
              offlineFailedAttempts: 0,
            })),
          },
        },
      ],
    });

  it("LIV-10 #490 a parcel already waiting in another tab: the driver stays, it leaves the choice, the others go on the next send", async () => {
    port.deliveryFailed.mockResolvedValue(refused("offline"));
    await show(<FailStep mission={two()} />);
    elsewhere([PARCEL]);
    await failAndSend();
    expect(path).toBe("/");
    expect(host.querySelector('[role="alert"]')!.textContent).toBe(
      "Un des colis attend déjà son envoi. Vérifiez la liste, puis envoyez de nouveau.",
    );
    const boxes = [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    expect(boxes.map((b) => b.checked)).toEqual([true]);
    expect(host.textContent).not.toContain("FG-X-1");
    await act(async () => host.querySelector("form")!.requestSubmit());
    await settle();
    const mine = row().items.find((i) => i.kind === "failure" && i.failure.eventId !== "f-other");
    expect(mine).toMatchObject({ failure: { parcels: [{ parcelId: "p2" }] } });
    // Nothing left to hand over: back to the list, as for any last declaration that waits.
    expect(path).toBe("/fr/missions");
  });

  it("LIV-10 #490 every parcel already waiting in another tab: back to the mission", async () => {
    await show(<FailStep mission={two()} />);
    elsewhere([PARCEL, "p2"]);
    await failAndSend();
    expect(path).toBe("/fr/missions/m1");
    expect(row().items).toHaveLength(1);
  });

  it("T15 LIV-10 a signature drawn again after a refusal is uploaded again", async () => {
    port.uploadPhoto.mockImplementation(async (_m, _b, key) => ({
      ok: true,
      photoId: `id-${key as string}`,
    }));
    port.submitProof.mockResolvedValue(refused("invalidTime"));
    await show(<PhotoStep mission={mission()} parcelId={PARCEL} />);
    await signAndSend();
    await act(async () => host.querySelector<HTMLButtonElement>("[data-sign]")!.click());
    await act(async () => host.querySelector("form")!.requestSubmit());
    await settle();
    expect(port.uploadPhoto).toHaveBeenCalledTimes(3);
    const [first, second] = port.submitProof.mock.calls.map(
      (c) => (c[2] as { proof: { signaturePhotoId: string; photoId: string } }).proof,
    );
    expect(second!.signaturePhotoId).not.toBe(first!.signaturePhotoId);
    expect(second!.photoId).toBe(first!.photoId);
  });

  it("T15 LIV-10 the agent rule holds offline: no validation, nothing is sent or queued", async () => {
    port.uploadPhoto.mockResolvedValue({ ok: false, reason: "unavailable", offline: true });
    await show(<PhotoStep mission={mission(cod)} parcelId={PARCEL} />);
    await signAndSend();
    expect(row().items).toEqual([]);
    expect(port.uploadPhoto).not.toHaveBeenCalled();
  });

  it("T15 LIV-10 a validated cash parcel queues signature and photo at the time of the press; the last one opens AL12", async () => {
    port.uploadPhoto.mockResolvedValue({ ok: false, reason: "unavailable", offline: true });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime("2026-12-09T10:04:00.000Z");
      const cash = { ...(mission(cod, granted) as object), cashMillimes: 48_500 } as never;
      await show(<PhotoStep mission={cash} parcelId={PARCEL} />);
      await signAndSend();
    } finally {
      vi.useRealTimers();
    }
    const action = queued();
    expect(action.request.occurredAt).toBe("2026-12-09T10:04:00.000Z");
    expect(action.request.proof.kind).toBe("signatureAndPhoto");
    expect(row().finished.m1).toMatchObject({
      trackingCode: "FG-X",
      at: "2026-12-09T10:04:00.000Z",
      cashMillimes: 48_500,
      cashEntered: false,
    });
    expect(path).toBe("/fr/missions/m1/especes");
  });

  async function failAndSend() {
    await act(async () => host.querySelector<HTMLInputElement>('input[type="radio"]')!.click());
    await takePhotoAndSend();
  }
  const two = () => {
    const one = mission() as unknown as { items: object[] };
    return {
      ...one,
      items: [one.items[0], { parcelId: "p2", barcode: "FG-X-2", offlineCheck: null }],
    } as never;
  };

  it("T18 LIV-10 no room, then the declaration goes without a press: the failed screen follows it", async () => {
    port.uploadPhoto.mockResolvedValue({ ok: false, reason: "unavailable", offline: true });
    broken.put = true;
    await show(<FailStep mission={mission()} />);
    await failAndSend();
    expect(host.textContent).toContain(t.offline.noRoom);
    expect(path).toBe("/");
    port.uploadPhoto.mockResolvedValue({ ok: true, photoId: "ph-1" });
    port.deliveryFailed.mockResolvedValue({
      ok: true,
      mission: { status: "finished" },
      serverNow: NOW,
    });
    await act(() => senderFor("d1").retry());
    await settle();
    expect(path).toBe("/fr/missions");
  });

  it("T18 LIV-10 a lost upload queues the failed delivery: one file, a key per parcel", async () => {
    port.uploadPhoto.mockResolvedValue({ ok: false, reason: "unavailable" });
    await show(<FailStep mission={two()} />);
    await failAndSend();
    expect(port.deliveryFailed).not.toHaveBeenCalled();
    const action = queued();
    expect(action.kind).toBe("failure");
    expect(files.size).toBe(1);
    expect(new Set(action.photos.map((p) => p.key)).size).toBe(2);
    expect(new Set(action.photos.map((p) => p.file))).toEqual(new Set(files.keys()));
    expect(action.failure.parcels.map((p) => p.photoId)).toEqual(action.photos.map((p) => p.key));
    expect(path).toBe("/fr/missions");
  });

  it("T18 LIV-10 a lost failed-delivery event is queued with the ids and the same event", async () => {
    port.deliveryFailed.mockResolvedValue(refused("unavailable"));
    await show(<FailStep mission={mission()} />);
    await failAndSend();
    const sent = port.deliveryFailed.mock.calls[0]![1];
    const action = queued();
    expect(action.failure.eventId).toBe(sent.eventId);
    expect(action.failure.occurredAt).toBe(sent.occurredAt);
    expect(action.photos[0]!.photoId).toBe("ph-1");
    expect(files.size).toBe(0);
  });

  it("T18 LIV-10 behind a waiting action the failed delivery is queued with no live call; no room keeps the screen", async () => {
    seed(ahead);
    port.deliveryFailed.mockResolvedValue(refused("unavailable"));
    broken.put = true;
    await show(<FailStep mission={mission()} />);
    await failAndSend();
    expect(port.uploadPhoto).not.toHaveBeenCalled();
    // Only the one that was waiting already is sent.
    expect(new Set(port.deliveryFailed.mock.calls.map((c) => c[1].eventId))).toEqual(
      new Set(["f1"]),
    );
    expect(host.textContent).toContain(t.offline.noRoom);
    expect(path).toBe("/");
  });

  describe("LIV-06 #480 a parcel the server already settled, on a phone that lost its memory", () => {
    const settled = (outcome: "delivered" | "failed") => {
      const one = mission() as unknown as { items: object[] };
      return {
        ...one,
        cashMillimes: 48_500,
        items: [one.items[0], { parcelId: "p2", barcode: "FG-X-2", offlineCheck: null, outcome }],
      } as never;
    };

    it("LIV-06 the failed delivery does not offer it again", async () => {
      await show(<FailStep mission={settled("delivered")} />);
      expect(host.querySelectorAll('input[type="checkbox"]')).toHaveLength(1);
      expect(host.textContent).not.toContain("FG-X-2");
    });

    it("LIV-08 the other parcel is the last one: AL12 opens while its proof waits", async () => {
      port.uploadPhoto.mockResolvedValue({ ok: false, reason: "unavailable", offline: true });
      await show(<PhotoStep mission={settled("delivered")} parcelId={PARCEL} />);
      await signAndSend();
      expect(path).toBe("/fr/missions/m1/especes");
    });
  });
});
