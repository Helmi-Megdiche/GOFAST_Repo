import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messages } from "@fastgo/i18n";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = messages.fr.driverApp;
const port = {};
const delivery = {
  problemProof: vi.fn(() => "code"),
  finished: vi.fn(() => null),
  pendingFor: vi.fn(() => [] as unknown[]),
  pendingFailureCount: vi.fn(() => 0),
  parcelState: vi.fn(() => "inTransit"),
  problem: vi.fn(() => null as unknown),
  problemAction: vi.fn(() => "proof"),
  items: [] as unknown[],
  problems: [] as unknown[],
  cashDue: [] as { missionId: string; trackingCode: string }[],
  submit: vi.fn(),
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
const { PickupDetail } = await import("./mission-detail");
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
  delivery.items = [];
  delivery.cashDue = [];
  delivery.problems = [];
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));

describe("mission details (LIV-10)", () => {
  it("R402 LIV-10 'arrived' is not held by an action that waits to be sent", async () => {
    delivery.pendingFailureCount.mockReturnValue(1);
    delivery.submit.mockResolvedValue({ kind: "kept", id: "a:1", durable: true });
    await mount(<DeliveryDetail mission={mission("accepted")} />);
    await act(async () => button(t.pickup.arrive).click());
    expect(delivery.submit.mock.calls[0]![0]).toMatchObject({
      kind: "arrival",
      missionId: "m1",
      trackingCode: "FG-X",
    });
  });

  it.each([
    ["pickup", PickupDetail],
    ["delivery", DeliveryDetail],
  ])(
    "LIV-10 'arrived' already waits in another tab: the %s screen says it is kept",
    async (_n, Detail) => {
      delivery.submit.mockResolvedValue({ kind: "waiting", parcelIds: [] });
      await mount(<Detail mission={mission("accepted")} />);
      expect(host.textContent).not.toContain(t.offline.arrivalKept);
      await act(async () => button(t.pickup.arrive).click());
      expect(host.textContent).toContain(t.offline.arrivalKept);
    },
  );

  it("LIV-04 the note of a pickup keeps its own order: its last full stop stays last in Arabic", async () => {
    const note = "Sonner 2 fois.";
    await mount(
      <PickupDetail
        mission={{ ...(mission("accepted") as object), pickup: { ...stop, note } } as never}
      />,
    );
    expect([...host.querySelectorAll("dd bdi")].map((el) => el.textContent)).toContain(note);
  });

  it("R304 LIV-10 what to read about a pickup is a warning, a refused one an error", async () => {
    const entry = (problem: object) => ({
      missionId: "m1",
      parcelId: "#pickup",
      trackingCode: "FG-X",
      action: "pickup",
      problem,
    });
    delivery.problems = [entry({ kind: "notice", reason: "deliveryNotOffered" })];
    await mount(<PickupDetail mission={mission("arrived")} />);
    expect(host.querySelector("[role=alert]")).toBeNull();
    expect(host.textContent).toContain(t.pickup.keepNotice);
    delivery.problems = [entry({ kind: "refusal", reason: "illegalMove" })];
    await mount(<PickupDetail mission={mission("arrived")} />);
    expect(host.querySelector("[role=alert]")).not.toBeNull();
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

describe("LIV-10 'Je suis arrivé', and what waits for the mission", () => {
  const screens = [
    ["AL06", PickupDetail],
    ["AL09", DeliveryDetail],
  ] as const;
  const waits = (kind: string) => [{ kind, missionId: "m1" }];

  it.each(screens)(
    "LIV-10 %s: the button waits for the outcome, and a refusal is said",
    async (_n, Screen) => {
      let answer: (v: unknown) => void = () => {};
      delivery.submit.mockReturnValue(new Promise((resolve) => (answer = resolve)));
      await mount(<Screen mission={mission("accepted")} />);
      await act(async () => button(t.pickup.arrive).click());
      expect(button(t.pickup.arrive).disabled).toBe(true);
      await act(async () => answer({ kind: "refused", stage: "refusal", reason: "invalidTime" }));
      expect(host.textContent).toContain(t.pickup.refusal.invalidTime);
      expect(button(t.pickup.arrive).disabled).toBe(false);
    },
  );

  it.each(screens)(
    "LIV-10 %s: a kept arrival is said, with the retry button",
    async (_n, Screen) => {
      delivery.items = waits("arrival");
      await mount(<Screen mission={mission("arrived")} />);
      expect(host.textContent).toContain(t.offline.arrivalKept);
      await act(async () => button(t.delivery.pendingRetry).click());
      expect(delivery.retry).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ["pickup", t.offline.pickupKept],
    ["pickupFailure", t.offline.pickupFailureKept],
  ])(
    "LIV-10 AL06 with a kept %s: it is said, the cash is linked, no step is offered",
    async (kind, words) => {
      delivery.items = waits(kind);
      delivery.cashDue = [{ missionId: "m1", trackingCode: "FG-X" }];
      await mount(<PickupDetail mission={mission("finished")} />);
      expect(host.textContent).toContain(words);
      expect(button(t.pickup.arrive)).toBeUndefined();
      const links = [...host.querySelectorAll("a")].map((a) => a.getAttribute("href"));
      expect(links).toContain("/fr/missions/m1/especes");
      expect(links.filter((l) => l === "/fr/missions")).not.toHaveLength(0);
      expect(links.some((l) => l?.includes("scan") || l?.includes("collecte-impossible"))).toBe(
        false,
      );
    },
  );

  it.each(screens)(
    "LIV-10 %s says a refused arrival and tells to call dispatch",
    async (_n, Screen) => {
      delivery.problems = [
        {
          missionId: "m1",
          parcelId: "#arrival",
          trackingCode: "FG-X",
          action: "arrival",
          problem: { kind: "refusal", reason: "invalidTime" },
        },
      ];
      await mount(<Screen mission={mission("accepted")} />);
      expect(host.textContent).toContain(t.offline.actionProblem.arrival);
    },
  );
});
