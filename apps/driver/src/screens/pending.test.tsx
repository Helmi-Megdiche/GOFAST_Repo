import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { IntlProvider } from "use-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { messages } from "@fastgo/i18n";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = messages.fr.driverApp.offline;
const retry = vi.fn();
const delivery = {
  sending: false,
  retry,
  items: [] as unknown[],
  refusedCash: [] as unknown[],
  dismissRefusedCash: vi.fn(),
};
vi.mock("@/components/missions-provider", () => ({ useMissions: () => ({ delivery }) }));
const { PendingScreen } = await import("./pending");
const { PendingBanner } = await import("@/components/pending-banner");

let root: Root;
let host: HTMLElement;
async function render(node: React.ReactNode) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root.render(
      <IntlProvider locale="fr" messages={messages.fr}>
        <MemoryRouter>{node}</MemoryRouter>
      </IntlProvider>,
    ),
  );
}
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const proof = {
  kind: "proof",
  missionId: "m1",
  parcelId: "p1",
  trackingCode: "FG-7K4M-2QXP",
  queuedAt: "2026-12-16T13:18:00.000Z",
  request: {
    eventId: "e1",
    occurredAt: "2026-12-16T13:18:00.000Z",
    clientSentAt: "x",
    proof: { kind: "code", code: "1234", checkedOffline: true, offlineFailedAttempts: 0 },
  },
};
const cash = {
  kind: "cash",
  missionId: "m1",
  trackingCode: "FG-7K4M-2QXP",
  idempotencyKey: "k1",
  collectedMillimes: null,
  expectedMillimes: 48_500,
  queuedAt: "2026-12-16T13:18:00.000Z",
};

describe("LIV-10 AL15 pending list", () => {
  it("LIV-10 lists the proof and the cash entry with the time in Tunis, and retries now", async () => {
    delivery.items = [proof, cash];
    await render(<PendingScreen />);
    const text = host.textContent ?? "";
    expect(text).toContain("FG-7K4M-2QXP");
    expect(text).toContain("48,500");
    // 13:18 UTC is 14 h 18 in Tunis.
    expect(text).toContain("14 h 18");
    expect(text).toContain("code vérifié sur place");
    expect(host.querySelectorAll("li")).toHaveLength(2);
    const button = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes(t.retry),
    )!;
    await act(async () => button.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("LIV-10 an empty queue says so", async () => {
    delivery.items = [];
    await render(<PendingScreen />);
    expect(host.textContent).toContain(t.empty);
  });

  it("LIV-10 the banner shows the count and links to the list; nothing when empty", async () => {
    delivery.items = [proof, cash];
    await render(<PendingBanner />);
    expect(host.textContent).toContain("2 actions en attente d'envoi");
    expect(host.querySelector("a")?.getAttribute("href")).toBe("/fr/en-attente");
    act(() => root.unmount());
    host.remove();
    delivery.items = [];
    await render(<PendingBanner />);
    expect(host.textContent).toBe("");
  });

  it("T27 a cash entry the server refused for good is shown with its reason, and dismissed", async () => {
    delivery.items = [];
    delivery.refusedCash = [
      {
        missionId: "m1",
        trackingCode: "FG-7K4M-2QXP",
        collectedMillimes: 40_000,
        expectedMillimes: 48_500,
        reason: "notOpen",
        at: "2026-12-16T13:20:00.000Z",
      },
    ];
    await render(<PendingScreen />);
    const text = host.textContent ?? "";
    expect(text).toContain(t.refusedHeading);
    expect(text).toContain("FG-7K4M-2QXP");
    expect(text).toContain("40,000");
    expect(text).toContain(t.refusal.notOpen);
    const dismiss = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes(t.refusedDismiss),
    )!;
    await act(async () => dismiss.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(delivery.dismissRefusedCash).toHaveBeenCalledWith("m1");
    act(() => root.unmount());
    host.remove();
    await render(<PendingBanner />);
    expect(host.textContent).toContain(t.refusedBanner);
    delivery.refusedCash = [];
  });
});
