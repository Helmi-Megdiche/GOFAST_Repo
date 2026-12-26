import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messages } from "@fastgo/i18n";
import type { ActivityResult, OwnPaper, OwnVehicle, PaperKind } from "@/lib/data";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const vehicle = vi.fn<() => Promise<ActivityResult<OwnVehicle>>>();
vi.mock("@/lib/data", () => ({ activityPort: () => ({ vehicle }) }));
vi.mock("@/components/require-session", () => ({
  useSession: () => ({ driverId: "d1", firstName: "Sami" }),
}));

const { VehicleDetails, VehicleSummary, VehicleWarning, useOwnVehicle } =
  await import("./vehicle-papers");

/** As the profile does: one read for the name line and the rows. */
const Summary = () => <VehicleSummary load={useOwnVehicle().load} />;
const Details = () => <VehicleDetails {...useOwnVehicle()} />;

const t = messages.fr.driverApp.vehicle;
const paper = (name: PaperKind, over: Partial<OwnPaper> = {}): OwnPaper => ({
  paper: name,
  state: "ok",
  until: "2027-03-14",
  daysLeft: 80,
  toRenew: false,
  blocksMissions: false,
  ...over,
});
const missing = { state: "missing", until: null, daysLeft: null } as const;
const answer = (own: Partial<OwnVehicle>) =>
  vehicle.mockResolvedValue({
    ok: true,
    value: {
      vehicle: { kind: "moto", plate: "123 TU 4567" },
      papers: [paper("licence"), paper("insurance"), paper("inspection")],
      ...own,
    },
  });

let root: Root;
let host: HTMLElement;
const mount = (node: React.ReactNode) =>
  act(async () => {
    root.render(
      <IntlProvider locale="fr" messages={messages.fr}>
        <MemoryRouter>{node}</MemoryRouter>
      </IntlProvider>,
    );
  });
const text = () => host.textContent ?? "";

beforeEach(() => {
  vi.clearAllMocks();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("ZC8 GES-03 off-duty warning (AL03)", () => {
  it("ZC8 GES-03 shows nothing when every paper is fine, while loading, or on failure", async () => {
    answer({});
    await mount(<VehicleWarning />);
    expect(text()).toBe("");
    for (const reason of ["offline", "unavailable", "sessionEnded"] as const) {
      act(() => root.unmount());
      root = createRoot(host);
      vehicle.mockResolvedValue({ ok: false, reason });
      await mount(<VehicleWarning />);
      expect(text()).toBe("");
    }
    act(() => root.unmount());
    root = createRoot(host);
    vehicle.mockReturnValue(new Promise(() => {}));
    await mount(<VehicleWarning />);
    expect(text()).toBe("");
  });

  it("ZC8 GES-03 lists what to act on, a missing licence left out", async () => {
    answer({
      papers: [
        paper("licence", missing),
        paper("insurance", { ...missing, blocksMissions: true }),
        paper("inspection", { toRenew: true, daysLeft: 1 }),
      ],
    });
    await mount(<VehicleWarning />);
    expect(text()).not.toContain(t.papers.licence);
    expect(text()).toContain(`${t.papers.insurance} : date non renseignée.`);
    expect(text()).toContain(`${t.papers.inspection} : expire demain.`);
    expect(text()).toContain(t.blocked);
    expect(host.querySelector("a")?.getAttribute("href")).toBe("/fr/profil");
  });

  it("ZC8 GES-03 no vehicle is one line instead of the missing papers", async () => {
    answer({
      vehicle: null,
      papers: [
        paper("licence", { state: "expired", until: "2026-01-03", daysLeft: -9, toRenew: true }),
        paper("insurance", { ...missing, blocksMissions: true }),
        paper("inspection", { ...missing, blocksMissions: true }),
      ],
    });
    await mount(<VehicleWarning />);
    expect(text()).toContain(t.line.noVehicle);
    expect(text()).toContain(t.papers.licence);
    expect(text()).not.toContain(t.papers.insurance);
    expect(text()).toContain(t.blocked);
  });
});

describe("ZC8 GES-03 profile (AL20)", () => {
  it("ZC8 GES-03 words the last valid day and the end of today", async () => {
    answer({
      papers: [
        paper("licence"),
        paper("insurance", {
          state: "expired",
          until: "2026-01-03",
          daysLeft: -9,
          toRenew: true,
          blocksMissions: true,
        }),
        paper("inspection", { toRenew: true, daysLeft: 0, until: "2026-12-26" }),
      ],
    });
    await mount(<Details />);
    expect(text()).toContain("Valable jusqu'au 14 mars 2027");
    expect(text()).toContain("Était valable jusqu'au 3 janvier 2026");
    expect(text()).toContain("Expire aujourd'hui (valable jusqu'au 26 décembre 2026)");
    expect(text()).toContain(t.blocked);
  });

  it.each([
    [{ kind: "moto", plate: "123 TU 4567" }, "Moto, 123 TU 4567"],
    [{ kind: "voiture", plate: null }, "Voiture"],
    [{ kind: null, plate: "123 TU 4567" }, "123 TU 4567"],
    [null, t.none],
  ] as const)("ZC8 GES-03 names the vehicle %j", async (own, expected) => {
    answer({ vehicle: own });
    await mount(<Summary />);
    expect(text()).toBe(expected);
  });

  it("ZC8 GES-03 offline is calm, a failure has a retry button", async () => {
    vehicle.mockResolvedValue({ ok: false, reason: "offline" });
    await mount(<Details />);
    expect(text()).toContain(t.offline);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    act(() => root.unmount());
    root = createRoot(host);
    vehicle.mockResolvedValue({ ok: false, reason: "unavailable" });
    await mount(<Details />);
    expect(text()).toContain(t.loadError);
    answer({});
    await act(async () => host.querySelector("button")?.click());
    expect(text()).toContain(t.papers.licence);
  });
});
