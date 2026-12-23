import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messages } from "@fastgo/i18n";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = messages.fr.driverApp;

class Refused extends Error {
  readonly reason = "activeMission";
}

const duty = {
  get: vi.fn<(id: string) => Promise<{ onDuty: boolean; since: string | null }>>(),
  set: vi.fn<(id: string, on: boolean) => Promise<{ onDuty: boolean; since: string | null }>>(),
};
const missions = {
  list: vi.fn(() => Promise.resolve({ missions: [], serverNow: "2026-12-09T10:00:00.000Z" })),
  offers: vi.fn(() => Promise.resolve({ missions: [], serverNow: "2026-12-09T10:00:00.000Z" })),
  expireDue: vi.fn(() => Promise.resolve([])),
};

vi.mock("@/lib/data", () => ({
  DutyRefused: Refused,
  dutyPort: () => duty,
  missionPort: () => missions,
}));
vi.mock("@/components/require-session", () => ({
  useSession: () => ({ driverId: "d1", firstName: "Sami" }),
}));
let iphone = false;
vi.mock("@/lib/positions/platform", () => ({ isIphoneApp: () => iphone }));
vi.mock("@/components/enable-sound", () => ({ EnableSound: () => null }));
vi.mock("@/components/missions-list", () => ({ MissionsList: () => null }));

const { MissionsProvider } = await import("@/components/missions-provider");
const { HomeScreen } = await import("./home");

const ON = { onDuty: true, since: "2026-12-09T09:00:00.000Z" };
let root: Root;
let host: HTMLElement;

async function mount(state?: { notice: string }) {
  await act(async () => {
    root.render(
      <IntlProvider locale="fr" messages={messages.fr}>
        <MemoryRouter initialEntries={[{ pathname: "/", state }]}>
          <MissionsProvider>
            <HomeScreen />
          </MissionsProvider>
        </MemoryRouter>
      </IntlProvider>,
    );
  });
}

const goOff = async () =>
  act(async () => {
    const button = [...host.querySelectorAll("button")].find((b) => b.textContent === t.home.goOff);
    button?.click();
  });

beforeEach(() => {
  vi.clearAllMocks();
  iphone = false;
  localStorage.clear();
  duty.get.mockResolvedValue(ON);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("home screen going off duty (LIV-02)", () => {
  it("LIV-02 DutyRefused(activeMission) shows home.activeMission, keeps the duty on, no genericError", async () => {
    duty.set.mockRejectedValue(new Refused());
    await mount();
    await goOff();
    expect(host.textContent).toContain(t.home.activeMission);
    expect(host.textContent).not.toContain(t.genericError);
    // The duty stays on: the switch still offers to go off.
    expect(host.textContent).toContain(t.home.goOff);
    expect(host.textContent).not.toContain(t.home.goOn);
  });

  it("LIV-02 a plain error shows genericError and not the activeMission alert", async () => {
    duty.set.mockRejectedValue(new Error("boom"));
    await mount();
    await goOff();
    expect(host.textContent).toContain(t.genericError);
    expect(host.textContent).not.toContain(t.home.activeMission);
  });

  it("LIV-02 RV-44 the alert goes when the next read shows the mission ended (refresh clears it)", async () => {
    duty.set.mockRejectedValue(new Refused());
    await mount();
    await goOff();
    expect(host.textContent).toContain(t.home.activeMission);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(host.textContent).not.toContain(t.home.activeMission);
  });
});

describe("home screen after a pickup (R304)", () => {
  it("R304 D8 the delivery not offered: a warning that says to keep the parcels, not the success line", async () => {
    duty.get.mockResolvedValue(ON);
    await mount({ notice: "pickedUpKeep" });
    expect(host.textContent).toContain(t.pickup.keepNotice);
    // The success line starts the warning, so only an element that says it alone counts.
    expect([...host.querySelectorAll("*")].some((e) => e.textContent === t.pickup.doneNotice)).toBe(
      false,
    );
  });
});

describe("LIV-02 first time on an iPhone or the Android app", () => {
  it("LIV-02 an iPhone that has not seen the permissions screen is sent there", async () => {
    iphone = true;
    await mount();
    expect(host.querySelector("h1")).toBeNull();
  });

  it("LIV-02 once seen, or in another browser, the home screen shows", async () => {
    await mount();
    expect(host.querySelector("h1")).not.toBeNull();
    iphone = true;
    localStorage.setItem("fg.driver.permissionsSeen", "1");
    await mount();
    expect(host.querySelector("h1")).not.toBeNull();
  });
});
