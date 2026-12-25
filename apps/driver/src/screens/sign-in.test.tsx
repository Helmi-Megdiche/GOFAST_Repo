import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messages } from "@fastgo/i18n";
import { RETRY_MS } from "@/lib/delivery-sender";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = messages.fr.driverApp;

let session: { driverId: string } | null = null;
const listeners = new Set<() => void>();
const auth = {
  deviceStatus: vi.fn(),
  restore: vi.fn(),
  signIn: vi.fn(),
  currentSession: () => session,
  subscribe: (listener: () => void) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  },
};
vi.mock("@/lib/data", () => ({ driverAuthPort: () => auth }));

const { SignInScreen } = await import("./sign-in");
const { NetworkError } = await import("@/lib/data/api/errors");

const KNOWN = { known: true, driver: { firstName: "Sami" }, lockedUntil: null };
let root: Root;
let host: HTMLElement;
let visibility: DocumentVisibilityState;

const tick = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const fire = (target: EventTarget, type: string) =>
  act(async () => void target.dispatchEvent(new Event(type)));
const retryButton = () =>
  [...host.querySelectorAll("button")].find((b) => b.textContent === t.retry);

async function mount() {
  await act(async () =>
    root.render(
      <IntlProvider locale="fr" messages={messages.fr}>
        <MemoryRouter initialEntries={["/fr/connexion"]}>
          <Routes>
            <Route path="/fr/connexion" element={<SignInScreen />} />
            <Route path="*" element={<p>elsewhere</p>} />
          </Routes>
        </MemoryRouter>
      </IntlProvider>,
    ),
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-09T10:00:00Z"));
  vi.resetAllMocks();
  auth.restore.mockResolvedValue(null);
  auth.deviceStatus.mockRejectedValue(new NetworkError());
  session = null;
  visibility = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("LIV-01 #612 AL01 tries again by itself after a lost lookup", () => {
  it("LIV-01 #612 without network it says it will try by itself; another error stays generic", async () => {
    await mount();
    expect(host.textContent).toContain(t.signIn.offline);
    expect(host.textContent).not.toContain(t.genericError);
    auth.deviceStatus.mockRejectedValue(new Error("500"));
    await tick(RETRY_MS);
    expect(host.textContent).toContain(t.genericError);
    expect(host.textContent).not.toContain(t.signIn.offline);
  });

  it.each([
    ["online", () => window],
    ["focus", () => window],
    ["visibilitychange", () => document],
  ] as const)("LIV-01 #612 tries again on %s", async (type, target) => {
    await mount();
    auth.deviceStatus.mockResolvedValue(KNOWN);
    await fire(target(), type);
    expect(auth.restore).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain("Sami");
    expect(retryButton()).toBeUndefined();
  });

  it("LIV-01 #612 tries every 30 s while visible, not while hidden", async () => {
    await mount();
    visibility = "hidden";
    await tick(RETRY_MS * 2);
    await fire(document, "visibilitychange");
    expect(auth.deviceStatus).toHaveBeenCalledTimes(1);
    visibility = "visible";
    await tick(RETRY_MS);
    expect(auth.deviceStatus).toHaveBeenCalledTimes(2);
  });

  it("LIV-01 #612 the message and the button stay while a try runs, and only one runs", async () => {
    await mount();
    auth.deviceStatus.mockReturnValue(new Promise(() => {}));
    await fire(window, "online");
    await fire(window, "focus");
    await tick(RETRY_MS);
    expect(auth.deviceStatus).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain(t.signIn.offline);
    expect(retryButton()).toBeDefined();
  });

  it("LIV-10 #612 the session the retry finds leaves AL01", async () => {
    await mount();
    auth.restore.mockImplementation(async () => {
      session = { driverId: "d1" };
      listeners.forEach((listener) => listener());
      return session;
    });
    await fire(window, "online");
    expect(host.textContent).toBe("elsewhere");
  });

  it("LIV-10 #612 the keypad waits until the retry knows there is no session", async () => {
    await mount();
    let answer = (_: null) => {};
    auth.restore.mockReturnValue(new Promise<null>((resolve) => (answer = resolve)));
    auth.deviceStatus.mockResolvedValue(KNOWN);
    await fire(window, "online");
    expect(host.textContent).toContain(t.signIn.offline);
    expect(host.textContent).not.toContain("Sami");
    await act(async () => answer(null));
    expect(host.textContent).toContain("Sami");
  });

  it("LIV-01 #612 a press says that a try is under way, until it ends", async () => {
    await mount();
    let fail = () => {};
    auth.deviceStatus.mockReturnValue(
      new Promise((_, reject) => (fail = () => reject(new NetworkError()))),
    );
    await act(async () => retryButton()!.click());
    expect(retryButton()).toBeUndefined();
    expect(host.querySelector("button")!.textContent).toBe(t.loading);
    await act(async () => fail());
    expect(retryButton()).toBeDefined();
  });
});
