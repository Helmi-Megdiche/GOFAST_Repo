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
  offlineMissions: () => null,
  missionPort: () => missions,
  activityPort: () => ({ vehicle: () => Promise.resolve({ ok: false, reason: "unavailable" }) }),
}));
vi.mock("@/components/require-session", () => ({
  useSession: () => ({ driverId: "d1", firstName: "Sami" }),
}));
let iphone = false;
vi.mock("@/lib/positions/platform", () => ({ isIphoneApp: () => iphone }));
vi.mock("@/components/enable-sound", () => ({ EnableSound: () => null }));
vi.mock("@/components/missions-list", () => ({ MissionsList: () => null }));
const memory = { items: [] as unknown[], moved: {}, refusedCash: [], problems: [], cashDue: [] };
vi.mock("@/components/delivery-memory", () => ({ useDeliveryMemory: () => memory }));

const { MissionsProvider } = await import("@/components/missions-provider");
const { HomeScreen } = await import("./home");
const { NetworkError } = await import("@/lib/data/api/errors");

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
  memory.items = [];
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

describe("LIV-10 #622 home screen without network", () => {
  const readAgain = () => act(async () => void window.dispatchEvent(new Event("focus")));
  const phoneOnline = (online: boolean) =>
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(online);
  const redBoxes = () => [...host.querySelectorAll('[role="alert"]')].map((e) => e.textContent);
  const band = () =>
    [...host.querySelectorAll('[role="status"]')].find((e) =>
      e.textContent?.includes(t.offline.offlineTitle),
    );
  const goOn = () =>
    act(async () =>
      [...host.querySelectorAll("button")].find((b) => b.textContent === t.home.goOn)?.click(),
    );

  afterEach(() => vi.restoreAllMocks());

  it.each([true, false])(
    "LIV-10 #622 a lost read shows the calm band and no red box (on duty %s)",
    async (onDuty) => {
      duty.get.mockResolvedValue({ onDuty, since: null });
      await mount();
      duty.get.mockRejectedValue(new NetworkError());
      await readAgain();
      expect(band()?.textContent).toContain(t.offline.canContinue);
      expect(host.textContent).not.toContain(t.genericError);
      duty.get.mockResolvedValue({ onDuty, since: null });
      await readAgain();
      expect(band()).toBeUndefined();
    },
  );

  it("LIV-10 #622 the phone's offline and online events show and hide the band", async () => {
    await mount();
    const online = phoneOnline(false);
    await act(async () => void window.dispatchEvent(new Event("offline")));
    expect(band()).toBeDefined();
    online.mockReturnValue(true);
    await act(async () => void window.dispatchEvent(new Event("online")));
    expect(band()).toBeUndefined();
  });

  it("LIV-10 #622 with actions waiting, the pending banner is enough", async () => {
    memory.items = [{ kind: "arrival", missionId: "m1" }];
    await mount();
    duty.get.mockRejectedValue(new NetworkError());
    await readAgain();
    expect(band()).toBeUndefined();
    expect(host.querySelector('a[href="/fr/en-attente"]')).not.toBeNull();
    expect(host.textContent).not.toContain(t.genericError);
  });

  it("LIV-10 #622 a server error while online stays red; while offline it does not", async () => {
    await mount();
    duty.get.mockRejectedValue(new Error("503"));
    await readAgain();
    expect(redBoxes()).toEqual([t.genericError]);
    expect(band()).toBeUndefined();
    phoneOnline(false);
    await act(async () => void window.dispatchEvent(new Event("offline")));
    expect(redBoxes()).toEqual([]);
    expect(band()).toBeDefined();
  });

  it("LIV-10 #622 nothing read yet: offline says the missions come back with the network", async () => {
    duty.get.mockRejectedValue(new NetworkError());
    await mount();
    expect(host.textContent).toContain(t.offline.noData);
    expect(host.textContent).not.toContain(t.genericError);
    duty.get.mockRejectedValue(new Error("boom"));
    await readAgain();
    expect(redBoxes()).toEqual([t.genericError]);
  });

  it("LIV-02 #622 a duty press lost on the network stays red until a read succeeds", async () => {
    duty.get.mockResolvedValue({ onDuty: false, since: null });
    await mount();
    duty.set.mockRejectedValue(new NetworkError());
    duty.get.mockRejectedValue(new NetworkError());
    await goOn();
    expect(redBoxes()).toEqual([t.home.dutyOffline]);
    await readAgain();
    expect(redBoxes()).toEqual([t.home.dutyOffline]);
    duty.get.mockResolvedValue({ onDuty: false, since: null });
    await readAgain();
    expect(redBoxes()).toEqual([]);
  });

  it("LIV-02 #622 the next press clears the failed one", async () => {
    duty.get.mockResolvedValue({ onDuty: false, since: null });
    await mount();
    duty.set.mockRejectedValue(new Error("boom"));
    await goOn();
    expect(redBoxes()).toEqual([t.genericError]);
    duty.set.mockReturnValue(new Promise(() => {}));
    await goOn();
    expect(redBoxes()).toEqual([]);
  });
});
