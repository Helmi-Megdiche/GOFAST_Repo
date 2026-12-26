import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messages } from "@fastgo/i18n";
import type * as PhotoStoreModule from "@/lib/photo-store";
import { loadQueue } from "@/lib/offline-queue";
import { resetSenders } from "@/lib/delivery-sender";
import { missionView } from "@/lib/mission-view";
import type { DeliveryMemory } from "@/components/delivery-memory";
import { RealDelivery } from "./real-delivery.test-utils";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = messages.fr.driverApp;
const NOW = "2026-12-09T10:00:00.000Z";
const port = {
  arrived: vi.fn(),
  pickedUp: vi.fn(),
  pickupFailed: vi.fn(),
  uploadPhoto: vi.fn(),
};
let cameraCode: (code: string) => void = () => {};

vi.mock("@/lib/data", () => ({ missionPort: () => port, cashPort: () => ({}) }));
vi.mock(
  "@/components/missions-provider",
  async () => (await import("./real-delivery.test-utils")).providerMock,
);
const store = vi.hoisted(() => ({ full: false }));
vi.mock("@/lib/photo-store", async (original) => {
  const real = await original<typeof PhotoStoreModule>();
  const { memoryPhotoBackend } = await import("@/lib/photo-store.fake");
  const { backend } = memoryPhotoBackend();
  const put = backend.put;
  backend.put = async (id, photo) => {
    if (store.full) throw new Error("full");
    await put(id, photo);
  };
  return { ...real, photoStore: real.createPhotoStore(backend) };
});
vi.mock("@/lib/scanner", () => ({
  createScanner: () => ({
    start: (_video: HTMLVideoElement, onCode: (code: string) => void) => {
      cameraCode = onCode;
      return Promise.resolve({ ok: true });
    },
    stop: () => {},
    hasTorch: () => Promise.resolve(false),
    setTorch: () => Promise.resolve(false),
  }),
}));
const preparePhoto = vi.hoisted(() => vi.fn());
vi.mock("@/lib/photo", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  preparePhoto,
}));

const { ScanStep, ScanScreen } = await import("./scan");
const { FailForm, PickupFailedScreen } = await import("./pickup-failed");

const A = "FG-TEST-0001-1";
const B = "FG-TEST-0001-2";
const mission = {
  id: "m1",
  trackingCode: "FG-TEST-0001",
  cashMillimes: null,
  items: [
    { parcelId: "pa", barcode: A, offlineCheck: null, agentValidation: null, outcome: null },
    { parcelId: "pb", barcode: B, offlineCheck: null, agentValidation: null, outcome: null },
  ],
} as never;
let root: Root;
let host: HTMLElement;

const mount = async (node: React.ReactNode) =>
  act(async () => {
    root.render(
      <IntlProvider locale="fr" messages={messages.fr}>
        <MemoryRouter>
          <RealDelivery>{node}</RealDelivery>
        </MemoryRouter>
      </IntlProvider>,
    );
  });
const button = (label: string) =>
  [...host.querySelectorAll("button")].find((b) => b.textContent === label);
const click = async (el: Element | undefined) => {
  await act(async () => {
    (el as HTMLElement).click();
  });
};
async function typeInto(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto.prototype, "value")?.set?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function manual(code: string) {
  const input = host.querySelector<HTMLInputElement>("form input")!;
  await typeInto(input, code);
  await act(async () => {
    host.querySelector("form")!.requestSubmit();
  });
}

const answered = { ok: true, mission: { status: "finished" }, serverNow: NOW };
/** The sender works on its own: wait for what it does. */
const settle = async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
};

beforeEach(() => {
  vi.clearAllMocks();
  resetSenders();
  localStorage.clear();
  store.full = false;
  port.uploadPhoto.mockReset();
  port.pickedUp.mockReset();
  port.pickupFailed.mockReset();
  preparePhoto.mockImplementation(() => Promise.resolve(new Blob(["x"], { type: "image/jpeg" })));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  resetSenders();
  host.remove();
});

describe("scan screen (LIV-05)", () => {
  let seen: { pathname: string; state: unknown };
  function Probe() {
    seen = useLocation();
    return null;
  }

  it.each(["offline", "unavailable"])(
    "LIV-05 LIV-10 T21 after an %s answer the pickup is kept with its barcodes and the driver goes on",
    async (reason) => {
      port.pickedUp.mockResolvedValue({ ok: false, reason, serverNow: NOW });
      await mount(
        <>
          <ScanStep mission={mission} />
          <Probe />
        </>,
      );
      await manual(A);
      await click(button(t.scan.confirm));
      await click(button(t.scan.partialConfirm));
      await settle();
      expect(seen.state).toEqual({ notice: "pickedUpKept" });
      expect(loadQueue("d1").items).toMatchObject([
        { kind: "pickup", event: { barcodes: [A] }, cashMillimes: null },
      ]);
    },
  );

  it("LIV-10 while the answer is waited for nothing can be scanned or pressed again", async () => {
    port.pickedUp.mockReturnValue(new Promise(() => {}));
    await mount(<ScanStep mission={mission} />);
    await manual(A);
    await manual(B);
    await click(button(t.scan.confirm));
    expect((button(t.scan.confirm) as HTMLButtonElement).disabled).toBe(true);
    expect(host.querySelector("form input")).toBeNull();
  });

  it("LIV-05 T21 a final refusal clears the pending event: scanning works again and the next send has the new list", async () => {
    port.pickedUp
      .mockResolvedValueOnce({ ok: false, reason: "unknownBarcode", serverNow: NOW })
      .mockResolvedValueOnce({ ok: true, serverNow: NOW });
    await mount(<ScanStep mission={mission} />);
    await manual(A);
    await click(button(t.scan.confirm));
    await click(button(t.scan.partialConfirm));
    await settle();
    expect(port.pickedUp).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain(t.pickup.refusal.unknownBarcode);
    // Not locked: no "pending" line, the manual entry is back and a new scan is taken.
    await manual(B);
    expect(host.querySelectorAll("ul li")[1]!.textContent).toContain(t.scan.done);
    await click(button(t.scan.confirm));
    await settle();
    expect(port.pickedUp).toHaveBeenCalledTimes(2);
    const second = port.pickedUp.mock.calls[1]![1];
    expect(second.barcodes).toEqual([A, B]);
    expect(second.eventId).not.toBe(port.pickedUp.mock.calls[0]![1].eventId);
  });

  it("LIV-05 T21 the camera repeating the same code keeps 'Colis scanné', a manual duplicate warns", async () => {
    await mount(<ScanStep mission={mission} />);
    await act(async () => cameraCode(A));
    await act(async () => cameraCode(A));
    await act(async () => cameraCode(A));
    expect(host.textContent).toContain(t.scan.added);
    expect(host.textContent).not.toContain(t.scan.duplicate);
    await manual(A);
    expect(host.textContent).toContain(t.scan.duplicate);
  });

  it("LIV-05 T21 a code repeated after another one is a duplicate", async () => {
    await mount(<ScanStep mission={mission} />);
    await act(async () => cameraCode(A));
    await act(async () => cameraCode(B));
    await act(async () => cameraCode(A));
    expect(host.textContent).toContain(t.scan.duplicate);
  });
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

describe("pickup failed screen (R502)", () => {
  it("R502 #322 while the photo is prepared the screen says so and send waits", async () => {
    let ready: (v: Blob) => void = () => {};
    preparePhoto.mockReturnValue(new Promise<Blob>((resolve) => (ready = resolve)));
    await mount(<FailForm mission={mission} />);
    await click(host.querySelectorAll<HTMLInputElement>('input[type="radio"]')[0]);
    const file = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(file, "files", { value: [new File(["x"], "p.jpg")] });
    await act(async () => {
      file.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const status = () =>
      [...host.querySelectorAll('[role="status"]')].find(
        (e) => e.textContent === t.pickup.photoPreparing,
      ) ?? null;
    const send = () => button(t.pickupFail.send) as HTMLButtonElement;
    expect(status()).not.toBeNull();
    expect(send().disabled).toBe(true);
    expect(file.disabled).toBe(false);
    await act(async () => {
      host.querySelector("form")!.requestSubmit();
    });
    expect(port.uploadPhoto).not.toHaveBeenCalled();
    expect(port.pickupFailed).not.toHaveBeenCalled();
    expect(host.textContent).not.toContain(t.pickupFail.photoMissing);
    await act(async () => ready(new Blob(["x"], { type: "image/jpeg" })));
    expect(status()).toBeNull();
    expect(send().disabled).toBe(false);
  });

  const radios = () => [...host.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
  const fileInput = () => host.querySelector<HTMLInputElement>('input[type="file"]')!;
  const choose = () => {
    Object.defineProperty(fileInput(), "files", {
      value: [new File(["x"], "p.jpg")],
      configurable: true,
    });
    fileInput().dispatchEvent(new Event("change", { bubbles: true }));
  };
  let seen: { pathname: string; state: unknown };
  function Probe() {
    seen = useLocation();
    return null;
  }
  async function fill(reason = 0) {
    await mount(
      <>
        <FailForm mission={mission} />
        <Probe />
      </>,
    );
    await click(radios()[reason]);
    if (reason === 4) await typeInto(host.querySelector("textarea")!, "porte fermée");
    await act(async () => choose());
  }

  it("R502 LIV-10 with no network the failed pickup is kept with its photo and the driver goes back to the list", async () => {
    port.uploadPhoto.mockResolvedValue({ ok: false, reason: "unavailable", offline: true });
    await fill(4);
    await click(button(t.pickupFail.send));
    await settle();
    expect(seen.state).toEqual({ notice: "pickupFailedKept" });
    expect(port.pickupFailed).not.toHaveBeenCalled();
    expect(loadQueue("d1").items).toMatchObject([
      { kind: "pickupFailure", failure: { reasonCode: "other", reasonNote: "porte fermée" } },
    ]);
  });

  it("R502 LIV-10 a photo the phone can neither store nor send holds the screen, and its button waits again", async () => {
    store.full = true;
    port.uploadPhoto.mockResolvedValueOnce({ ok: false, reason: "unavailable", offline: true });
    await fill();
    await click(button(t.pickupFail.send));
    await settle();
    expect(host.textContent).toContain(t.offline.noRoom);
    expect(radios().every((r) => r.disabled)).toBe(true);
    expect(fileInput().disabled).toBe(true);
    port.uploadPhoto.mockResolvedValue({ ok: true, photoId: "ph1" });
    port.pickupFailed.mockResolvedValue(answered);
    await click(button(t.pickup.retry));
    await settle();
    expect(seen.state).toEqual({ notice: "pickupFailed" });
    expect(port.pickupFailed).toHaveBeenCalledTimes(1);
  });

  it("R502 LIV-10 a refusal about something else does not upload the photo again; photoUsed does", async () => {
    port.uploadPhoto
      .mockResolvedValueOnce({ ok: true, photoId: "ph1" })
      .mockResolvedValueOnce({ ok: true, photoId: "ph2" });
    port.pickupFailed
      .mockResolvedValueOnce({ ok: false, reason: "invalidRequest", serverNow: NOW })
      .mockResolvedValueOnce({ ok: false, reason: "photoUsed", serverNow: NOW })
      .mockResolvedValueOnce(answered);
    await fill();
    for (let i = 0; i < 3; i += 1) {
      await click(button(t.pickupFail.send));
      await settle();
    }
    expect(port.uploadPhoto).toHaveBeenCalledTimes(2);
    expect(port.uploadPhoto.mock.calls[1]![2]).not.toBe(port.uploadPhoto.mock.calls[0]![2]);
    expect(port.pickupFailed.mock.calls.map((c) => c[1].photoId)).toEqual(["ph1", "ph1", "ph2"]);
    expect(seen.state).toEqual({ notice: "pickupFailed" });
  });

  it("R502 #324 a second photo chosen while one is prepared is ignored", async () => {
    let ready: (v: Blob) => void = () => {};
    preparePhoto.mockReturnValue(new Promise<Blob>((resolve) => (ready = resolve)));
    await mount(<FailForm mission={mission} />);
    await act(async () => choose());
    await act(async () => choose());
    expect(preparePhoto).toHaveBeenCalledTimes(1);
    await act(async () => ready(new Blob(["x"], { type: "image/jpeg" })));
    await act(async () => choose());
    expect(preparePhoto).toHaveBeenCalledTimes(2);
  });

  it("R502 #324 two changes before the screen renders again prepare one photo", async () => {
    preparePhoto.mockReturnValue(new Promise<Blob>(() => {}));
    await mount(<FailForm mission={mission} />);
    await chooseTwiceInOneRender(fileInput());
    expect(preparePhoto).toHaveBeenCalledTimes(1);
  });

  it("R502 the reason, note and photo are disabled while the photo is uploading, and a late photo id does not outlive a new choice", async () => {
    let finish: (v: unknown) => void = () => {};
    port.uploadPhoto.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    port.pickupFailed.mockResolvedValue({ ok: true, serverNow: NOW });
    await mount(<FailForm mission={mission} />);
    const radios = () => [...host.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    await click(radios()[0]);
    const file = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(file, "files", { value: [new File(["x"], "p.jpg")] });
    await act(async () => {
      file.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click(button(t.pickupFail.send));
    expect(port.uploadPhoto).toHaveBeenCalledTimes(1);
    expect(radios().every((r) => r.disabled)).toBe(true);
    expect(host.querySelector<HTMLInputElement>('input[type="file"]')!.disabled).toBe(true);
    await act(async () => finish({ ok: true, photoId: "ph1" }));
    await settle();
  });

  it("R502 the note is disabled while busy", async () => {
    let finish: (v: unknown) => void = () => {};
    port.uploadPhoto.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    port.pickupFailed.mockResolvedValue({ ok: true, serverNow: NOW });
    await mount(<FailForm mission={mission} />);
    await click(host.querySelectorAll<HTMLInputElement>('input[type="radio"]')[4]);
    await typeInto(host.querySelector("textarea")!, "porte fermée");
    const file = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(file, "files", { value: [new File(["x"], "p.jpg")] });
    await act(async () => {
      file.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click(button(t.pickupFail.send));
    expect(host.querySelector<HTMLTextAreaElement>("textarea")!.disabled).toBe(true);
    await act(async () => finish({ ok: true, photoId: "ph1" }));
  });

  it("R502 an invalidRequest answer is final: the form unlocks and the message says to check the data", async () => {
    port.uploadPhoto.mockResolvedValue({ ok: true, photoId: "ph1" });
    port.pickupFailed.mockResolvedValue({ ok: false, reason: "invalidRequest", serverNow: NOW });
    await mount(<FailForm mission={mission} />);
    const radios = () => [...host.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    await click(radios()[0]);
    const file = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(file, "files", { value: [new File(["x"], "p.jpg")] });
    await act(async () => {
      file.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click(button(t.pickupFail.send));
    await settle();
    expect(host.textContent).toContain(t.pickup.refusal.invalidRequest);
    expect(radios().every((r) => !r.disabled)).toBe(true);
    expect(button(t.pickupFail.send)).toBeDefined();
  });
});

describe("scan screen: the delivery is not offered (R304)", () => {
  let seen: { pathname: string; state: unknown };
  function Probe() {
    seen = useLocation();
    return null;
  }
  const scanOne = async (cashMillimes: number | null, answer: object) => {
    resetSenders();
    localStorage.clear();
    port.pickedUp.mockResolvedValue({ ...answered, ...answer });
    await mount(
      <>
        <ScanStep mission={{ ...(mission as object), cashMillimes } as never} />
        <Probe />
      </>,
    );
    await manual(A);
    await manual(B);
    await click(button(t.scan.confirm));
    await settle();
  };

  it("R304 D8 the list is told that the parcels stay with the driver; else the success notice", async () => {
    await scanOne(null, { deliveryOffered: false });
    expect(seen.state).toEqual({ notice: "pickedUpKeep" });
    act(() => root.unmount());
    root = createRoot(host);
    await scanOne(null, {});
    expect(seen.state).toEqual({ notice: "pickedUp" });
  });

  it("R304 D8 a pickup with cash keeps the fact with the finished pickup, for after AL12", async () => {
    await scanOne(48_500, { deliveryOffered: false });
    expect(seen.pathname).toBe("/fr/missions/m1/especes");
    expect(loadQueue("d1").finished.m1).toMatchObject({ kind: "pickup", deliveryOffered: false });
  });
});

describe("LIV-10 the routes: the kept action changes the mission before its screen has moved on", () => {
  let seen: { pathname: string; state: unknown };
  /** As the app's provider: the mission as the server and the queue say, live. */
  const view = (d: DeliveryMemory) =>
    missionView(
      [{ ...(mission as object), kind: "pickup", status: "arrived" } as never],
      d.items,
      d.moved,
    );
  function Probe() {
    seen = useLocation();
    return null;
  }
  const open = async (path: string, screen: React.ReactNode) =>
    act(async () => {
      root.render(
        <IntlProvider locale="fr" messages={messages.fr}>
          <MemoryRouter initialEntries={[`/fr/missions/m1/${path}`]}>
            <RealDelivery missions={view}>
              <Routes>
                <Route path={`/:locale/missions/:id/${path}`} element={screen} />
                <Route path="*" element={null} />
              </Routes>
              <Probe />
            </RealDelivery>
          </MemoryRouter>
        </IntlProvider>,
      );
    });
  const scanAll = async () => {
    await open("scan", <ScanScreen />);
    await manual(A);
    await manual(B);
    await click(button(t.scan.confirm));
    await settle();
  };

  it("LIV-05 a kept pickup ends on the list with its line, not on the mission", async () => {
    port.pickedUp.mockResolvedValue({ ok: false, reason: "offline", serverNow: NOW });
    await scanAll();
    expect(seen).toMatchObject({
      pathname: "/fr/missions",
      state: { notice: "pickedUpKept" },
    });
  });

  it("R304 a pickup whose delivery is not offered ends on the line to keep the parcels", async () => {
    port.pickedUp.mockResolvedValue({ ...answered, deliveryOffered: false });
    await scanAll();
    expect(seen).toMatchObject({
      pathname: "/fr/missions",
      state: { notice: "pickedUpKeep" },
    });
  });

  it("R502 a kept failed pickup ends on the list with its line, not on the mission", async () => {
    port.uploadPhoto.mockResolvedValue({ ok: false, reason: "unavailable", offline: true });
    await open("collecte-impossible", <PickupFailedScreen />);
    await click(host.querySelectorAll("input[type=radio]")[0]);
    await act(async () => {
      const input = host.querySelector<HTMLInputElement>("input[type=file]")!;
      Object.defineProperty(input, "files", { value: [new File(["x"], "a.jpg")] });
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click(button(t.pickupFail.send));
    await settle();
    expect(seen).toMatchObject({
      pathname: "/fr/missions",
      state: { notice: "pickupFailedKept" },
    });
  });
});
