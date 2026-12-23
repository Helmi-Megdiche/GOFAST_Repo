import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messages } from "@fastgo/i18n";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = messages.fr.driverApp;
const NOW = "2026-12-09T10:00:00.000Z";
const port = { arrived: vi.fn() };
const delivery = {
  mayAct: vi.fn(),
  problemProof: vi.fn(() => "code"),
  finished: vi.fn(() => null),
  pendingFor: vi.fn(() => [] as unknown[]),
  pendingFailureCount: vi.fn(() => 0),
  parcelState: vi.fn(() => "inTransit"),
  problem: vi.fn(() => null as unknown),
  problemAction: vi.fn(() => "proof"),
  sending: false,
  retry: vi.fn(),
};
vi.mock("@/lib/data", () => ({ missionPort: () => port }));
vi.mock("@/components/missions-provider", () => ({
  useMissions: () => ({ refresh: () => Promise.resolve(), noteServerTime: () => {}, delivery }),
}));

const { PickupDetail } = await import("./mission-detail");
const { DeliveryDetail } = await import("./delivery-detail");

const stop = {
  name: null,
  street: "Rue 1",
  delegation: "Ariana",
  note: null,
  latitude: null,
  longitude: null,
  window: null,
  recipientPosition: null,
};
const mission = (status: string) =>
  ({
    id: "m1",
    trackingCode: "FG-X",
    status,
    pickup: stop,
    delivery: stop,
    parcels: { count: 1 },
    cashMillimes: null,
    items: [{ parcelId: "p1", barcode: "FG-X-1" }],
  }) as never;

let root: Root;
let host: HTMLElement;
const mount = (node: React.ReactNode) =>
  act(async () =>
    root.render(
      <IntlProvider locale="fr" messages={messages.fr}>
        <MemoryRouter>{node}</MemoryRouter>
      </IntlProvider>,
    ),
  );
const button = (label: string) =>
  [...host.querySelectorAll("button")].find((b) => b.textContent === label)!;

beforeEach(() => {
  vi.clearAllMocks();
  delivery.mayAct.mockResolvedValue(true);
  delivery.pendingFailureCount.mockReturnValue(0);
  delivery.parcelState.mockReturnValue("inTransit");
  delivery.problem.mockReturnValue(null);
  port.arrived.mockResolvedValue({ ok: true, serverNow: NOW });
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));

describe("mission details (LIV-10)", () => {
  it.each([
    ["pickup", PickupDetail, t.pickup.arrive],
    ["delivery", DeliveryDetail, t.pickup.arrive],
  ] as const)("LIV-10 %s: 'arrived' waits for the queue ahead of it", async (_n, Screen, label) => {
    let release: (v: boolean) => void = () => {};
    delivery.mayAct.mockImplementationOnce(() => new Promise((r) => (release = r)));
    await mount(<Screen mission={mission("accepted")} />);
    await act(async () => button(label).click());
    expect(port.arrived).not.toHaveBeenCalled();
    await act(async () => release(true));
    expect(port.arrived).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["pickup", PickupDetail],
    ["delivery", DeliveryDetail],
  ] as const)(
    "LIV-10 %s: 'arrived' does not go out while a proof waits; the next press keeps the event",
    async (_n, Screen) => {
      delivery.mayAct.mockResolvedValueOnce(false);
      port.arrived.mockResolvedValue({ ok: true, serverNow: NOW });
      await mount(<Screen mission={mission("accepted")} />);
      const before = new Date().toISOString();
      await act(async () => button(t.pickup.arrive).click());
      const after = new Date().toISOString();
      expect(port.arrived).not.toHaveBeenCalled();
      expect(host.textContent).toContain(t.offline.proofFirst);
      await new Promise((r) => setTimeout(r, 5));
      await act(async () => button(t.pickup.arrive).click());
      const sent = port.arrived.mock.calls[0]![1];
      expect(sent.occurredAt >= before && sent.occurredAt <= after).toBe(true);
      expect(host.textContent).not.toContain(t.offline.proofFirst);
    },
  );

  it("T18 LIV-10 a failed delivery that waits is badged, counted in the waiting box, and not handed over", async () => {
    delivery.parcelState.mockReturnValue("pendingFailure");
    delivery.pendingFailureCount.mockReturnValue(1);
    await mount(<DeliveryDetail mission={mission("arrived")} />);
    const text = host.textContent ?? "";
    expect(text).toContain(t.delivery.pendingFailure);
    expect(text).toContain(t.delivery.pendingFailureTitle);
    expect(text).not.toContain(t.delivery.pendingTitle);
    expect(text).toContain("Colis déclarés non remis : 1.");
    expect(text).toContain(t.delivery.allSettled);
    expect(button(t.delivery.pendingRetry)).toBeDefined();
  });

  it.each([
    [{ kind: "photo", reason: "refused" }, t.delivery.problem.photoRefused],
    [{ kind: "photo", reason: "lost" }, t.delivery.problem.photoLost],
  ])("T16 LIV-10 the parcel says why in plain words (%o)", async (problem, words) => {
    delivery.problem.mockReturnValue(problem);
    await mount(<DeliveryDetail mission={mission("arrived")} />);
    expect(host.textContent).toContain(words);
  });
});
