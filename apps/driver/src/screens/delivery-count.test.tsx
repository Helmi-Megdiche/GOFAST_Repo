import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messages } from "@fastgo/i18n";
import { offlineFingerprint } from "@fastgo/domain";
import { resetSenders } from "@/lib/delivery-sender";
import { loadQueue, queueKey } from "@/lib/offline-queue";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = "2026-12-09T10:00:00.000Z";
const PARCEL = "5d3a8c10-6b2e-4f41-9a77-1c0e2b8d4a01";
const SALT = "AAECAwQFBgcICQoLDA0ODw";
const LIMIT = 5;

/** A server that counts like the contract: each proof it processes adds its `offline_failed_attempts`, then the guess. */
const server = { count: 0, offline: false, gated: false, sent: [] as number[] };
const port = {
  submitProof: vi.fn(
    async (_m: string, _p: string, request: { proof: Record<string, unknown> }) => {
      if (server.offline) return { ok: false, reason: "offline", serverNow: NOW };
      const proof = request.proof as { code: string; offlineFailedAttempts: number };
      server.sent.push(proof.offlineFailedAttempts);
      if (server.gated || server.count + proof.offlineFailedAttempts >= LIMIT) {
        server.gated = true;
        return { ok: false, reason: "agentRequired", serverNow: NOW };
      }
      server.count += proof.offlineFailedAttempts;
      if (proof.code === "4821")
        return {
          ok: true,
          status: "verified",
          reason: null,
          missionStatus: "finished",
          serverNow: NOW,
        };
      server.count += 1;
      return {
        ok: false,
        reason: "codeInvalid",
        attemptsLeft: LIMIT - server.count,
        serverNow: NOW,
      };
    },
  ),
};
vi.mock("@/lib/data", () => ({ missionPort: () => port }));
vi.mock("@/lib/position", () => ({ currentPosition: () => Promise.resolve(null) }));

const { useDeliveryMemory } = await import("@/components/delivery-memory");
const seen: { memory: ReturnType<typeof useDeliveryMemory> | null } = { memory: null };
const mem = () => seen.memory as ReturnType<typeof useDeliveryMemory>;
vi.mock("@/components/missions-provider", async () => {
  const react = await import("react");
  return { useMissions: () => react.useContext(Ctx)! };
});
import { createContext, type ReactNode } from "react";
const Ctx = createContext<Record<string, unknown> | null>(null);

function Provider({ children }: { children: ReactNode }) {
  const [, setN] = useState(0);
  const delivery = useDeliveryMemory({
    driverId: "d1",
    noteServerTime: () => {},
    refresh: () => {
      setN((n) => n + 1);
      return Promise.resolve();
    },
  });
  useEffect(() => {
    seen.memory = delivery;
  });
  return (
    <Ctx
      value={{
        delivery,
        refresh: () => Promise.resolve(),
        noteServerTime: () => {},
        serverNowMs: () => Date.parse(NOW),
      }}
    >
      {children}
    </Ctx>
  );
}

const { CodeStep } = await import("./delivery-code");

let root: Root;
let host: HTMLElement;
let fingerprint = "";
/** The mission as the server shows it: `maxAttempts` already has the counted wrongs deducted (contract `OfflineCheck`). */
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
          maxAttempts: LIMIT - server.count,
          validUntil: "2026-12-10T00:00:00.000Z",
        },
      },
    ],
  }) as never;

function Screen() {
  return (
    <Provider>
      <Inner />
    </Provider>
  );
}
function Inner() {
  void useState(0);
  return <CodeStep mission={mission()} parcelId={PARCEL} />;
}

async function type(code: string) {
  const input = host.querySelector<HTMLInputElement>("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, code);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    host.querySelector("form")!.requestSubmit();
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
}

beforeEach(async () => {
  Object.assign(server, { count: 0, offline: false, gated: false, sent: [] });
  localStorage.clear();
  resetSenders();
  fingerprint = await offlineFingerprint(
    "4821",
    Uint8Array.from({ length: 16 }, (_, i) => i),
    PARCEL,
    1000,
  );
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root.render(
      <IntlProvider locale="fr" messages={messages.fr}>
        <MemoryRouter>
          <Screen />
        </MemoryRouter>
      </IntlProvider>,
    );
  });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("offline wrongs are counted once (R401, R402)", () => {
  it("T16 two offline wrongs, an online wrong, then the right code: the server counts 3 and verifies", async () => {
    server.offline = true;
    await type("1111");
    await type("2222");
    expect(mem().wrongCount("m1", PARCEL)).toBe(2);
    server.offline = false;
    await type("3333");
    // The server counted the two offline wrongs and the online one.
    expect(server.count).toBe(3);
    expect(mem().wrongCount("m1", PARCEL)).toBe(0);
    await type("4821");
    expect(server.sent).toEqual([2, 0]);
    expect(server.gated).toBe(false);
    expect(mem().parcelState("m1", PARCEL)).toBe("handedOver");
  });

  it("T16 offline wrongs added while an event is in flight stay after its answer", async () => {
    server.offline = true;
    await type("1111");
    server.offline = false;
    let release: () => void = () => {};
    const answer = port.submitProof.getMockImplementation()!;
    port.submitProof.mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => (release = resolve));
      return answer(...args);
    });
    await type("3333");
    // Counted on this phone meanwhile (another tab).
    const row = loadQueue("d1");
    localStorage.setItem(
      queueKey("d1"),
      JSON.stringify({ ...row, wrong: { [`m1:${PARCEL}`]: 2 } }),
    );
    await act(async () => release());
    await act(async () => {});
    expect(mem().wrongCount("m1", PARCEL)).toBe(1);
  });
});
