import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messages } from "@fastgo/i18n";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = messages.fr.driverApp;
const port = { arrived: vi.fn() };
const delivery = {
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
  useMissions: () => ({
    refresh: () => Promise.resolve(),
    noteServerTime: () => {},
    delivery,
    duty: { onDuty: true },
    missions: [],
  }),
}));

const { DeliveryDetail } = await import("./delivery-detail");
const { DeliveryGate } = await import("@/components/delivery-gate");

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
  delivery.pendingFailureCount.mockReturnValue(0);
  delivery.parcelState.mockReturnValue("inTransit");
  delivery.problem.mockReturnValue(null);
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));

describe("mission details (LIV-10)", () => {
  it("R402 LIV-10 'arrived' is not held by an action that waits to be sent", async () => {
    delivery.pendingFailureCount.mockReturnValue(1);
    port.arrived.mockResolvedValue({ ok: true, serverNow: "2026-12-09T10:00:00.000Z" });
    await mount(<DeliveryDetail mission={mission("accepted")} />);
    await act(async () => button(t.pickup.arrive).click());
    expect(port.arrived).toHaveBeenCalledTimes(1);
  });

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

  it("LIV-06 #480 a parcel the server says delivered is handed over, with no 'Remettre'", async () => {
    const one = mission("arrived") as unknown as { items: object[] };
    one.items = [{ parcelId: "p1", barcode: "FG-X-1", outcome: "delivered" }];
    await mount(<DeliveryDetail mission={one as never} />);
    expect(host.textContent).toContain(t.delivery.handedOver);
    expect(host.textContent).toContain(t.delivery.allSettled);
    expect(host.querySelector(`a[href*="/remise/"]`)).toBeNull();
  });

  it("LIV-08 #490 a mission another tab finished with cash to enter goes to AL12", async () => {
    delivery.finished.mockReturnValueOnce({ cashMillimes: 48_500, cashEntered: false } as never);
    let path = "";
    const Where = () => {
      path = useLocation().pathname;
      return null;
    };
    await mount(
      <>
        <DeliveryDetail mission={mission("arrived")} />
        <Where />
      </>,
    );
    expect(path).toBe("/fr/missions/m1/especes");
  });

  it("LIV-08 #490 a remise screen whose mission finished and left the list goes on to the mission screen, not 'not found'", async () => {
    delivery.finished.mockReturnValue({ cashMillimes: 48_500, cashEntered: false } as never);
    let path = "";
    const Where = () => {
      path = useLocation().pathname;
      return null;
    };
    await act(async () =>
      root.render(
        <IntlProvider locale="fr" messages={messages.fr}>
          <MemoryRouter initialEntries={["/fr/missions/m1/remise/p1"]}>
            <Routes>
              <Route
                path="/:locale/missions/:id/remise/:parcelId"
                element={<DeliveryGate withParcel>{() => null}</DeliveryGate>}
              />
              <Route path="*" element={null} />
            </Routes>
            <Where />
          </MemoryRouter>
        </IntlProvider>,
      ),
    );
    expect(path).toBe("/fr/missions/m1");
    delivery.finished.mockReturnValue(null);
  });
});
