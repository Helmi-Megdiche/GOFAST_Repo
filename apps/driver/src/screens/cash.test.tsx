import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messages } from "@fastgo/i18n";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = messages.fr.driverApp;
const cash = {
  sessions: vi.fn(),
  settledUnanswered: vi.fn(),
  session: vi.fn(),
  declare: vi.fn(),
  confirm: vi.fn(),
  enterMissionCash: vi.fn(),
};
const delivery = {
  finished: vi.fn(),
  queueCash: vi.fn(),
  noCash: vi.fn(),
  items: [] as unknown[],
  sending: false,
  retry: vi.fn(),
};
vi.mock("@/lib/data", () => ({
  cashPort: () => cash,
  MISSION_CASH_REASONS: ["paidLess", "paidMore", "noChange", "other"],
}));
vi.mock("@/components/missions-provider", () => ({
  useMissions: () => ({ delivery, duty: { onDuty: true, since: null } }),
}));

const { CashEntryScreen, afterCash } = await import("./cash-entry");
const { CashScreen } = await import("./cash");
const { HandoverScreen } = await import("./handover");

let root: Root;
let host: HTMLElement;

async function render(
  path: string,
  pattern: string,
  element: React.ReactNode,
  elsewhere: React.ReactNode = <p>elsewhere</p>,
) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root.render(
      <IntlProvider locale="fr" messages={messages.fr}>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path={pattern} element={element} />
            <Route path="*" element={elsewhere} />
          </Routes>
        </MemoryRouter>
      </IntlProvider>,
    ),
  );
  await act(async () => {});
}
const type = async (
  el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
  value: string,
) => {
  const proto = Object.getPrototypeOf(el) as object;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
    el.dispatchEvent(
      new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }),
    );
  });
};
const button = (name: string) =>
  [...host.querySelectorAll("button")].find((b) => b.textContent?.includes(name))!;
const click = (el: Element) =>
  act(async () => el.dispatchEvent(new MouseEvent("click", { bubbles: true })));

const ceiling = (state: string, held = 0) => ({
  heldMillimes: held,
  ceilingMillimes: 500_000,
  state,
});
const session = (over: Record<string, unknown> = {}) => ({
  id: "s1",
  status: "open",
  openedAt: "2026-12-16T09:00:00.000Z",
  handoverDueAt: "2026-12-17T17:00:00.000Z",
  late: false,
  expected: { total: 48_500, b2b: 0, b2c: 48_500, cod: 0, freight: 48_500 },
  ceilings: { b2b: ceiling("ok"), b2c: ceiling("ok", 48_500) },
  declaredMillimes: null,
  countedMillimes: null,
  countedBy: null,
  countReason: null,
  gapMillimes: null,
  driverConfirmedAt: null,
  driverAnswerDueAt: null,
  settledWithoutDriver: false,
  receipts: [],
  entries: [
    {
      id: "e1",
      missionId: "m1",
      trackingCode: "FG-X",
      parcelId: null,
      segment: "b2c",
      kind: "freight",
      expectedMillimes: 48_500,
      collectedMillimes: 48_500,
      reason: null,
      collectedAt: "2026-12-16T09:00:00.000Z",
    },
  ],
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  delivery.items = [];
  delivery.retry.mockResolvedValue(undefined);
  cash.sessions.mockResolvedValue([]);
  cash.settledUnanswered.mockResolvedValue([]);
  cash.session.mockResolvedValue(null);
  delivery.finished.mockReturnValue({
    trackingCode: "FG-X",
    at: "2026-12-16T09:00:00.000Z",
    cashMillimes: 48_500,
    kind: "delivery",
    cashEntered: false,
  });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("T27 LIV-08 AL12 cash entry", () => {
  const open = () =>
    render("/fr/missions/m1/especes", "/:locale/missions/:id/especes", <CashEntryScreen />);

  it("T27 'J'ai reçu ce montant' queues null, the expected amount is shown", async () => {
    await open();
    expect(host.textContent).toContain("48,500");
    await click(button(t.cashEntry.asExpected));
    expect(delivery.queueCash).toHaveBeenCalledWith({
      missionId: "m1",
      trackingCode: "FG-X",
      collectedMillimes: null,
      expectedMillimes: 48_500,
    });
  });

  describe("a parcel failed: the amount is what the server recorded", () => {
    const entry = (missionId: string, expectedMillimes: number, id: string) => ({
      ...session().entries[0]!,
      id,
      missionId,
      expectedMillimes,
      collectedMillimes: expectedMillimes,
    });
    const recorded = () => {
      cash.sessions.mockResolvedValue([session()]);
      cash.session.mockResolvedValue(
        session({
          entries: [entry("m1", 12_000, "e1"), entry("m1", 30_000, "e2"), entry("m2", 9_000, "e3")],
        }),
      );
    };
    const failed = (which: "some" | "last" | null = "last") =>
      delivery.finished.mockReturnValue({
        trackingCode: "FG-X",
        at: "2026-12-16T09:00:00.000Z",
        cashMillimes: 62_000,
        kind: "delivery",
        cashEntered: false,
        ...(which === null ? {} : { failed: which }),
      });
    const expected = () => host.querySelector("[data-testid=expected]");
    const noForm = () => {
      expect(expected()).toBeNull();
      expect(host.querySelector("form")).toBeNull();
      expect(button(t.cashEntry.asExpected)).toBeUndefined();
    };

    it("T27 LIV-08 the sum of this mission's entries is shown and queued", async () => {
      failed();
      recorded();
      await open();
      expect(expected()?.textContent).toContain("42,000");
      expect(host.textContent).not.toContain("62,000");
      expect(host.textContent).toContain(t.cashEntry.partialNote);
      await click(button(t.cashEntry.asExpected));
      expect(delivery.queueCash).toHaveBeenCalledWith({
        missionId: "m1",
        trackingCode: "FG-X",
        collectedMillimes: null,
        expectedMillimes: 42_000,
      });
    });

    it("T27 LIV-08 the same amount typed is 'received'; another one carries the sum", async () => {
      failed();
      recorded();
      await open();
      await type(host.querySelector("input")!, "40");
      await type(host.querySelector("select")!, "paidLess");
      await click(button(t.cashEntry.submitDifferent));
      expect(delivery.queueCash).toHaveBeenCalledWith({
        missionId: "m1",
        trackingCode: "FG-X",
        collectedMillimes: 40_000,
        expectedMillimes: 42_000,
        reason: "paidLess",
      });
    });

    it("LIV-08 #490 a failure this tab does not know of: the server's sum still wins", async () => {
      failed(null);
      recorded();
      await open();
      expect(expected()?.textContent).toContain("42,000");
      expect(host.textContent).toContain(t.cashEntry.partialNote);
    });

    it("LIV-10 while an action of the mission waits: no amount, no read, nothing given up", async () => {
      failed("some");
      delivery.items = [{ kind: "failure", missionId: "m1" }];
      await open();
      noForm();
      expect(host.textContent).toContain(t.cashEntry.partialWaiting);
      expect(cash.session).not.toHaveBeenCalled();
      expect(delivery.noCash).not.toHaveBeenCalled();
      await click(button(t.offline.retry));
      expect(delivery.retry).toHaveBeenCalled();
      expect(host.querySelector('a[href="/fr/missions"]')?.textContent).toBe(t.offline.back);
    });

    it("LIV-10 RV-28 a failed read gives no amount; retry reads again", async () => {
      failed();
      cash.sessions.mockRejectedValue(new Error("down"));
      await open();
      noForm();
      expect(host.textContent).toContain(t.cashEntry.partialWaiting);
      expect(delivery.noCash).not.toHaveBeenCalled();
      recorded();
      await click(button(t.offline.retry));
      expect(expected()?.textContent).toContain("42,000");
    });

    it("LIV-10 offline then online: the amount appears by itself", async () => {
      failed();
      cash.sessions.mockRejectedValue(new Error("offline"));
      await open();
      noForm();
      recorded();
      await act(async () => void window.dispatchEvent(new Event("online")));
      expect(expected()?.textContent).toContain("42,000");
    });

    it("LIV-08 no entry of this mission in the open session: nothing to ask", async () => {
      failed();
      cash.sessions.mockResolvedValue([session()]);
      cash.session.mockResolvedValue(session({ entries: [entry("m2", 9_000, "e3")] }));
      await open();
      noForm();
      expect(delivery.noCash).toHaveBeenCalledWith("m1");
    });

    it("LIV-08 after the failure of the last parcel: the list, with the line of the failure", async () => {
      expect(afterCash("fr", "m1", "delivery", undefined, "last")).toEqual({
        to: "/fr/missions",
        state: { notice: "deliveryFailed" },
      });
      expect(afterCash("fr", "m1", "delivery", undefined, "some").to).toBe(
        "/fr/missions/m1/termine",
      );
    });
  });

  it("R304 D8 a pickup whose delivery is not offered ends on the warning, not on the success line", async () => {
    delivery.finished.mockReturnValue({
      trackingCode: "FG-X",
      at: "2026-12-16T09:00:00.000Z",
      cashMillimes: 48_500,
      kind: "pickup",
      cashEntered: false,
      deliveryOffered: false,
    });
    expect(afterCash("fr", "m1", "pickup", false).state).toEqual({ notice: "pickedUpKeep" });
    expect(afterCash("fr", "m1", "pickup").state).toEqual({ notice: "pickedUp" });
    let state: unknown;
    function Probe() {
      state = useLocation().state;
      return null;
    }
    await render(
      "/fr/missions/m1/especes",
      "/:locale/missions/:id/especes",
      <CashEntryScreen />,
      <Probe />,
    );
    await click(button(t.cashEntry.asExpected));
    expect(state).toEqual({ notice: "pickedUpKeep" });
  });

  it("LIV-10 a pickup still kept on the phone ends on the line that says so, not on 'recorded'", async () => {
    delivery.items = [{ kind: "pickup", missionId: "m1" }];
    delivery.finished.mockReturnValue({
      trackingCode: "FG-X",
      at: "2026-12-16T09:00:00.000Z",
      cashMillimes: 48_500,
      kind: "pickup",
      cashEntered: false,
    });
    let state: unknown;
    function Probe() {
      state = useLocation().state;
      return null;
    }
    await render(
      "/fr/missions/m1/especes",
      "/:locale/missions/:id/especes",
      <CashEntryScreen />,
      <Probe />,
    );
    await click(button(t.cashEntry.asExpected));
    expect(state).toEqual({ notice: "pickedUpKept" });
  });

  it("LIV-10 the entry shows as made before the way out is taken: the line is still the kept one", async () => {
    delivery.items = [{ kind: "pickup", missionId: "m1" }];
    delivery.finished.mockReturnValue({
      trackingCode: "FG-X",
      at: "2026-12-16T09:00:00.000Z",
      cashMillimes: 48_500,
      kind: "pickup",
      cashEntered: true,
    });
    let state: unknown;
    function Probe() {
      state = useLocation().state;
      return null;
    }
    await render(
      "/fr/missions/m1/especes",
      "/:locale/missions/:id/especes",
      <CashEntryScreen />,
      <Probe />,
    );
    expect(state).toEqual({ notice: "pickedUpKept" });
  });

  it.each([
    ["delivery", t.cashEntry.recipientSees, t.cashEntry.senderSees],
    ["pickup", t.cashEntry.senderSees, t.cashEntry.recipientSees],
  ])("LIV-08 a %s says who will see the amount as a receipt", async (kind, shown, hidden) => {
    delivery.finished.mockReturnValue({
      trackingCode: "FG-X",
      at: "2026-12-16T09:00:00.000Z",
      cashMillimes: 48_500,
      kind,
    });
    await render("/fr/missions/m1/especes", "/:locale/missions/:id/especes", <CashEntryScreen />);
    expect(host.textContent).toContain(shown);
    expect(host.textContent).not.toContain(hidden);
  });

  it("T27 a different amount needs an amount and a reason, and nothing is queued before", async () => {
    await open();
    await click(button(t.cashEntry.submitDifferent));
    expect(host.textContent).toContain(t.cashEntry.amountMissing);
    expect(host.textContent).toContain(t.cashEntry.reasonMissing);
    await type(host.querySelector("input")!, "40,5555");
    await click(button(t.cashEntry.submitDifferent));
    expect(host.textContent).toContain(t.cashEntry.amountInvalid);
    expect(delivery.queueCash).not.toHaveBeenCalled();
  });

  it("T27 the amount goes to millimes with the shared parser, the reason with it; other needs a comment", async () => {
    await open();
    await type(host.querySelector("input")!, "40,500");
    await type(host.querySelector("select")!, "other");
    await click(button(t.cashEntry.submitDifferent));
    expect(host.textContent).toContain(t.cashEntry.noteMissing);
    await type(host.querySelector("textarea")!, " pas de monnaie ");
    await click(button(t.cashEntry.submitDifferent));
    expect(delivery.queueCash).toHaveBeenCalledWith({
      missionId: "m1",
      trackingCode: "FG-X",
      collectedMillimes: 40_500,
      expectedMillimes: 48_500,
      reason: "other",
      reasonNote: "pas de monnaie",
    });
  });

  it("T27 typing the expected amount is the same as 'received': null, no reason", async () => {
    await open();
    await type(host.querySelector("input")!, "48,500");
    await type(host.querySelector("select")!, "paidLess");
    await click(button(t.cashEntry.submitDifferent));
    expect(delivery.queueCash.mock.calls[0]?.[0]).toMatchObject({ collectedMillimes: null });
  });

  it("T27 'Votre caisse passera à' uses what the caisse holds (collected), not the expected total, and follows the typed amount", async () => {
    await open();
    expect(host.textContent).not.toContain("Votre caisse passera");
    act(() => root.unmount());
    host.remove();
    // Expected 60 000 but held 48 500 (this mission's own line is 48 500): typing 40 000 leaves 40 000.
    cash.sessions.mockResolvedValue([session()]);
    cash.session.mockResolvedValue(session({ expected: { total: 60_000 } }));
    await open();
    expect(host.textContent).toContain("Votre caisse passera à");
    expect(host.textContent).toContain("48,500");
    expect(host.textContent).not.toContain("60,000");
    await type(host.querySelector("input")!, "40,000");
    expect(host.textContent).toContain("40,000");
    expect(host.textContent).not.toContain("51,500");
  });

  it("T27 the held total without ceilings is the sum of the collected lines; other missions' lines stay in it", async () => {
    const other = { ...session().entries[0], id: "e2", missionId: "m2", collectedMillimes: 10_000 };
    const s = session({ ceilings: null });
    cash.sessions.mockResolvedValue([s]);
    cash.session.mockResolvedValue({ ...s, entries: [...s.entries, other] });
    await open();
    await type(host.querySelector("input")!, "40,000");
    expect(host.textContent).toContain("50,000");
  });

  it("T27 an amount of 0 is refused client-side with its own message, nothing is queued", async () => {
    await open();
    await type(host.querySelector("input")!, "0");
    await type(host.querySelector("select")!, "paidLess");
    await click(button(t.cashEntry.submitDifferent));
    expect(host.textContent).toContain(t.cashEntry.amountZero);
    expect(delivery.queueCash).not.toHaveBeenCalled();
    await type(host.querySelector("input")!, "0,001");
    await click(button(t.cashEntry.submitDifferent));
    expect(delivery.queueCash).toHaveBeenCalledWith(
      expect.objectContaining({ collectedMillimes: 1 }),
    );
  });

  it("T27 nothing to enter after the entry: the flow goes on", async () => {
    delivery.finished.mockReturnValue({
      trackingCode: "FG-X",
      at: "x",
      cashMillimes: 48_500,
      kind: "delivery",
      cashEntered: true,
    });
    await open();
    expect(host.textContent).toBe("elsewhere");
  });
});

describe("T45 R701 LIV-09 AL16 caisse", () => {
  const show = async (s: unknown, pending: unknown[] = []) => {
    cash.sessions.mockResolvedValue([s, ...pending].filter(Boolean));
    cash.session.mockResolvedValue(s);
    await render("/fr/caisse", "/:locale/caisse", <CashScreen />);
  };

  it("LIV-09 empty state when there is no session", async () => {
    await show(null);
    expect(host.textContent).toContain(t.cash.emptyTitle);
  });

  it("LIV-09 total, split, entry, due time and the handover link", async () => {
    await show(session());
    expect(host.querySelector('[data-testid="cash-total"]')?.textContent).toContain("48,500");
    expect(host.textContent).toContain("FG-X");
    expect(host.textContent).toContain("À remettre avant le");
    expect(host.querySelector('a[href="/fr/caisse/remise/s1"]')).not.toBeNull();
    expect(host.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("9");
  });

  it.each(["closed", "escalated"])(
    "R702 GH-466 a gap settled without them (%s) and every count to answer are linked from the caisse",
    async (status) => {
      cash.settledUnanswered.mockResolvedValue([
        session({
          id: "s9",
          status,
          settledWithoutDriver: true,
          countedAt: "2026-12-16T16:00:00.000Z",
        }),
      ]);
      await show(session(), [
        session({ id: "s2", status: "declared", declaredMillimes: 48_500 }),
        session({ id: "s3", status: "counted" }),
      ]);
      const link = (id: string) => host.querySelector(`a[href="/fr/caisse/remise/${id}"]`);
      expect(link("s9")?.textContent).toBe(t.cash.settledOpen);
      expect(host.textContent).toContain(t.cash.settledTitle);
      expect(link("s2")).not.toBeNull();
      expect(link("s3")).not.toBeNull();
    },
  );

  it("WA8 a count with no gap closed without their confirmation speaks of no gap decided", async () => {
    const closed = session({
      id: "s9",
      status: "closed",
      settledWithoutDriver: true,
      gapMillimes: 0,
      countedAt: "2026-12-16T16:00:00.000Z",
    });
    cash.settledUnanswered.mockResolvedValue([closed]);
    await show(null, []);
    expect(host.textContent).toContain(t.cash.unconfirmedTitle);
    expect(host.textContent).not.toContain(t.cash.settledTitle);
    expect(host.querySelector('a[href="/fr/caisse/remise/s9"]')?.textContent).toBe(
      t.cash.settledOpen,
    );
  });

  it("R702 GH-466 a gap settled between the two reads is shown once, as settled", async () => {
    const settled = session({ id: "s9", status: "closed", settledWithoutDriver: true });
    cash.settledUnanswered.mockResolvedValue([settled]);
    await show(null, [session({ id: "s9", status: "counted" })]);
    const links = host.querySelectorAll('a[href="/fr/caisse/remise/s9"]');
    expect([...links].map((a) => a.textContent)).toEqual([t.cash.settledOpen]);
  });

  it("T45 a warn state shows the warning, a reached state the block, ok neither", async () => {
    await show(session());
    expect(host.querySelector('[data-testid^="ceiling-"]')).toBeNull();
    act(() => root.unmount());
    host.remove();
    await show(session({ ceilings: { b2b: ceiling("ok"), b2c: ceiling("warn", 420_000) } }));
    expect(host.querySelector('[data-testid="ceiling-b2c-warn"]')?.textContent).toContain(
      "plafond",
    );
    act(() => root.unmount());
    host.remove();
    await show(session({ ceilings: { b2b: ceiling("ok"), b2c: ceiling("reached", 500_000) } }));
    expect(host.querySelector('[data-testid="ceiling-b2c-reached"]')?.textContent).toContain(
      "Plafond atteint",
    );
    expect(host.querySelector('[data-testid="ceiling-b2c-warn"]')).toBeNull();
  });

  it("T27 a cash entry still queued blocks the handover button, says why and sends the queue", async () => {
    delivery.items = [{ kind: "cash", missionId: "m1" }];
    await show(session());
    expect(host.textContent).toContain(t.cash.queuedBlock);
    expect(host.querySelector('a[href="/fr/caisse/remise/s1"]')).toBeNull();
    expect(button(t.cash.handover).disabled).toBe(true);
    expect(delivery.retry).toHaveBeenCalled();
  });

  it("R304 a late session shows the late mark", async () => {
    await show(session({ late: true }));
    expect(host.textContent).toContain(t.cash.late);
  });

  it("T27 a declared session shows the pending hand-over with its link", async () => {
    await show(null, [session({ id: "s2", status: "declared", declaredMillimes: 48_500 })]);
    expect(host.textContent).toContain(t.cash.pendingTitle);
    expect(host.querySelector('a[href="/fr/caisse/remise/s2"]')).not.toBeNull();
  });

  it("LIV-09 a failed read is an error with a retry, never an empty caisse", async () => {
    cash.sessions.mockRejectedValue(new Error("x"));
    await render("/fr/caisse", "/:locale/caisse", <CashScreen />);
    expect(host.textContent).toContain(t.cash.loadError);
    expect(host.textContent).not.toContain(t.cash.emptyTitle);
  });
});

describe("T27 R702 AL17 handover", () => {
  const show = async (s: unknown) => {
    cash.session.mockResolvedValue(s);
    await render("/fr/caisse/remise/s1", "/:locale/caisse/remise/:id", <HandoverScreen />);
  };

  it("T27 declare is prefilled with the expected total and sends the amount with one key per content", async () => {
    await show(session());
    const input = host.querySelector("input")!;
    expect(input.value).toBe("48,500");
    cash.declare.mockResolvedValue({ ok: false, reason: "offline" });
    await click(button(t.handover.declare));
    await click(button(t.handover.declare));
    const keys = cash.declare.mock.calls.map((c) => c[2]);
    expect(cash.declare.mock.calls[0]?.slice(0, 2)).toEqual(["s1", 48_500]);
    expect(keys[0]).toBe(keys[1]);
    expect(host.textContent).toContain(t.handover.refusal.offline);
    await type(host.querySelector("input")!, "47,000");
    await click(button(t.handover.declare));
    expect(cash.declare.mock.calls[2]?.[2]).not.toBe(keys[0]);
  });

  it("T27 a declared session waits; a counted one shows the gap and needs a reason to disagree", async () => {
    await show(session({ status: "declared", declaredMillimes: 48_500 }));
    expect(host.textContent).toContain(t.handover.waitingBody);
    act(() => root.unmount());
    host.remove();
    await show(
      session({
        status: "counted",
        declaredMillimes: 48_500,
        countedMillimes: 47_000,
        gapMillimes: -1_500,
        countedBy: { id: "c", name: "Hana" },
        countReason: "billet abîmé",
      }),
    );
    expect(host.querySelector('[data-testid="gap"]')?.textContent).toContain("1,500");
    await click(button(t.handover.disagree));
    await click(button(t.handover.disagreeSend));
    expect(host.textContent).toContain(t.handover.reasonMissing);
    expect(cash.confirm).not.toHaveBeenCalled();
    await type(host.querySelector("textarea")!, "J'ai remis 48,500");
    cash.confirm.mockResolvedValue({
      ok: true,
      value: session({
        status: "gapPending",
        driverAgreed: false,
        receipts: [
          { number: "RC-D-1", party: "driver", issuedAt: "2026-12-16T10:00:00.000Z" },
          { number: "RC-C-1", party: "cashier", issuedAt: "2026-12-16T10:00:00.000Z" },
        ],
      }),
    });
    await click(button(t.handover.disagreeSend));
    expect(cash.confirm.mock.calls[0]?.[1]).toEqual({ agree: false, reason: "J'ai remis 48,500" });
    expect(host.textContent).toContain("RC-D-1");
    expect(host.textContent).toContain("RC-C-1");
  });

  it("T27 declaring is blocked while a cash entry is still queued, with the reason", async () => {
    delivery.items = [{ kind: "cash", missionId: "m1" }];
    await show(session());
    expect(host.textContent).toContain(t.cash.queuedBlock);
    expect(button(t.handover.declare).disabled).toBe(true);
    await click(button(t.handover.declare));
    expect(cash.declare).not.toHaveBeenCalled();
  });

  it("R704 an escalated session says management handles it, not the accountant", async () => {
    await show(session({ status: "escalated" }));
    expect(host.textContent).toContain(t.handover.escalatedTitle);
    expect(host.textContent).toContain(t.handover.escalatedBody);
    expect(host.textContent).not.toContain(t.handover.gapPendingTitle);
  });

  const counted = {
    status: "counted",
    declaredMillimes: 48_500,
    countedMillimes: 47_000,
    gapMillimes: -1_500,
  };

  it("R702 T27 a counted gap says until when to answer; past it, that GOFAST may decide", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-17T10:00:00Z"));
    await show(session({ ...counted, driverAnswerDueAt: "2026-12-18T16:00:00.000Z" }));
    expect(host.textContent).toContain("Répondez avant le 18 décembre 2026");
    expect(host.textContent).toContain("sinon Apex Delivery décide sans vous");
    act(() => root.unmount());
    host.remove();
    vi.setSystemTime(new Date("2026-12-19T10:00:00Z"));
    await show(session({ ...counted, driverAnswerDueAt: "2026-12-18T16:00:00.000Z" }));
    expect(host.textContent).toContain("Le délai de réponse est passé");
    vi.useRealTimers();
  });

  it("R702 T27 a count without a gap has no answer deadline", async () => {
    await show(session({ ...counted, countedMillimes: 48_500, gapMillimes: 0 }));
    expect(host.textContent).not.toContain("Répondez avant");
  });

  it.each(["closed", "escalated"])(
    "R702 R704 T27 an answer after the gap was settled without them says so (%s)",
    async (status) => {
      await show(session({ ...counted, driverAnswerDueAt: "2026-12-18T16:00:00.000Z" }));
      cash.confirm.mockResolvedValue({
        ok: true,
        value: session({
          status,
          settledWithoutDriver: true,
          driverConfirmedAt: "2026-12-19T10:00:00.000Z",
        }),
      });
      await click(button(t.handover.agree));
      expect(host.textContent).toContain(t.handover.lateTitle);
      expect(host.textContent).toContain(t.handover.lateBody);
      expect(host.textContent).not.toContain(t.handover.closedTitle);
      expect(host.textContent).not.toContain(t.handover.escalatedTitle);
    },
  );

  it.each(["closed", "escalated"])(
    "R702 R704 T27 a gap settled without them can still be answered once (%s)",
    async (status) => {
      const settled = session({ ...counted, status, settledWithoutDriver: true });
      await show(settled);
      expect(host.textContent).toContain(t.handover.settledWithout);
      expect(host.textContent).not.toContain(t.handover.closedTitle);
      cash.confirm.mockResolvedValue({
        ok: true,
        value: { ...settled, driverConfirmedAt: "2026-12-19T10:00:00.000Z", driverAgreed: true },
      });
      await click(button(t.handover.agree));
      expect(host.textContent).toContain(t.handover.lateTitle);
      expect(host.textContent).not.toContain(t.handover.settledWithout);
    },
  );

  it("WA8 an unconfirmed count with no gap can be confirmed once, with no word of a decision", async () => {
    const closed = session({
      ...counted,
      status: "closed",
      settledWithoutDriver: true,
      gapMillimes: 0,
      driverAnswerDueAt: null,
    });
    await show(closed);
    expect(host.textContent).toContain(t.handover.closedUnconfirmed);
    expect(host.textContent).not.toContain(t.handover.settledWithout);
    cash.confirm.mockResolvedValue({
      ok: true,
      value: { ...closed, driverConfirmedAt: "2026-12-19T10:00:00.000Z", driverAgreed: true },
    });
    await click(button(t.handover.agree));
    expect(host.textContent).toContain(t.handover.lateClosedBody);
    expect(host.textContent).not.toContain(t.handover.lateBody);
  });

  it.each([
    [true, "agree", "gapAgreedTitle", "gapAgreedBody"],
    [false, "disagree", "gapPendingTitle", "gapPendingBody"],
    [null, "agree", "lateTitle", "gapPendingBody"],
  ] as const)(
    "R702 #618 T27 a gap left to the accountant after driverAgreed %s names the right side",
    async (driverAgreed, press, title, body) => {
      await show(session(counted));
      cash.confirm.mockResolvedValue({
        ok: true,
        value: session({ ...counted, status: "gapPending", driverAgreed }),
      });
      if (press === "agree") await click(button(t.handover.agree));
      else {
        await click(button(t.handover.disagree));
        await type(host.querySelector("textarea")!, "J'ai remis 48,500");
        await click(button(t.handover.disagreeSend));
      }
      expect(host.querySelector("h2")?.textContent).toBe(t.handover[title]);
      expect(host.textContent).toContain(t.handover[body]);
    },
  );

  it("T27 an unknown session goes back to the caisse", async () => {
    await show(null);
    expect(host.textContent).toBe("elsewhere");
  });
});
