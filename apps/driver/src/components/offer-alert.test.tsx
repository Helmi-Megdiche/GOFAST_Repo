import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messages } from "@fastgo/i18n";
import { FIXTURE_MISSIONS } from "@/lib/data/fixtures/missions";
import type { Mission, MissionResult, RefuseResult } from "@/lib/data";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const T0 = Date.UTC(2026, 11, 9, 10, 0, 0);
const t = messages.fr.driverApp;

const port = {
  accept: vi.fn<(id: string) => Promise<MissionResult>>(),
  refuse: vi.fn<(id: string, reason: string) => Promise<RefuseResult>>(),
  expireDue: vi.fn<(now: number) => Promise<string[]>>(),
};
const SNAPSHOT = { status: "playing", unlocked: true } as const;
const sound = {
  start: vi.fn(),
  stop: vi.fn(),
  getSnapshot: () => SNAPSHOT,
  subscribe: () => () => undefined,
};
const provider = {
  duty: { onDuty: true, since: null } as { onDuty: boolean; since: string | null } | null,
  offers: [] as Mission[],
  refresh: vi.fn(() => Promise.resolve()),
  /** Server time minus phone time: what the provider learned from the last answer. */
  offsetMs: 0,
  serverNowMs: () => Date.now() + provider.offsetMs,
  noteServerTime: vi.fn(),
  delivery: { mayAct: vi.fn(() => Promise.resolve(true)) },
};

vi.mock("@/lib/data", () => ({ missionPort: () => port }));
vi.mock("@/lib/alert-sound", () => ({ alertSound: () => sound }));
vi.mock("@/components/missions-provider", () => ({ useMissions: () => provider }));

const { OfferAlerts } = await import("./offer-alert");

const base = FIXTURE_MISSIONS[0] as Mission;
const offer = (id: string, offeredAtMs: number, delayMs: number | null = 120_000): Mission => {
  const { driverId: _d, ...rest } = FIXTURE_MISSIONS[0] as Mission & { driverId: string };
  void _d;
  return {
    ...rest,
    id,
    status: "proposed",
    trackingCode: `FG-${id.toUpperCase().padEnd(4, "0").slice(0, 4)}-AAAA`,
    offeredAt: new Date(offeredAtMs).toISOString(),
    // the offer view shows no recipient name: the server holds it back until the mission is accepted
    delivery: { ...rest.delivery, name: null },
    expiresAt: delayMs === null ? null : new Date(offeredAtMs + delayMs).toISOString(),
  };
};
const serverNow = () => new Date(Date.now()).toISOString();
const refusedOk = (id = "a1"): RefuseResult => ({
  ok: true,
  refused: { id, status: "refused" },
  serverNow: serverNow(),
});
const ok = (m: Mission): MissionResult => ({
  ok: true,
  mission: { ...m, status: "accepted" },
  serverNow: serverNow(),
});
const refused = (
  reason: Extract<MissionResult, { ok: false }>["reason"],
): Extract<MissionResult, { ok: false }> => ({
  ok: false,
  reason,
  serverNow: serverNow(),
});

let host: HTMLDivElement;
let root: Root;

async function render() {
  await act(async () => {
    root.render(
      <IntlProvider locale="fr" messages={messages.fr} timeZone="Africa/Tunis">
        <OfferAlerts />
      </IntlProvider>,
    );
  });
}
const dialog = () => host.querySelector("dialog");
const code = () =>
  [...host.querySelectorAll("dialog bdi")].find((el) => el.textContent?.startsWith("FG-"))
    ?.textContent;
const button = (name: string) =>
  [...host.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === name,
  ) as HTMLButtonElement;
async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}
async function typeReason(value: string) {
  const area = host.querySelector("textarea") as HTMLTextAreaElement;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    setter?.call(area, value);
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  vi.setSystemTime(T0);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  for (const fn of [
    port.accept,
    port.refuse,
    port.expireDue,
    sound.start,
    sound.stop,
    provider.refresh,
    provider.noteServerTime,
  ])
    fn.mockReset();
  port.expireDue.mockResolvedValue([]);
  provider.refresh.mockResolvedValue(undefined);
  provider.duty = { onDuty: true, since: null };
  provider.offers = [offer("a1", T0 - 1000)];
  provider.offsetMs = 0;
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
});

describe("AL05 alert component (LIV-03)", () => {
  it("is an alertdialog named by its title, with the countdown from expires_at", async () => {
    await render();
    const d = dialog();
    expect(d?.getAttribute("role")).toBe("alertdialog");
    const title = d?.querySelector("h1");
    expect(d?.getAttribute("aria-labelledby")).toBe(title?.id);
    expect(title?.textContent).toBe(t.alert.title);
    // offered 1 s ago with 120 s: 119 s left
    expect(d?.querySelector('[role="timer"]')?.textContent).toBe("1:59");
  });

  it("LIV-10 accept waits for the queue ahead of it", async () => {
    let release: (v: boolean) => void = () => undefined;
    provider.delivery.mayAct.mockImplementationOnce(() => new Promise((r) => (release = r)));
    port.accept.mockResolvedValue(ok(base));
    await render();
    await click(button(t.alert.accept));
    expect(port.accept).not.toHaveBeenCalled();
    await act(async () => release(true));
    expect(port.accept).toHaveBeenCalledTimes(1);
  });

  it("LIV-10 accept does not go out while a proof waits; the next press tries again", async () => {
    provider.delivery.mayAct.mockResolvedValueOnce(false);
    port.accept.mockResolvedValue(ok(base));
    await render();
    await click(button(t.alert.accept));
    expect(port.accept).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t.offline.proofFirst);
    await click(button(t.alert.accept));
    expect(port.accept).toHaveBeenCalledTimes(1);
  });

  it("LIV-10 a refusal does not go out while a proof waits, and keeps the typed reason", async () => {
    port.refuse.mockResolvedValue(refusedOk());
    await render();
    await click(button(t.alert.refuse));
    await typeReason("Trop loin");
    provider.delivery.mayAct.mockResolvedValueOnce(false);
    await click(button(t.alert.send));
    expect(port.refuse).not.toHaveBeenCalled();
    expect(host.textContent).toContain(t.offline.proofFirst);
    await click(button(t.alert.send));
    expect(port.refuse).toHaveBeenCalledWith("a1", "Trop loin");
  });

  it("LIV-10 a refusal waits for the queue too: the server dates it like any driver action", async () => {
    let release: (v: boolean) => void = () => undefined;
    port.refuse.mockResolvedValue(refusedOk());
    await render();
    await click(button(t.alert.refuse));
    await typeReason("Trop loin");
    provider.delivery.mayAct.mockImplementationOnce(() => new Promise((r) => (release = r)));
    await click(button(t.alert.send));
    expect(port.refuse).not.toHaveBeenCalled();
    await act(async () => release(true));
    expect(port.refuse).toHaveBeenCalledTimes(1);
  });

  it("a double click sends one accept (the answer is not back yet)", async () => {
    let finish: (r: MissionResult) => void = () => undefined;
    port.accept.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    await render();
    const accept = button(t.alert.accept);
    // two clicks in the same tick: React has not re-rendered the disabled button yet, only the in-flight guard can stop the second
    await act(async () => {
      accept.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      accept.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    // and clicks while the answer is awaited
    await click(accept);
    expect(port.accept).toHaveBeenCalledTimes(1);
    await act(async () => finish(ok(base)));
    expect(dialog()).toBeNull();
  });

  it("a storage problem shows the error line and the next click sends the same accept again (the server replays by state)", async () => {
    port.accept.mockResolvedValueOnce(refused("unavailable"));
    port.accept.mockImplementation(() => Promise.resolve(ok(base)));
    await render();
    await click(button(t.alert.accept));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t.genericError);
    expect(dialog()).not.toBeNull();
    await click(button(t.alert.accept));
    expect(port.accept.mock.calls).toEqual([["a1"], ["a1"]]);
    expect(dialog()).toBeNull();
  });

  it("an exception from the port is an error line, not a crash, and the next click retries", async () => {
    port.accept.mockRejectedValueOnce(new Error("boom"));
    port.accept.mockResolvedValue(ok(base));
    await render();
    await click(button(t.alert.accept));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t.genericError);
    await click(button(t.alert.accept));
    expect(dialog()).toBeNull();
  });

  it("refuse: a reason that is too short or only spaces sends nothing and shows the error; a good one is trimmed and sent", async () => {
    port.refuse.mockResolvedValue(refusedOk());
    await render();
    await click(button(t.alert.refuse));
    expect(sound.stop).toHaveBeenCalled();
    for (const bad of ["", "   ", "ab"]) {
      await typeReason(bad);
      await click(button(t.alert.send));
      expect(port.refuse).not.toHaveBeenCalled();
      expect(host.textContent).toContain("Indiquez un motif de 3 à 200 caractères.");
    }
    await typeReason("  Trop loin  ");
    await click(button(t.alert.send));
    expect(port.refuse).toHaveBeenCalledTimes(1);
    expect(port.refuse.mock.calls[0]?.[1]).toBe("Trop loin");
    expect(dialog()).toBeNull();
  });

  it("a refusal after a storage problem sends the reason again, trimmed, and the dialog closes on the answer {id, status}", async () => {
    port.refuse.mockResolvedValueOnce(refused("unavailable"));
    port.refuse.mockResolvedValue(refusedOk());
    await render();
    await click(button(t.alert.refuse));
    await typeReason("  Trop loin ");
    await click(button(t.alert.send));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t.genericError);
    await click(button(t.alert.send));
    expect(port.refuse.mock.calls).toEqual([
      ["a1", "Trop loin"],
      ["a1", "Trop loin"],
    ]);
    expect(dialog()).toBeNull();
  });

  it.each([
    ["expired", t.alert.expiredTitle],
    ["offDuty", t.alert.offDutyTitle],
    ["notOffered", t.alert.goneTitle],
    ["notFound", t.alert.goneTitle],
  ] as const)(
    "a port answer of %s shows its message and OK closes the alert",
    async (reason, title) => {
      port.accept.mockResolvedValue(refused(reason));
      await render();
      await click(button(t.alert.accept));
      expect(dialog()?.querySelector("h1")?.textContent).toBe(title);
      expect(dialog()?.querySelector('[role="timer"]')).toBeNull();
      await click(button(t.alert.ok));
      expect(dialog()).toBeNull();
    },
  );

  it("at 0 it says expired, asks the port to expire the mission, stops the sound, and never accepts", async () => {
    await render();
    expect(sound.start).toHaveBeenCalledTimes(1);
    await act(async () => {
      vi.setSystemTime(T0 + 118_000);
      vi.advanceTimersByTime(250);
    });
    expect(dialog()?.querySelector("h1")?.textContent).toBe(t.alert.title);
    await act(async () => {
      vi.setSystemTime(T0 - 1000 + 120_000);
      vi.advanceTimersByTime(250);
    });
    expect(dialog()?.querySelector("h1")?.textContent).toBe(t.alert.expiredTitle);
    expect(port.expireDue).toHaveBeenCalled();
    expect(provider.refresh).toHaveBeenCalled();
    expect(sound.stop).toHaveBeenCalled();
    expect(port.accept).not.toHaveBeenCalled();
    await click(button(t.alert.ok));
    expect(dialog()).toBeNull();
  });

  it("going off duty closes the alert without calling the port (RV-33)", async () => {
    await render();
    expect(dialog()).not.toBeNull();
    provider.duty = { onDuty: false, since: null };
    provider.offers = [];
    await render();
    expect(dialog()).toBeNull();
    expect(port.accept).not.toHaveBeenCalled();
    expect(port.refuse).not.toHaveBeenCalled();
    expect(sound.stop).toHaveBeenCalled();
  });

  it("an offer closed by going off duty is offered again when the driver is on duty before it expires (S1)", async () => {
    const same = provider.offers;
    await render();
    provider.duty = { onDuty: false, since: null };
    provider.offers = [];
    await render();
    expect(dialog()).toBeNull();
    provider.duty = { onDuty: true, since: null };
    provider.offers = same;
    await render();
    expect(dialog()).not.toBeNull();
    expect(code()).toBe("FG-A100-AAAA");
  });

  it("an offer whose expiry view was read is not shown again (S1)", async () => {
    port.accept.mockResolvedValue(refused("expired"));
    await render();
    await click(button(t.alert.accept));
    await click(button(t.alert.ok));
    await render();
    expect(dialog()).toBeNull();
  });

  it.each([
    ["a phone 40 s fast", -40_000, "2:39"],
    ["a phone 40 s slow", +40_000, "1:19"],
  ] as const)(
    "the countdown shows the server's remaining time with %s (S2)",
    async (_name, offset, shownTime) => {
      provider.offsetMs = offset;
      await render();
      expect(dialog()?.querySelector('[role="timer"]')?.textContent).toBe(shownTime);
    },
  );

  it("the expiry is read on the server time, not the phone time (S2)", async () => {
    // expires_at is T0 + 119 s. The phone says 118 s (1 s left) but the server is 5 s ahead of it: expired.
    provider.offsetMs = 5000;
    await render();
    await act(async () => {
      vi.setSystemTime(T0 + 118_000);
      vi.advanceTimersByTime(250);
    });
    expect(dialog()?.querySelector("h1")?.textContent).toBe(t.alert.expiredTitle);
    const asked = port.expireDue.mock.calls.at(-1)?.[0] ?? 0;
    expect(asked).toBeGreaterThanOrEqual(T0 + 119_000);
  });

  it("the server time of an answer is kept for the countdown (S2)", async () => {
    port.accept.mockResolvedValue(ok(base));
    await render();
    await click(button(t.alert.accept));
    expect(provider.noteServerTime).toHaveBeenCalledWith(new Date(T0).toISOString());
  });

  it("the offer view is described by the offer body, and the express offer has the bolt (S5, M2)", async () => {
    await render();
    const d = dialog();
    const describedBy = d?.getAttribute("aria-describedby") ?? "";
    expect(describedBy).not.toBe("");
    const target = d?.ownerDocument.getElementById(describedBy);
    expect(target?.textContent).toContain((FIXTURE_MISSIONS[0] as Mission).pickup.name ?? "");
    expect(d?.querySelector("section svg")).not.toBeNull();
  });

  it("the character count and the length rule are LTR islands (M3)", async () => {
    await render();
    await click(button(t.alert.refuse));
    const islands = () =>
      [...host.querySelectorAll('dialog bdi[dir="ltr"]')].map((el) => el.textContent);
    expect(islands()).toContain("0 / 200");
    await click(button(t.alert.send));
    expect(islands()).toEqual(expect.arrayContaining(["3", "200"]));
  });

  it("an offer that is not express has no bolt icon (M2)", async () => {
    provider.offers = [{ ...offer("n1", T0 - 1000), offer: "standard" }];
    await render();
    expect(dialog()?.querySelector("section svg")).toBeNull();
  });

  it("an offer the port stopped listing (answered elsewhere) closes the alert too", async () => {
    await render();
    provider.offers = [];
    await render();
    expect(dialog()).toBeNull();
  });

  it("two offers: one dialog, the oldest first; the next opens after the first is answered", async () => {
    provider.offers = [offer("old1", T0 - 5000), offer("new2", T0 - 1000)];
    port.accept.mockImplementation((id) => Promise.resolve(ok({ ...base, id })));
    await render();
    expect(host.querySelectorAll("dialog")).toHaveLength(1);
    expect(code()).toBe("FG-OLD1-AAAA");
    await click(button(t.alert.accept));
    // the provider has not read the port again yet: the answered offer must not come back
    expect(host.querySelectorAll("dialog")).toHaveLength(1);
    expect(code()).toBe("FG-NEW2-AAAA");
    expect(port.accept.mock.calls.map((c) => c[0])).toEqual(["old1"]);
  });

  it("no alert while there is no offer, and no empty named dialog is left behind (RV-42)", async () => {
    provider.offers = [];
    await render();
    expect(host.querySelectorAll('dialog, [role="alertdialog"]')).toHaveLength(0);
  });

  it("the offer shows no recipient name when the delivery name is null, and no placeholder word either", async () => {
    await render();
    const text = dialog()?.textContent ?? "";
    expect(text).toContain("Boutique Yasmine");
    expect(text).not.toContain("Amel B.");
    expect(text).not.toMatch(/null|undefined/);
    // the delivery stop is its label and its address only: no empty element where the name would be
    const lis = dialog()?.querySelectorAll("section ul > li") ?? [];
    expect(lis[0]?.querySelectorAll("span")).toHaveLength(3);
    // label, address and the landmark note: no element for the name
    expect(lis[1]?.querySelectorAll("span")).toHaveLength(3);
    expect(lis[1]?.querySelector(".font-display")).toBeNull();
  });

  describe("an offer with expires_at null (no delay set)", () => {
    beforeEach(() => {
      provider.offers = [offer("n0", T0 - 1000, null)];
    });

    it("shows no countdown and no progress bar, but still Accepter and Refuser", async () => {
      await render();
      expect(dialog()?.querySelector('[role="timer"]')).toBeNull();
      expect(dialog()?.querySelector(".bg-navy-deep")).toBeNull();
      expect(button(t.alert.accept)).toBeDefined();
      expect(button(t.alert.refuse)).toBeDefined();
    });

    it("stays open and answerable however late it is: no expiry view, the port is never asked to expire it", async () => {
      await render();
      await act(async () => {
        vi.setSystemTime(T0 + 10 * 86_400_000);
        vi.advanceTimersByTime(1000);
      });
      expect(dialog()?.querySelector("h1")?.textContent).toBe(t.alert.title);
      expect(port.expireDue).not.toHaveBeenCalled();
      port.accept.mockResolvedValue(ok(base));
      await click(button(t.alert.accept));
      expect(port.accept).toHaveBeenCalledWith("n0");
      expect(dialog()).toBeNull();
    });

    it("going off duty or the port no longer listing it still closes it", async () => {
      await render();
      provider.offers = [];
      await render();
      expect(dialog()).toBeNull();
    });
  });

  it("Escape does not dismiss the alert", async () => {
    await render();
    const event = new Event("cancel", { cancelable: true });
    dialog()?.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  });
});
