import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messages } from "@fastgo/i18n";
import type * as Data from "@/lib/data";
import { setSession, signOut } from "@/lib/data/session";
import { NotificationsScreen } from "~/screens/notifications";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const push = vi.hoisted(() => ({ read: vi.fn(), turnOn: vi.fn(), turnOff: vi.fn() }));
vi.mock("~/lib/push", () => ({ appPush: () => push }));
vi.mock("@/lib/data", async (original) => ({
  ...(await original<typeof Data>()),
  ordersPort: () => ({ listNews: async () => [] }),
}));

const words = messages.fr.push;

beforeEach(() => {
  localStorage.clear();
  setSession({
    accountId: "a1",
    userId: "a1",
    role: null,
    kind: "customer",
    contract: null,
    phoneVerified: true,
    maskedPhone: "",
  });
});
afterEach(() => {
  vi.resetAllMocks();
  document.body.replaceChildren();
});

async function mount() {
  const host = document.createElement("div");
  document.body.append(host);
  await act(async () => {
    createRoot(host).render(
      <IntlProvider locale="fr" messages={messages.fr} timeZone="Africa/Tunis">
        <MemoryRouter>
          <NotificationsScreen />
        </MemoryRouter>
      </IntlProvider>,
    );
  });
  const toggle = () => host.querySelector<HTMLButtonElement>('[role="switch"]');
  const tap = () => act(async () => toggle()!.click());
  return { host, toggle, tap };
}

describe("APP-04 AC16 the switch", () => {
  it("APP-04 turns the notifications on and off", async () => {
    push.read.mockResolvedValue("idle");
    push.turnOn.mockResolvedValue("on");
    push.turnOff.mockResolvedValue(undefined);
    const { host, toggle, tap } = await mount();
    expect(toggle()!.getAttribute("aria-checked")).toBe("false");
    await tap();
    expect(push.turnOn).toHaveBeenCalledWith(words.metaTitle);
    expect(toggle()!.getAttribute("aria-checked")).toBe("true");
    expect(host.textContent).toContain(words.on);
    await tap();
    expect(push.turnOff).toHaveBeenCalled();
    expect(toggle()!.getAttribute("aria-checked")).toBe("false");
  });

  it("APP-04 blocked says how to allow them, a failure says so, and neither shows as on", async () => {
    push.read.mockResolvedValue("idle");
    push.turnOn.mockResolvedValueOnce("failed").mockResolvedValueOnce("blocked");
    const { host, toggle, tap } = await mount();
    await tap();
    expect(host.textContent).toContain(words.failed);
    expect(toggle()!.getAttribute("aria-checked")).toBe("false");
    await tap();
    expect(toggle()).toBeNull();
    expect(host.textContent).toContain(words.blocked);
  });

  it("APP-04 an answer that arrives after a sign-out moves nothing", async () => {
    push.read.mockResolvedValue("idle");
    let answer!: (view: string) => void;
    push.turnOn.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const { host, tap } = await mount();
    await tap();
    await act(async () => signOut());
    await act(async () => answer("on"));
    expect(host.textContent).not.toContain(words.on);
  });
});
