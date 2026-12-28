import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { IntlProvider } from "use-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatDate, messages } from "@fastgo/i18n";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = messages.fr.driverApp.offline;
const retry = vi.fn();
const delivery = {
  sending: false,
  unsaved: false,
  retry,
  items: [] as unknown[],
  refusedCash: [] as unknown[],
  dismissRefusedCash: vi.fn(),
  problems: [] as unknown[],
  cashDue: [] as { missionId: string; trackingCode: string }[],
  clearProblem: vi.fn(),
  isStuck: vi.fn((_item: unknown) => false),
};
const platform = vi.hoisted(() => vi.fn(() => "android"));
vi.mock("@/lib/platform", () => ({ phonePlatform: platform }));
vi.mock("@/components/missions-provider", () => ({ useMissions: () => ({ delivery }) }));
const { PendingScreen } = await import("./pending");
const { PendingBanner } = await import("@/components/pending-banner");
const { CashDueBanner } = await import("@/components/cash-due-banner");
const { UnsavedWarning } = await import("@/components/unsaved-warning");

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
  it("LIV-10 an item the server does not answer says so on its line only", async () => {
    delivery.items = [proof, cash];
    delivery.isStuck.mockImplementation((item) => item === proof);
    await render(<PendingScreen />);
    const [first, second] = host.querySelectorAll("li");
    expect(first!.textContent).toContain(t.stuck);
    expect(second!.textContent).not.toContain(t.stuck);
    delivery.isStuck.mockImplementation(() => false);
  });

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

  it("LIV-10 #490 AL15 speaks of one action in the singular, of several in the plural", async () => {
    delivery.items = [proof];
    await render(<PendingScreen />);
    expect(host.textContent).toContain("Elle partira dès le retour du réseau.");
    act(() => root.unmount());
    host.remove();
    delivery.items = [proof, cash];
    await render(<PendingScreen />);
    expect(host.textContent).toContain("Elles partiront dès le retour du réseau.");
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

describe("LIV-10 AL15 photos and refused actions", () => {
  const photo = (file: string, bytes: number) => ({ key: file, file, bytes, photoId: null });
  const signed = {
    ...proof,
    request: {
      ...proof.request,
      proof: { kind: "signatureAndPhoto", signaturePhotoId: "s", photoId: "p" },
    },
    photos: [photo("s", 20_000), photo("p", 220_000)],
  };
  const failure = {
    kind: "failure",
    missionId: "m2",
    trackingCode: "FG-AAAA-BBBB",
    queuedAt: "2026-12-16T13:18:00.000Z",
    failure: { eventId: "f1", occurredAt: "2026-12-16T13:18:00.000Z", parcels: [] },
    // two parcels, one file: counted once
    photos: [photo("f", 240_000), { ...photo("f", 240_000), key: "k2" }],
  };

  it("LIV-10 a proof with photos and a failed delivery show what they are, when and how heavy", async () => {
    delivery.items = [signed, failure];
    await render(<PendingScreen />);
    const rows = [...host.querySelectorAll("li")].map((li) => li.textContent);
    expect(rows[0]).toContain("Remise FG-7K4M-2QXP");
    const time = formatDate(signed.queuedAt, "fr", "time");
    expect(rows[0]).toContain(`${time}, signature et photo, 240 Ko`);
    expect(rows[1]).toContain("Livraison impossible FG-AAAA-BBBB");
    expect(rows[1]).toContain(`${time}, photo, 240 Ko`);
    expect(host.textContent).not.toContain(t.keepOpen);
    delivery.items = [];
  });

  it("LIV-10 R407 on iPhone AL15 and the banner say to keep the app open", async () => {
    platform.mockReturnValue("ios");
    delivery.items = [signed];
    await render(<PendingScreen />);
    expect(host.textContent).toContain(t.keepOpen);
    act(() => root.unmount());
    host.remove();
    await render(<PendingBanner />);
    expect(host.textContent).toContain(t.bannerKeepOpen);
    platform.mockReturnValue("android");
    delivery.items = [];
  });

  it.each(["timeOutOfWindow", "clockUntrusted"] as const)(
    "T16 LIV-10 a refused photo proof (%s) does not say to enter the code",
    async (reason) => {
      delivery.problems = [
        {
          missionId: "m1",
          parcelId: "p1",
          trackingCode: "FG-X",
          action: "proof",
          proof: "photo",
          problem: { kind: "rejected", reason },
        },
      ];
      await render(<PendingScreen />);
      const problem = messages.fr.driverApp.delivery.problem;
      expect(host.textContent).toContain(problem[`${reason}Photo`]);
      expect(host.textContent).not.toContain(problem[reason]);
      delivery.problems = [];
    },
  );

  it("T16 T18 LIV-10 refused proofs and failures are listed with their reason until 'Compris'", async () => {
    delivery.items = [];
    const failed = (parcelId: string) => ({
      missionId: "m2",
      parcelId,
      trackingCode: "FG-AAAA-BBBB",
      action: "failure",
      problem: { kind: "refusal", reason: "parcelState" },
    });
    delivery.problems = [
      {
        missionId: "m1",
        parcelId: "p1",
        trackingCode: "FG-7K4M-2QXP",
        action: "proof",
        problem: { kind: "photo", reason: "lost" },
      },
      failed("p2"),
      failed("p3"),
    ];
    await render(<PendingBanner />);
    expect(host.textContent).toContain(t.refusedActionsBanner);
    act(() => root.unmount());
    host.remove();
    await render(<PendingScreen />);
    const text = host.textContent ?? "";
    expect(text).toContain(t.refusedActionsHeading);
    expect(text).not.toContain(t.refusedHeading);
    expect(text).toContain(messages.fr.driverApp.delivery.problem.photoLost);
    expect(text).toContain(messages.fr.driverApp.delivery.problem.failureRefused);
    const buttons = [...host.querySelectorAll("button")].filter(
      (b) => b.textContent === t.refusedDismiss,
    );
    // The two parcels of one failed delivery are one line.
    expect(buttons).toHaveLength(2);
    await act(async () => buttons[1]!.click());
    expect(delivery.clearProblem.mock.calls).toEqual([
      ["m2", "p2"],
      ["m2", "p3"],
    ]);
    delivery.problems = [];
  });
});

describe("LIV-08 #490 the cash still to enter", () => {
  afterEach(() => {
    delivery.cashDue = [];
    delivery.items = [];
  });
  const due = [{ missionId: "m1", trackingCode: "FG-7K4M-2QXP" }];

  it.each([
    ["the missions list", <CashDueBanner key="list" />],
    ["AL15", <PendingScreen key="al15" />],
  ])("LIV-08 %s has a link to AL12 the driver taps", async (_where, screen) => {
    delivery.cashDue = due;
    await render(screen);
    const link = host.querySelector('a[href="/fr/missions/m1/especes"]')!;
    expect(link.textContent).toContain("Encaissement à saisir : FG-7K4M-2QXP");
    expect(link.textContent).toContain(t.cashDueOpen);
    expect(link.querySelector('[dir="ltr"]')!.textContent).toBe("FG-7K4M-2QXP");
  });

  it("LIV-08 nothing to enter, nothing shown", async () => {
    await render(<CashDueBanner />);
    expect(host.textContent).toBe("");
  });
});

describe("LIV-10 #490 the phone has no room to store what waits", () => {
  afterEach(() => void (delivery.unsaved = false));

  it("LIV-10 one warning, as a status, only while it is true", async () => {
    delivery.unsaved = true;
    await render(<UnsavedWarning />);
    expect(host.querySelector('[role="status"]')!.textContent).toBe(
      "Le téléphone n'a plus de place : cet envoi n'est pas enregistré. Gardez Apex Express ouvert jusqu'à ce qu'il parte.",
    );
    act(() => root.unmount());
    host.remove();
    delivery.unsaved = false;
    await render(<UnsavedWarning />);
    expect(host.textContent).toBe("");
  });
});

describe("LIV-10 AL15 arrivals, pickups and failed pickups", () => {
  const base = { missionId: "m1", trackingCode: "FG-7K4M-2QXP", queuedAt: proof.queuedAt };
  const problem = (action: string, over: object) => ({
    missionId: `m-${action}`,
    parcelId: action === "arrival" ? "#arrival" : "#pickup",
    trackingCode: "FG-7K4M-2QXP",
    action,
    problem: over,
  });

  it("LIV-10 one line each, in plain words, with the time and the photo size", async () => {
    delivery.items = [
      { ...base, kind: "arrival", event: { eventId: "1" } },
      { ...base, kind: "pickup", event: { eventId: "2" }, cashMillimes: null },
      {
        ...base,
        kind: "pickupFailure",
        failure: { eventId: "3" },
        photos: [{ key: "k", file: "f", bytes: 42_000, photoId: null }],
      },
    ];
    await render(<PendingScreen />);
    const lines = [...host.querySelectorAll("li")].map((li) => li.textContent);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("Arrivée FG-7K4M-2QXP");
    expect(lines[1]).toContain("Colis récupérés FG-7K4M-2QXP");
    expect(lines[2]).toContain("Collecte impossible FG-7K4M-2QXP");
    for (const line of lines) expect(line).toContain(formatDate(proof.queuedAt, "fr", "time"));
    expect(lines[2]).toContain("42");
    delivery.items = [];
  });

  it("LIV-10 each refusal says what was not recorded and to report it", async () => {
    delivery.problems = [
      problem("arrival", { kind: "refusal", reason: "invalidTime" }),
      problem("pickup", { kind: "refusal", reason: "unknownBarcode" }),
      problem("pickupFailure", { kind: "photo", reason: "lost" }),
    ];
    await render(<PendingScreen />);
    const text = host.textContent ?? "";
    expect(text).toContain(t.refusedActionsHeading);
    expect(text).toContain(t.actionProblem.arrival);
    expect(text).toContain(messages.fr.driverApp.pickup.refusal.invalidTime);
    expect(text).toContain(t.actionProblem.pickup);
    expect(text).toContain(messages.fr.driverApp.pickup.refusal.unknownBarcode);
    expect(text).toContain(t.actionProblem.photoLost);
    delivery.problems = [];
  });

  it("R304 LIV-10 the delivery not offered is a notice to read, not a refusal", async () => {
    delivery.problems = [problem("pickup", { kind: "notice", reason: "deliveryNotOffered" })];
    await render(<PendingScreen />);
    expect(host.textContent).toContain(messages.fr.driverApp.pickup.keepNotice);
    expect(host.textContent).toContain(t.noticeHeading);
    expect(host.textContent).not.toContain(t.refusedActionsHeading);
    const dismiss = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === t.refusedDismiss,
    )!;
    await act(async () => dismiss.click());
    expect(delivery.clearProblem).toHaveBeenCalledWith("m-pickup", "#pickup");
    act(() => root.unmount());
    host.remove();
    await render(<PendingBanner />);
    expect(host.textContent).toContain(t.noticeBanner);
    delivery.problems = [];
  });
});
