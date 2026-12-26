import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messages } from "@fastgo/i18n";

// AL20: the call row, the PIN change and the help screen.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = messages.fr.driverApp;

let session: { driverId: string; firstName: string; managerPhone: string | null } | null;
const auth = {
  changePin: vi.fn(),
  signOut: vi.fn(),
  currentSession: () => session,
  subscribe: () => () => {},
};
vi.mock("@/lib/data", () => ({
  driverAuthPort: () => auth,
  activityPort: () => ({ vehicle: async () => ({ ok: false, reason: "offline" }) }),
}));

const { ProfileScreen } = await import("./profile");
const { ChangePinScreen } = await import("./change-pin");
const { HelpScreen } = await import("./help");
const { RequireSession } = await import("@/components/require-session");

let root: Root;
let host: HTMLElement;
const seen = vi.fn<(state: unknown) => void>();

function Where() {
  const location = useLocation();
  seen(location.state);
  return <p data-testid="path">{location.pathname}</p>;
}

async function mount(path: string) {
  await act(async () =>
    root.render(
      <IntlProvider locale="fr" messages={messages.fr}>
        <MemoryRouter initialEntries={[path]}>
          <Where />
          <Routes>
            <Route path="/:locale" element={<RequireSession />}>
              <Route path="profil" element={<ProfileScreen />} />
              <Route path="profil/code-pin" element={<ChangePinScreen />} />
              <Route path="profil/aide" element={<HelpScreen />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </IntlProvider>,
    ),
  );
}

const path = () => host.querySelector('[data-testid="path"]')!.textContent;
const heading = () => host.querySelector("h1")!;
const button = (name: string) =>
  [...host.querySelectorAll("button")].find(
    (b) => (b.getAttribute("aria-label") ?? b.textContent) === name,
  )!;
const click = (element: Element) => act(async () => void (element as HTMLElement).click());
async function type(pin: string) {
  for (const digit of pin) await click(button(digit));
}
const alerts = () => [...host.querySelectorAll('[role="alert"]')].map((a) => a.textContent);
const online = (value: boolean) =>
  Object.defineProperty(navigator, "onLine", { configurable: true, get: () => value });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-09T10:00:00Z"));
  vi.resetAllMocks();
  online(true);
  session = { driverId: "d1", firstName: "Sami", managerPhone: "+21620000000" };
  auth.changePin.mockResolvedValue({ ok: true });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
});

describe("AL20 profile rows", () => {
  it("the call row dials the manager, with the number under the title", async () => {
    await mount("/fr/profil");
    const call = host.querySelector<HTMLAnchorElement>('a[href^="tel:"]')!;
    expect(call.getAttribute("href")).toBe("tel:+21620000000");
    expect(call.textContent).toContain(t.profile.callManager);
    expect(call.querySelector('[dir="ltr"]')!.textContent).toBe("+216 20 000 000");
  });

  it("no number: no call row", async () => {
    session!.managerPhone = null;
    await mount("/fr/profil");
    expect(host.querySelector('a[href^="tel:"]')).toBeNull();
    expect(host.textContent).not.toContain(t.profile.callManager);
  });

  it("keeps the order of the mockup", async () => {
    await mount("/fr/profil");
    const rows = [...host.querySelectorAll("li > a, li > button")].map(
      (row) => row.getAttribute("href") ?? row.textContent,
    );
    expect(rows.filter((r) => r !== "/fr/dev")).toEqual([
      "tel:+21620000000",
      "/fr/apparence",
      "/fr/langue",
      "/fr/autorisations",
      "/fr/profil/code-pin",
      "/fr/profil/aide",
      t.profile.signOut,
    ]);
  });
});

describe("AL20 change my PIN", () => {
  async function fill(current = "2468", next = "9753", again = next) {
    await type(current);
    await type(next);
    await type(again);
  }

  it("three steps with the heading focused, then one change and the notice on the profile", async () => {
    await mount("/fr/profil/code-pin");
    for (const [title, step, pin] of [
      [t.changePin.current, "1", "2468"],
      [t.changePin.next, "2", "9753"],
      [t.changePin.confirm, "3", "9753"],
    ] as const) {
      expect(heading().textContent).toBe(title);
      expect(document.activeElement).toBe(heading());
      expect(host.textContent).toContain(t.changePin.step.replace("{step}", step));
      expect(auth.changePin).not.toHaveBeenCalled();
      await type(pin);
    }
    expect(auth.changePin.mock.calls).toEqual([[{ current: "2468", next: "9753" }]]);
    expect(path()).toBe("/fr/profil");
    const notices = [...host.querySelectorAll('[role="status"]')].map((n) => n.textContent);
    expect(notices).toContain(t.profile.pinChanged);
    // The notice leaves the history, so a reload does not show it again.
    expect(seen).toHaveBeenLastCalledWith(null);
  });

  it("the back arrow goes back one step, from the first to the profile", async () => {
    await mount("/fr/profil/code-pin");
    await type("2468");
    await type("9753");
    const back = () => button(t.firstLaunch.back);
    await click(back());
    expect(heading().textContent).toBe(t.changePin.next);
    await click(back());
    expect(heading().textContent).toBe(t.changePin.current);
    await click(back());
    expect(path()).toBe("/fr/profil");
    expect(auth.changePin).not.toHaveBeenCalled();
  });

  it("new equal to the current one: said at once, nothing sent", async () => {
    await mount("/fr/profil/code-pin");
    await type("2468");
    await type("2468");
    expect(alerts()).toEqual([t.changePin.same]);
    expect(heading().textContent).toBe(t.changePin.next);
    expect(auth.changePin).not.toHaveBeenCalled();
  });

  it("typed twice differently: back to the new PIN", async () => {
    await mount("/fr/profil/code-pin");
    await fill("2468", "9753", "9754");
    expect(alerts()).toEqual([t.changePin.mismatch]);
    expect(heading().textContent).toBe(t.changePin.next);
    expect(auth.changePin).not.toHaveBeenCalled();
  });

  it.each([
    ["wrong", t.changePin.wrong],
    ["unknown", t.changePin.unknown],
    ["unavailable", t.genericError],
    ["busy", t.genericError],
    ["badFormat", t.genericError],
  ])("%s: the message, back to the first step", async (reason, message) => {
    auth.changePin.mockResolvedValue({ ok: false, reason });
    await mount("/fr/profil/code-pin");
    await fill();
    expect(alerts()).toEqual([message]);
    expect(heading().textContent).toBe(t.changePin.current);
    expect(path()).toBe("/fr/profil/code-pin");
    // The new PIN is forgotten: it is asked for again.
    await type("2468");
    expect(heading().textContent).toBe(t.changePin.next);
    expect(auth.changePin).toHaveBeenCalledTimes(1);
  });

  it("locked: the time, and the keypad closed until then", async () => {
    auth.changePin.mockResolvedValue({
      ok: false,
      reason: "locked",
      lockedUntil: Date.now() + 900_000,
    });
    await mount("/fr/profil/code-pin");
    await fill();
    expect(alerts()[0]).toMatch(/11\s*h\s*15|11:15/);
    expect(button("1").disabled).toBe(true);
    await act(async () => void (await vi.advanceTimersByTimeAsync(900_000)));
    expect(button("1").disabled).toBe(false);
    expect(alerts()).toEqual([]);
  });

  it("no network: said, nothing sent", async () => {
    await mount("/fr/profil/code-pin");
    online(false);
    await fill();
    expect(alerts()).toEqual([t.changePin.offline]);
    expect(auth.changePin).not.toHaveBeenCalled();
  });

  it("while it runs, the keypad and the arrow are off and it is sent once", async () => {
    let answer: (value: unknown) => void = () => {};
    auth.changePin.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await mount("/fr/profil/code-pin");
    await fill();
    expect(button("1").disabled).toBe(true);
    expect(button(t.firstLaunch.back).disabled).toBe(true);
    await click(button(t.signIn.submit));
    for (const key of ["1", "Enter", "Backspace", "Enter"])
      await act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key })));
    expect(auth.changePin).toHaveBeenCalledTimes(1);
    await act(async () => answer({ ok: true }));
    expect(path()).toBe("/fr/profil");
  });
});

describe("AL20 help", () => {
  it("seven closed sections, a way back and the call", async () => {
    await mount("/fr/profil/aide");
    expect(heading().textContent).toBe(t.help.title);
    const sections = [...host.querySelectorAll("details")];
    expect(sections.map((d) => d.open)).toEqual(Array(7).fill(false));
    expect(sections[0]!.querySelector("summary")!.textContent).toBe(t.help.noMission.question);
    expect(sections[6]!.textContent).toContain(t.help.lost.answer);
    expect(host.querySelector(`a[aria-label="${t.help.back}"]`)!.getAttribute("href")).toBe(
      "/fr/profil",
    );
    expect(host.querySelector('a[href="tel:+21620000000"]')!.textContent).toContain(
      t.profile.callManager,
    );
  });

  it("no number: no call button", async () => {
    session!.managerPhone = null;
    await mount("/fr/profil/aide");
    expect(host.querySelector('a[href^="tel:"]')).toBeNull();
  });
});
