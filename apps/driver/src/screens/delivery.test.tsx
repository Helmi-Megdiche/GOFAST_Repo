import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messages } from "@fastgo/i18n";
import { offlineFingerprint } from "@fastgo/domain";
import { loadQueue, queueKey } from "@/lib/offline-queue";
import { resetSenders, senderFor } from "@/lib/delivery-sender";
import { RealDelivery, seen } from "./real-delivery.test-utils";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = messages.fr.driverApp;
const NOW = "2026-12-09T10:00:00.000Z";
const PARCEL = "5d3a8c10-6b2e-4f41-9a77-1c0e2b8d4a01";
const SALT = "AAECAwQFBgcICQoLDA0ODw";
const port = { submitProof: vi.fn(), deliveryFailed: vi.fn() };
const row = () => loadQueue("d1");
vi.mock("@/lib/data", () => ({ missionPort: () => port, cashPort: () => ({}) }));
vi.mock(
  "@/components/missions-provider",
  async () => (await import("./real-delivery.test-utils")).providerMock,
);

const { CodeStep: CodeStepProbe } = await import("./delivery-code");

let root: Root;
let host: HTMLElement;
let fingerprint = "";
const mission = () =>
  ({
    id: "m1",
    kind: "delivery",
    status: "arrived",
    trackingCode: "FG-X",
    proofLevel: "codeOrPhotoWithPosition",
    delivery: { name: null },
    items: [
      {
        parcelId: PARCEL,
        barcode: "FG-X-1",
        offlineCheck: {
          alg: "pbkdf2-sha256-t8",
          salt: SALT,
          iterations: 1000,
          fingerprint,
          maxAttempts: 2,
          validUntil: "2026-12-10T00:00:00.000Z",
        },
      },
    ],
  }) as never;

async function type(code: string) {
  const input = host.querySelector<HTMLInputElement>("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, code);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    host.querySelector("form")!.requestSubmit();
  });
  // The offline fingerprint (PBKDF2) runs after the answer.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
}

async function show(node: React.ReactNode) {
  await act(async () => {
    root.render(
      <IntlProvider locale="fr" messages={messages.fr}>
        <MemoryRouter>
          <RealDelivery>{node}</RealDelivery>
        </MemoryRouter>
      </IntlProvider>,
    );
  });
}
/** Starts the app on a stored row, then shows the code screen. */
async function open(stored: object | null = null, shown = mission()) {
  if (root !== undefined) act(() => root.unmount());
  resetSenders();
  if (stored !== null) localStorage.setItem(queueKey("d1"), JSON.stringify(stored));
  root = createRoot(host);
  await show(<CodeStepProbe mission={shown} parcelId={PARCEL} />);
}
/** A failed delivery of another parcel of the mission that gets no answer: what waits ahead of the code. */
const ahead = {
  items: [
    {
      kind: "failure",
      missionId: "m1",
      trackingCode: "FG-X",
      queuedAt: NOW,
      failure: {
        eventId: "f1",
        occurredAt: NOW,
        parcels: [
          {
            parcelId: "other",
            reasonCode: "recipientAbsent",
            photoId: "k",
            offlineFailedAttempts: 0,
          },
        ],
      },
      photos: [{ key: "k", file: "f", bytes: 1, photoId: "ph" }],
    },
  ],
};

beforeEach(async () => {
  vi.clearAllMocks();
  localStorage.clear();
  fingerprint = await offlineFingerprint(
    "4821",
    Uint8Array.from({ length: 16 }, (_, i) => i),
    PARCEL,
    1000,
  );
  port.deliveryFailed.mockResolvedValue({ ok: false, reason: "unavailable", serverNow: NOW });
  host = document.createElement("div");
  document.body.append(host);
  await open();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const refused = (reason: string) => ({ ok: false, reason, serverNow: NOW });

describe("delivery code screen (R402, T15, T16)", () => {
  it("T16 a 401 or a 503 (unavailable) is not 'no network': no offline check, nothing queued", async () => {
    port.submitProof.mockResolvedValue(refused("unavailable"));
    await type("4821");
    expect(row().items).toEqual([]);
    expect(row().wrong).toEqual({});
    expect(host.textContent).toContain(t.genericError);
  });

  it("T16 offline: the right code is queued with checked_offline true and the event id and occurred_at of the online send", async () => {
    port.submitProof.mockResolvedValue(refused("offline"));
    await type("4821");
    expect(row().items).toHaveLength(1);
    const sent = port.submitProof.mock.calls[0]![2] as { eventId: string; occurredAt: string };
    expect(row().items[0]).toMatchObject({
      request: {
        eventId: sent.eventId,
        occurredAt: sent.occurredAt,
        proof: { kind: "code", checkedOffline: true },
      },
    });
  });

  it("T16 LIV-10 while an earlier action of the mission gets no answer no code proof is sent: the phone checks and queues behind", async () => {
    await open(ahead);
    await type("4821");
    expect(port.submitProof).not.toHaveBeenCalled();
    expect(row().items.map((i) => i.kind)).toEqual(["failure", "proof"]);
  });

  it("T16 LIV-10 a code that cannot be checked behind a waiting action says so, not 'no network'", async () => {
    const bare = mission() as unknown as { items: { offlineCheck: unknown }[] };
    bare.items[0]!.offlineCheck = null;
    await open(ahead, bare as never);
    await type("4821");
    expect(host.textContent).toContain(t.offline.proofFirst);
    expect(host.textContent).not.toContain(t.code.cannotCheck);
    expect(row().items).toHaveLength(1);
  });

  it.each(["cannotCheck", "held"])(
    "T16 R402 %s: the same code pressed again is the same event, another code a new one",
    async (how) => {
      const bare = mission() as unknown as { items: { offlineCheck: unknown }[] };
      bare.items[0]!.offlineCheck = null;
      await open(how === "held" ? ahead : null, bare as never);
      // `held`: nothing leaves while the earlier action waits, so the events are read once it is gone.
      const events: { eventId: string; occurredAt: string }[] = [];
      port.submitProof.mockImplementation(async (_m, _p, request) => {
        events.push(request as (typeof events)[0]);
        return refused("offline");
      });
      // The first press's event, even when it never left the phone.
      const submit = vi.spyOn(senderFor("d1"), "submit");
      await type("4821");
      const first = submit.mock.calls[0]![0] as never as {
        request: { eventId: string; occurredAt: string };
      };
      if (how === "held") {
        expect(host.textContent).toContain(t.offline.proofFirst);
        localStorage.setItem(queueKey("d1"), JSON.stringify({ items: [] }));
      } else expect(host.textContent).toContain(t.code.cannotCheck);
      await type("4821");
      await type("4821");
      expect(events.length).toBeGreaterThanOrEqual(2);
      // `held` and `cannotCheck` keep the same event: nobody judged the code, and a replay by event id is harmless. So the time stays
      // that of the first press, the hand-over (R402), not of the press that got through.
      expect(new Set(events.map((e) => `${e.eventId} ${e.occurredAt}`))).toEqual(
        new Set([`${first.request.eventId} ${first.request.occurredAt}`]),
      );
      await type("1111");
      expect(events.at(-1)!.eventId).not.toBe(events[0]!.eventId);
    },
  );

  it("T16 LIV-10 the queued code is gone (another tab sent it): back to the mission", async () => {
    let path = "";
    const Where = () => {
      path = useLocation().pathname;
      return null;
    };
    await show(
      <>
        <CodeStepProbe mission={mission()} parcelId={PARCEL} />
        <Where />
      </>,
    );
    port.submitProof.mockImplementation(async () => {
      localStorage.setItem(queueKey("d1"), JSON.stringify({ items: [] }));
      return refused("offline");
    });
    await type("4821");
    expect(path).toBe("/fr/missions/m1");
  });

  it.each(["verified", "offline"])(
    "LIV-08 #490 the code screen left before the answer (%s): no jump to AL12, the cash stays to enter",
    async (how) => {
      let path = "";
      const Where = () => {
        path = useLocation().pathname;
        return null;
      };
      const cash = { ...(mission() as object), cashMillimes: 48_500 } as never;
      let reply: () => void = () => {};
      port.submitProof.mockImplementation(
        () =>
          new Promise((resolve) => {
            reply = () =>
              resolve(
                how === "offline"
                  ? refused("offline")
                  : { ok: true, status: "verified", missionStatus: "finished", serverNow: NOW },
              );
          }),
      );
      const screen = (shown: boolean) => (
        <>
          {shown ? <CodeStepProbe mission={cash} parcelId={PARCEL} /> : null}
          <Where />
        </>
      );
      await show(screen(true));
      await type("4821");
      await show(screen(false));
      await act(async () => reply());
      // The offline check is PBKDF2: it takes real time.
      await vi.waitFor(() => expect(seen.delivery!.cashDue).toHaveLength(1));
      await act(async () => {});
      expect(path).toBe("/");
    },
  );

  it("T16 offline: a wrong code is refused and counted, and nothing is queued", async () => {
    port.submitProof.mockResolvedValue(refused("offline"));
    await type("1111");
    expect(row().items).toEqual([]);
    expect(row().wrong).toEqual({ [`m1:${PARCEL}`]: 1 });
    expect(host.textContent).toContain("Code incorrect");
  });

  it("T16 offline: the wrong code that reaches maxAttempts locks the entry and shows the agent message", async () => {
    port.submitProof.mockResolvedValue(refused("offline"));
    await type("1111");
    expect(host.querySelector<HTMLInputElement>("input")!.disabled).toBe(false);
    await type("2222");
    expect(row().wrong).toEqual({ [`m1:${PARCEL}`]: 2 });
    expect(host.textContent).toContain(t.code.locked);
    expect(host.querySelector<HTMLInputElement>("input")!.disabled).toBe(true);
    expect(seen.delivery!.isLocked("m1", PARCEL)).toBe(true);
  });

  it("T16 offline: the event carries the unreported wrongs frozen at its creation, and the server's answer takes them off", async () => {
    await open({ items: [], wrong: { [`m1:${PARCEL}`]: 1 } });
    port.submitProof.mockResolvedValueOnce({ ...refused("codeInvalid"), attemptsLeft: 2 });
    await type("1111");
    expect(port.submitProof.mock.calls[0]![2]).toMatchObject({
      proof: { offlineFailedAttempts: 1 },
    });
    expect(row().wrong[`m1:${PARCEL}`] ?? 0).toBe(0);
  });

  it("T16 offline: a send that got no answer keeps the wrongs (nothing is taken off)", async () => {
    await open({ items: [], wrong: { [`m1:${PARCEL}`]: 1 } });
    port.submitProof.mockResolvedValue(refused("unavailable"));
    await type("4821");
    expect(row().wrong[`m1:${PARCEL}`]).toBe(1);
  });

  it("T15 online: a wrong code shows the attempts left, agentRequired blocks the entry", async () => {
    port.submitProof.mockResolvedValueOnce({ ...refused("codeInvalid"), attemptsLeft: 3 });
    await type("1111");
    expect(host.textContent).toContain("3");
    port.submitProof.mockResolvedValueOnce(refused("agentRequired"));
    await type("2222");
    expect(host.textContent).toContain(t.code.locked);
    expect(host.querySelector<HTMLInputElement>("input")!.disabled).toBe(true);
  });
});
