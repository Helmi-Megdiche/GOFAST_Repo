import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { IntlProvider } from "use-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { messages } from "@fastgo/i18n";
import { SenderStep } from "@/components/order/sender-step";
import { OrderChromeProvider } from "@/components/order/step-chrome";
import { now } from "@/lib/order/clock";
import { loadDraft, updateDraft } from "@/lib/order/draft";
import { exampleAvailableSlots } from "@/lib/order/example-data";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => vi.unstubAllGlobals());

describe("APP-03 the collection slot in the app", () => {
  it("APP-03 is not asked on the first step, and Continue saves the first one", async () => {
    localStorage.clear();
    vi.stubGlobal("fetch", async () => new Response(null, { status: 404 }));
    updateDraft((draft) => ({
      ...draft,
      sender: {
        ...draft.sender,
        name: "Amel B.",
        phone: "+21650000000",
        address: {
          text: "Rue de Rome",
          landmark: "",
          pin: null,
          confirmed: true,
          zoneId: "z1",
          zone: { status: "in-zone", zone: "z1", services: ["standard"] },
        },
      },
    }));
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <IntlProvider locale="fr" messages={messages.fr} timeZone="Africa/Tunis">
          <MemoryRouter>
            <OrderChromeProvider value={{ pickContact: null }}>
              <SenderStep heading={null} />
            </OrderChromeProvider>
          </MemoryRouter>
        </IntlProvider>,
      );
    });
    expect(host.textContent).not.toContain(messages.fr.order.sender.slot);
    await act(async () => host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    await vi.waitFor(() =>
      expect(loadDraft()!.sender.slot?.id).toBe(exampleAvailableSlots(now())[0]!.id),
    );
    act(() => root.unmount());
    host.remove();
  });
});
