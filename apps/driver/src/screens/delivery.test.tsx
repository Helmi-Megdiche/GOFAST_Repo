import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messages } from "@fastgo/i18n";
import { offlineFingerprint } from "@fastgo/domain";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = messages.fr.driverApp;
const NOW = "2026-12-09T10:00:00.000Z";
const PARCEL = "5d3a8c10-6b2e-4f41-9a77-1c0e2b8d4a01";
const SALT = "AAECAwQFBgcICQoLDA0ODw";
const port = { submitProof: vi.fn() };
const delivery = {
  parcelState: vi.fn(() => "inTransit"),
  wrongCount: vi.fn(() => 0),
  addWrong: vi.fn(() => 1),
  settle: vi.fn(),
  queue: vi.fn(),
  finish: vi.fn(),
};

vi.mock("@/lib/data", () => ({ missionPort: () => port }));
vi.mock("@/components/missions-provider", () => ({
  useMissions: () => ({
    refresh: () => Promise.resolve(),
    noteServerTime: () => {},
    serverNowMs: () => Date.parse(NOW),
    delivery,
  }),
}));

const { CodeStep: CodeStepProbe } = await import("./delivery-code");

let root: Root;
let host: HTMLElement;
let fingerprint = "";
const mission = () =>
  ({
    id: "m1",
    kind: "delivery",
    status: "arrived",
    trackingCode: "FG-X",
    proofLevel: "codeOrPhotoWithPosition",
    delivery: { name: null },
    items: [
      {
        parcelId: PARCEL,
        barcode: "FG-X-1",
        offlineCheck: {
          alg: "pbkdf2-sha256-t8",
          salt: SALT,
          iterations: 1000,
          fingerprint,
          maxAttempts: 2,
          validUntil: "2026-12-10T00:00:00.000Z",
        },
      },
    ],
  }) as never;

async function type(code: string) {
  const input = host.querySelector<HTMLInputElement>("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, code);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    host.querySelector("form")!.requestSubmit();
  });
  // The offline fingerprint (PBKDF2) runs after the answer.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  fingerprint = await offlineFingerprint(
    "4821",
    Uint8Array.from({ length: 16 }, (_, i) => i),
    PARCEL,
    1000,
  );
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root.render(
      <IntlProvider locale="fr" messages={messages.fr}>
        <MemoryRouter>
          <CodeStepProbe mission={mission()} parcelId={PARCEL} />
        </MemoryRouter>
      </IntlProvider>,
    );
  });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const refused = (reason: string) => ({ ok: false, reason, serverNow: NOW });

describe("delivery code screen (R402, T15, T16)", () => {
  it("T16 a 401 or a 503 (unavailable) is not 'no network': no offline check, nothing queued", async () => {
    port.submitProof.mockResolvedValue(refused("unavailable"));
    await type("4821");
    expect(delivery.queue).not.toHaveBeenCalled();
    expect(delivery.addWrong).not.toHaveBeenCalled();
    expect(host.textContent).toContain(t.genericError);
  });

  it("T16 offline: the right code is queued with checked_offline, the same event is kept", async () => {
    port.submitProof.mockResolvedValue(refused("offline"));
    await type("4821");
    expect(delivery.queue).toHaveBeenCalledTimes(1);
    const queued = delivery.queue.mock.calls[0]![0] as { request: { proof: unknown } };
    expect(queued.request.proof).toMatchObject({ kind: "code", checkedOffline: true });
  });

  it("T16 offline: a wrong code is refused and counted, locked at the limit", async () => {
    port.submitProof.mockResolvedValue(refused("offline"));
    delivery.addWrong.mockReturnValueOnce(1).mockReturnValueOnce(2);
    await type("1111");
    expect(delivery.queue).not.toHaveBeenCalled();
    expect(delivery.addWrong).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain("Code incorrect");
  });

  it("T15 online: a wrong code shows the attempts left, agentRequired blocks the entry", async () => {
    port.submitProof.mockResolvedValueOnce({ ...refused("codeInvalid"), attemptsLeft: 3 });
    await type("1111");
    expect(host.textContent).toContain("3");
    port.submitProof.mockResolvedValueOnce(refused("agentRequired"));
    await type("2222");
    expect(host.textContent).toContain(t.code.locked);
    expect(host.querySelector<HTMLInputElement>("input")!.disabled).toBe(true);
  });
});
