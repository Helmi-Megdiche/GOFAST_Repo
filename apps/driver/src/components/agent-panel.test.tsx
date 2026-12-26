import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messages } from "@fastgo/i18n";
import { FIXTURE_MISSIONS } from "@/lib/data/fixtures/missions";
import type { AgentAskResult, Mission } from "@/lib/data";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = messages.fr.driverApp.deliveryProof.agent;
const serverNow = "2026-12-09T10:00:00.000Z";
const port = { requestAgentValidation: vi.fn<() => Promise<AgentAskResult>>() };
const provider = {
  refresh: vi.fn(() => Promise.resolve()),
  noteServerTime: vi.fn(),
  learned: vi.fn<(change: (missions: Mission[]) => Mission[]) => void>(),
};

vi.mock("@/lib/data", () => ({ missionPort: () => port }));
vi.mock("@/components/missions-provider", () => ({ useMissions: () => provider }));

const { AgentPanel } = await import("./agent-panel");

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
});

async function ask() {
  await act(async () =>
    root.render(
      <IntlProvider locale="fr" messages={messages.fr} timeZone="Africa/Tunis">
        <AgentPanel
          missionId="m1"
          parcelId="p1"
          locked={false}
          validation={null}
          refused={false}
          onAsked={() => undefined}
        />
      </IntlProvider>,
    ),
  );
  const button = [...host.querySelectorAll("button")].find((b) => b.textContent === t.ask)!;
  await act(async () => button.click());
}

describe("LIV-07 LIV-10 the request for an agent", () => {
  it("LIV-10 is told to the provider at once, on its parcel only, before the read", async () => {
    const validation = { requestedAt: serverNow, validatedAt: null };
    port.requestAgentValidation.mockResolvedValue({ ok: true, validation, serverNow });
    await ask();
    expect(provider.learned).toHaveBeenCalledTimes(1);
    const item = (parcelId: string) => ({
      parcelId,
      barcode: parcelId,
      offlineCheck: null,
      outcome: null,
      agentValidation: null,
    });
    const of = (id: string) => ({ ...FIXTURE_MISSIONS[0]!, id, items: [item("p1"), item("p2")] });
    const after = provider.learned.mock.calls[0]![0]([of("m1"), of("m2")]);
    expect(after.map((m) => m.items.map((i) => i.agentValidation))).toEqual([
      [validation, null],
      [null, null],
    ]);
    expect(provider.learned.mock.invocationCallOrder[0]!).toBeLessThan(
      provider.refresh.mock.invocationCallOrder[0]!,
    );
  });

  it("LIV-10 a refused request tells nothing", async () => {
    port.requestAgentValidation.mockResolvedValue({ ok: false, reason: "offline", serverNow });
    await ask();
    expect(provider.learned).not.toHaveBeenCalled();
  });
});
