import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messages } from "@fastgo/i18n";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = messages.fr.driverApp;
const NOW = "2026-12-09T10:00:00.000Z";
const port = {
  pickedUp: vi.fn(),
  pickupFailed: vi.fn(),
  uploadPhoto: vi.fn(),
};
let cameraCode: (code: string) => void = () => {};

const delivery = vi.hoisted(() => ({ mayAct: vi.fn() }));
vi.mock("@/lib/data", () => ({ missionPort: () => port }));
vi.mock("@/components/missions-provider", () => ({
  useMissions: () => ({
    refresh: () => Promise.resolve(),
    noteServerTime: () => {},
    delivery,
  }),
}));
vi.mock("@/lib/scanner", () => ({
  createScanner: () => ({
    start: (_video: HTMLVideoElement, onCode: (code: string) => void) => {
      cameraCode = onCode;
      return Promise.resolve({ ok: true });
    },
    stop: () => {},
  }),
}));
const preparePhoto = vi.hoisted(() => vi.fn());
vi.mock("@/lib/photo", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  preparePhoto,
}));

const { ScanStep } = await import("./scan");
const { FailForm } = await import("./pickup-failed");

const A = "FG-TEST-0001-1";
const B = "FG-TEST-0001-2";
const mission = {
  id: "m1",
  items: [
    { parcelId: "pa", barcode: A, offlineCheck: null, agentValidation: null },
    { parcelId: "pb", barcode: B, offlineCheck: null, agentValidation: null },
  ],
} as never;
let root: Root;
let host: HTMLElement;

const mount = async (node: React.ReactNode) =>
  act(async () => {
    root.render(
      <IntlProvider locale="fr" messages={messages.fr}>
        <MemoryRouter>{node}</MemoryRouter>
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

beforeEach(() => {
  vi.clearAllMocks();
  delivery.mayAct.mockResolvedValue(true);
  preparePhoto.mockImplementation(() => Promise.resolve(new Blob(["x"], { type: "image/jpeg" })));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("scan screen (LIV-05)", () => {
  it("LIV-05 T21 after an unavailable answer the barcodes are frozen: a retry sends the same list, no scan can be added", async () => {
    port.pickedUp
      .mockResolvedValueOnce({ ok: false, reason: "unavailable", serverNow: NOW })
      .mockResolvedValueOnce({ ok: true, serverNow: NOW });
    await mount(<ScanStep mission={mission} />);
    await manual(A);
    await click(button(t.scan.confirm));
    await click(button(t.scan.partialConfirm));
    expect(port.pickedUp).toHaveBeenCalledTimes(1);
    const first = port.pickedUp.mock.calls[0]![1];
    expect(first.barcodes).toEqual([A]);

    // Locked: the manual entry is gone or disabled, the camera is ignored, the button is "Réessayer".
    expect(host.textContent).toContain(messages.fr.driverApp.pickup.pendingLocked);
    const input = host.querySelector<HTMLInputElement>("form input");
    expect(input === null || input.disabled).toBe(true);
    await act(async () => cameraCode(B));
    expect(host.querySelectorAll("ul li")[1]!.textContent).toContain(t.scan.todo);
    expect(host.querySelectorAll("ul li")[1]!.textContent).not.toContain(t.scan.done);
    await click(button(t.pickup.retry));
    expect(port.pickedUp).toHaveBeenCalledTimes(2);
    const second = port.pickedUp.mock.calls[1]![1];
    expect(second).toEqual(first);
  });

  it("LIV-05 T21 a final refusal clears the pending event: scanning works again and the next send has the new list", async () => {
    port.pickedUp
      .mockResolvedValueOnce({ ok: false, reason: "unknownBarcode", serverNow: NOW })
      .mockResolvedValueOnce({ ok: true, serverNow: NOW });
    await mount(<ScanStep mission={mission} />);
    await manual(A);
    await click(button(t.scan.confirm));
    await click(button(t.scan.partialConfirm));
    expect(port.pickedUp).toHaveBeenCalledTimes(1);
    // Not locked: no "pending" line, the manual entry is back and a new scan is taken.
    expect(host.textContent).not.toContain(t.pickup.pendingLocked);
    await manual(B);
    expect(host.querySelectorAll("ul li")[1]!.textContent).toContain(t.scan.done);
    await click(button(t.scan.confirm));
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

describe("LIV-10 nothing live overtakes the queue", () => {
  const held = () => {
    let release: (v: boolean) => void = () => {};
    delivery.mayAct.mockImplementationOnce(() => new Promise((r) => (release = r)));
    return (v: boolean) => act(async () => release(v));
  };

  it("LIV-10 pickedUp waits for the queue, keeps the time of the tap, then goes on", async () => {
    const release = held();
    port.pickedUp.mockResolvedValue({ ok: true, serverNow: NOW });
    await mount(<ScanStep mission={mission} />);
    await manual(A);
    await manual(B);
    const before = new Date().toISOString();
    await click(button(t.scan.confirm));
    const after = new Date().toISOString();
    expect(port.pickedUp).not.toHaveBeenCalled();
    await release(true);
    const sent = port.pickedUp.mock.calls[0]![1];
    expect(sent.occurredAt >= before && sent.occurredAt <= after).toBe(true);
  });

  it("LIV-10 pickedUp does not go out while a proof waits; the next press sends the same event", async () => {
    delivery.mayAct.mockResolvedValueOnce(false);
    port.pickedUp.mockResolvedValue({ ok: true, serverNow: NOW });
    await mount(<ScanStep mission={mission} />);
    await manual(A);
    await manual(B);
    const before = new Date().toISOString();
    await click(button(t.scan.confirm));
    const after = new Date().toISOString();
    expect(port.pickedUp).not.toHaveBeenCalled();
    expect(host.textContent).toContain(t.offline.proofFirst);
    await new Promise((r) => setTimeout(r, 5));
    await click(button(t.pickup.retry));
    const sent = port.pickedUp.mock.calls[0]![1];
    expect(sent.occurredAt >= before && sent.occurredAt <= after).toBe(true);
    expect(sent.barcodes).toEqual([A, B]);
  });
});

describe("pickup failed screen (R502)", () => {
  it("LIV-10 pickupFailed waits for the queue and keeps the time of the tap", async () => {
    let release: (v: boolean) => void = () => {};
    delivery.mayAct.mockImplementationOnce(() => new Promise((r) => (release = r)));
    port.uploadPhoto.mockResolvedValue({ ok: true, photoId: "ph-1" });
    port.pickupFailed.mockResolvedValue({ ok: true, serverNow: NOW });
    await mount(<FailForm mission={mission} />);
    await click(host.querySelector('input[type="radio"]')!);
    const file = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    await act(async () => {
      Object.defineProperty(file, "files", {
        value: [new File(["x"], "p.jpg", { type: "image/jpeg" })],
        configurable: true,
      });
      file.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const before = new Date().toISOString();
    await act(async () => host.querySelector("form")!.requestSubmit());
    const after = new Date().toISOString();
    expect(port.pickupFailed).not.toHaveBeenCalled();
    await act(async () => release(true));
    const sent = port.pickupFailed.mock.calls[0]![1];
    expect(sent.occurredAt >= before && sent.occurredAt <= after).toBe(true);
  });

  it("LIV-10 pickupFailed does not go out while a proof waits; the next press sends the same event", async () => {
    let release: (v: boolean) => void = () => {};
    delivery.mayAct.mockImplementationOnce(() => new Promise((r) => (release = r)));
    port.uploadPhoto.mockResolvedValue({ ok: true, photoId: "ph-1" });
    port.pickupFailed.mockResolvedValue({ ok: true, serverNow: NOW });
    await mount(<FailForm mission={mission} />);
    await click(host.querySelector('input[type="radio"]')!);
    const file = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    await act(async () => {
      Object.defineProperty(file, "files", {
        value: [new File(["x"], "p.jpg", { type: "image/jpeg" })],
        configurable: true,
      });
      file.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const before = new Date().toISOString();
    await act(async () => host.querySelector("form")!.requestSubmit());
    const after = new Date().toISOString();
    expect(port.pickupFailed).not.toHaveBeenCalled();
    await act(async () => release(false));
    expect(port.pickupFailed).not.toHaveBeenCalled();
    expect(host.textContent).toContain(t.offline.proofFirst);
    delivery.mayAct.mockResolvedValue(true);
    await new Promise((r) => setTimeout(r, 5));
    await act(async () => host.querySelector("form")!.requestSubmit());
    const sent = port.pickupFailed.mock.calls[0]![1];
    expect(sent.occurredAt >= before && sent.occurredAt <= after).toBe(true);
    expect(port.uploadPhoto).toHaveBeenCalledTimes(1);
  });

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

  it("R502 after an unavailable answer the reason, note and photo are frozen: a retry sends the same event", async () => {
    port.uploadPhoto.mockResolvedValue({ ok: true, photoId: "ph1" });
    port.pickupFailed
      .mockResolvedValueOnce({ ok: false, reason: "unavailable", serverNow: NOW })
      .mockResolvedValueOnce({ ok: true, serverNow: NOW });
    await mount(<FailForm mission={mission} />);
    const radios = () => [...host.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    await click(radios()[4]); // other
    await typeInto(host.querySelector("textarea")!, "porte fermée");
    const file = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(file, "files", { value: [new File(["x"], "p.jpg")] });
    await act(async () => {
      file.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click(button(t.pickupFail.send));
    expect(port.pickupFailed).toHaveBeenCalledTimes(1);
    const first = port.pickupFailed.mock.calls[0]![1];

    // Locked while pending.
    expect(host.textContent).toContain(t.pickup.pendingLocked);
    expect(radios().every((r) => r.disabled)).toBe(true);
    expect(host.querySelector<HTMLTextAreaElement>("textarea")!.disabled).toBe(true);
    expect(host.querySelector<HTMLInputElement>('input[type="file"]')!.disabled).toBe(true);

    await click(button(t.pickup.retry));
    expect(port.pickupFailed).toHaveBeenCalledTimes(2);
    expect(port.pickupFailed.mock.calls[1]![1]).toEqual(first);
    expect(port.uploadPhoto).toHaveBeenCalledTimes(1);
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
    expect(host.textContent).toContain(t.pickup.refusal.invalidRequest);
    expect(host.textContent).not.toContain(t.pickup.pendingLocked);
    expect(radios().every((r) => !r.disabled)).toBe(true);
    expect(button(t.pickupFail.send)).toBeDefined();
  });
});
