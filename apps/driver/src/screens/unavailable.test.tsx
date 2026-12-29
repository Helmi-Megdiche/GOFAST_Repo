import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Link, MemoryRouter, Route, Routes } from "react-router";
import { IntlProvider } from "use-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { messages } from "@fastgo/i18n";
import { clearSaved, wasSaved } from "@/lib/planning-saved";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DRIVER = "driver-test";
const planning = {
  days: [
    { day: "2026-12-24", state: "unplanned", shift: null, unavailable: false, rounds: [] },
    { day: "2026-12-25", state: "unplanned", shift: null, unavailable: false, rounds: [] },
  ],
};
const activity = { planning: vi.fn(), setUnavailableDays: vi.fn() };
vi.mock("@/lib/data", () => ({ activityPort: () => activity }));
vi.mock("@/components/require-session", () => ({ useSession: () => ({ driverId: DRIVER }) }));

const { UnavailableScreen } = await import("./unavailable");
const { PlanningScreen } = await import("./planning");
const t = messages.fr.driverApp.unavailable;

let root: Root;
let host: HTMLElement;

async function open() {
  activity.planning.mockResolvedValue({ ok: true, value: planning });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root.render(
      <IntlProvider locale="fr" messages={messages.fr}>
        <MemoryRouter initialEntries={["/fr/planning/indisponibilite"]}>
          <Link to="/fr/historique" id="leave" />
          <Link to="/fr/reel" id="planning" />
          <Routes>
            <Route path="/fr/planning/indisponibilite" element={<UnavailableScreen />} />
            <Route path="/fr/planning" element={<p>planning</p>} />
            <Route path="/fr/reel" element={<PlanningScreen />} />
            <Route path="*" element={<p>elsewhere</p>} />
          </Routes>
        </MemoryRouter>
      </IntlProvider>,
    ),
  );
  await act(async () => {});
}
/** Presses Save; the answer comes when the returned function is called. */
async function save() {
  let answer!: (value: unknown) => void;
  activity.setUnavailableDays.mockReturnValue(new Promise((done) => (answer = done)));
  await act(async () => host.querySelector<HTMLButtonElement>("button[type=submit]")!.click());
  return (value: unknown) => act(async () => answer(value));
}

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  clearSaved();
});

describe("LIV-11 the unavailable days", () => {
  it("LIV-11 a saved answer goes back to the planning, which says so", async () => {
    await open();
    const answer = await save();
    await answer({ ok: true, value: planning });
    expect(host.textContent).toBe("planning");
    expect(wasSaved(DRIVER)).toBe(true);
  });

  it("LIV-11 an answer that comes after the screen was left moves nobody and says nothing", async () => {
    await open();
    const answer = await save();
    await act(async () => host.querySelector<HTMLElement>("#leave")!.click());
    expect(host.textContent).toBe("elsewhere");
    await answer({ ok: true, value: planning });
    expect(host.textContent).toBe("elsewhere");
    expect(wasSaved(DRIVER)).toBe(false);
  });

  it("LIV-11 the arrow waits for the answer; a planning opened by the phone's Back reads after it", async () => {
    await open();
    const back = () => host.querySelector<HTMLElement>("a[aria-label]")!;
    const answer = await save();
    expect(back().getAttribute("aria-disabled")).toBe("true");
    await act(async () => back().click());
    expect(host.querySelector("button[type=submit]")).not.toBeNull();

    activity.planning.mockClear();
    await act(async () => host.querySelector<HTMLElement>("#planning")!.click());
    expect(activity.planning).not.toHaveBeenCalled();
    await answer({ ok: false, reason: "offline" });
    expect(activity.planning).toHaveBeenCalledTimes(1);
  });

  it("LIV-11 a lost answer never says that nothing was saved: the days may be", async () => {
    await open();
    const answer = await save();
    await answer({ ok: false, reason: "offline" });
    expect(host.querySelector("[role=alert]")?.textContent).toBe(t.offline);
    expect(t.offline).toContain("peut-être pas");
    expect(host.querySelector<HTMLButtonElement>("button[type=submit]")!.disabled).toBe(false);
  });
});
