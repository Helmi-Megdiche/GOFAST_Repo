import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messages } from "@fastgo/i18n";
import type { PermissionStates, PermissionsPort } from "@/lib/permissions";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = messages.fr.driverApp.permissions;
let states: PermissionStates;
let duty: { onDuty: boolean } | null;
let iphone = false;
const resume = vi.fn();
const setOnDuty = vi.fn(async () => {});
const openSettings = vi.fn(async () => {});
const request = vi.fn(async (_name: string) => states);
let port: PermissionsPort;
vi.mock("@/lib/permissions", () => ({ permissionsPort: () => port }));
vi.mock("@/lib/positions/platform", () => ({ isIphoneApp: () => iphone }));
vi.mock("@/components/position-tracker", () => ({ usePosition: () => ({ resume }) }));
vi.mock("@/components/missions-provider", () => ({
  useMissions: () => ({ duty, busy: false, setOnDuty }),
}));

const { PermissionsScreen } = await import("./permissions");

let root: Root;
let host: HTMLElement;
const mount = () =>
  act(async () => {
    root.render(
      <IntlProvider locale="fr" messages={messages.fr}>
        <MemoryRouter initialEntries={["/fr/autorisations"]}>
          <Routes>
            <Route path="/fr/autorisations" element={<PermissionsScreen />} />
            <Route path="/:locale/missions" element={<p>home</p>} />
          </Routes>
        </MemoryRouter>
      </IntlProvider>,
    );
  });
const button = (name: string) =>
  [...host.querySelectorAll("button")].find(
    (b) => (b.getAttribute("aria-label") ?? b.textContent) === name,
  );
const press = (name: string) => act(async () => button(name)!.click());
const allow = (name: string) => t.allowName.replace("{permission}", name);

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  states = { location: "ask", notifications: "granted", camera: "blocked" };
  duty = { onDuty: false };
  iphone = false;
  port = { check: async () => states, request, openSettings };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("LIV-02 AL02 / IP03 permissions screen", () => {
  it("LIV-02 AL02: chips, buttons named after the permission, settings when blocked", async () => {
    await mount();
    expect(host.querySelector("h1")?.textContent).toBe(t.title);
    expect(host.textContent).toContain(t.intro);
    expect(host.textContent).toContain(t.granted.notifications);
    expect(button(allow(t.names.location))).toBeDefined();
    await press(t.openSettingsName.replace("{permission}", t.names.camera));
    expect(openSettings).toHaveBeenCalledTimes(1);
  });

  it("LIV-02 allowing turns the row into a chip, announces it, keeps focus and restarts the reading on duty", async () => {
    duty = { onDuty: true };
    await mount();
    request.mockImplementation(async () => (states = { ...states, location: "granted" }));
    await press(allow(t.names.location));
    expect(request).toHaveBeenCalledWith("location");
    expect(host.textContent).toContain(t.granted.location);
    expect(host.querySelector('[role="status"]')?.textContent).toContain(t.granted.location);
    expect(document.activeElement?.textContent).toContain(t.granted.location);
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it("LIV-02 approximate and missing are told; blocked without settings is a text", async () => {
    states = { location: "approximate", notifications: "missing", camera: "blocked" };
    port = { check: async () => states, request };
    await mount();
    expect(host.textContent).toContain(t.approximate);
    expect(button(allow(t.names.location))).toBeDefined();
    expect(host.textContent).toContain(t.missing);
    expect(host.textContent).toContain(t.blocked);
    expect(button(t.openSettings)).toBeUndefined();
  });

  it("LIV-02 reads the states again when the page is focused or visible", async () => {
    await mount();
    states = { ...states, camera: "granted" };
    await act(async () => void window.dispatchEvent(new Event("focus")));
    expect(host.textContent).toContain(t.granted.camera);
  });

  it("LIV-02 AL02 Continuer marks the screen seen and goes home without starting duty", async () => {
    await mount();
    await press(t.continue);
    expect(localStorage.getItem("fg.driver.permissionsSeen")).toBe("1");
    expect(host.textContent).toBe("home");
    expect(setOnDuty).not.toHaveBeenCalled();
  });

  it("LIV-02 IP03: Commencer le service starts duty even with refusals", async () => {
    iphone = true;
    states = { location: "blocked", notifications: "blocked", camera: "blocked" };
    await mount();
    expect(host.querySelector("h1")?.textContent).toBe(t.titleIphone);
    expect(host.textContent).not.toContain(t.intro);
    await press(t.startDuty);
    expect(setOnDuty).toHaveBeenCalledWith(true);
    expect(host.textContent).toBe("home");
  });

  it("LIV-02 IP03 already on duty: Continuer", async () => {
    iphone = true;
    duty = { onDuty: true };
    await mount();
    await press(t.continue);
    expect(setOnDuty).not.toHaveBeenCalled();
    expect(host.textContent).toBe("home");
  });
});
