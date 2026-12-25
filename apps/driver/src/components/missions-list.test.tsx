import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messages, type Locale } from "@fastgo/i18n";
import { FIXTURE_MISSIONS } from "@/lib/data/fixtures/missions";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The server's time, not the phone's: the phone clock is set far away below.
const clock = { now: 0 };
vi.mock("@/components/missions-provider", () => ({
  useMissions: () => ({ serverNowMs: () => clock.now }),
}));

const { MissionsList } = await import("./missions-list");

const base = FIXTURE_MISSIONS[0]!;
let root: Root;
let host: HTMLElement;

async function show(window: string, now: string, locale: Locale = "fr") {
  clock.now = Date.parse(now);
  const mission = { ...base, status: "accepted" as const, pickup: { ...base.pickup, window } };
  await act(async () =>
    root.render(
      <IntlProvider locale={locale} messages={messages[locale]}>
        <MemoryRouter>
          <MissionsList missions={[mission]} />
        </MemoryRouter>
      </IntlProvider>,
    ),
  );
  return host.querySelector("article")!.textContent!.replace(/\s/g, " ");
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

describe("LIV-04 #623 the end of the slot says its day when it is not today in Tunis", () => {
  const NOW = "2026-12-09T10:00:00Z";

  it("LIV-04 #623 today: the time only", async () => {
    expect(await show("2026-12-09T12:00:00Z", NOW)).toContain("Avant 13 h 00");
  });

  it("LIV-04 #623 tomorrow", async () => {
    expect(await show("2026-12-10T12:00:00Z", NOW)).toContain("Demain, avant 13 h 00");
  });

  it("LIV-04 #623 just after midnight in Tunis is already the next day", async () => {
    expect(await show("2026-12-09T23:30:00Z", NOW)).toContain("Demain, avant 00 h 30");
    expect(await show("2026-12-09T23:30:00Z", "2026-12-09T23:10:00Z")).toContain("Avant 00 h 30");
  });

  it("LIV-04 #623 a past day is named", async () => {
    expect(await show("2026-12-08T12:00:00Z", NOW)).toContain("Mardi 8 déc., avant 13 h 00");
  });

  it("LIV-04 #623 a later day is named", async () => {
    expect(await show("2026-12-11T12:00:00Z", NOW)).toContain("Vendredi 11 déc., avant 13 h 00");
  });

  it("LIV-04 #623 Arabic", async () => {
    expect(await show("2026-12-10T12:00:00Z", NOW, "ar")).toContain("غدًا، قبل 13:00");
    const later = await show("2026-12-11T12:00:00Z", NOW, "ar");
    expect(later).toContain("الجمعة");
    expect(later).toContain("، قبل 13:00");
  });
});
