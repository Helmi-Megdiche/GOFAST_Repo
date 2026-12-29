import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { IntlProvider } from "use-intl";
import { describe, expect, it, vi } from "vitest";
import { messages } from "@fastgo/i18n";

const state = { finished: null as unknown, offers: [] as unknown[] };
vi.mock("@/components/missions-provider", () => ({
  useMissions: () => ({
    missions: [{ id: "d1", trackingCode: "GF-TEST" }],
    offers: state.offers,
    delivery: { finished: () => state.finished },
  }),
}));
vi.mock("@/components/chat-provider", () => ({
  useChats: () => ({ view: () => ({ chat: { unread: 1 }, stale: false }) }),
}));
const { ChatNotice } = await import("./chat-notice");

const notice = messages.fr.driverApp.chat.notice;
const html = (path = "/fr/missions") =>
  renderToStaticMarkup(
    <IntlProvider locale="fr" messages={messages.fr}>
      <MemoryRouter initialEntries={[path]}>
        <ChatNotice />
      </MemoryRouter>
    </IntlProvider>,
  );

describe("ESP-07 the notice of a customer message", () => {
  it("ESP-07 one line on the missions, not on a step (its own button counts), not under an offer, nor for a delivery finished here and not yet sent", () => {
    expect(html()).toContain(notice);
    expect(html("/fr/missions/d1")).not.toContain(notice);
    state.offers = [{}];
    expect(html()).not.toContain(notice);
    state.offers = [];
    state.finished = { at: "2026-12-09T10:00:00.000Z" };
    expect(html()).not.toContain(notice);
  });
});
