import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messages, locales } from "@fastgo/i18n";
import { App } from "./app";
import { driverAuthPort } from "./lib/data";
import { enrollDevice, getDeviceId } from "./lib/data/mock/auth";
import { SAMI } from "./lib/data/fixtures/drivers";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function LocationProbe() {
  const { pathname, search } = useLocation();
  return <output data-testid="location">{`${pathname}${search}`}</output>;
}

let host: HTMLDivElement;
let root: Root;

async function renderAt(path: string) {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <App />
        <LocationProbe />
      </MemoryRouter>,
    );
  });
}

beforeEach(() => {
  localStorage.clear();
  document.documentElement.lang = "";
  document.documentElement.removeAttribute("dir");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("routing and <html lang dir> (GH-49 D0)", () => {
  it.each(locales.map((l) => [l, l === "ar" ? "rtl" : "ltr"] as const))(
    "/%s/langue sets lang and dir=%s and shows the localized language screen",
    async (locale, dir) => {
      await renderAt(`/${locale}/langue`);
      expect(document.documentElement.lang).toBe(locale);
      expect(document.documentElement.dir).toBe(dir);
      expect(host.querySelector("h1")?.textContent).toBe(messages[locale].driverApp.language.title);
    },
  );

  it("/ goes to the last chosen language", async () => {
    localStorage.setItem("fg.driver.locale", "ar");
    await renderAt("/");
    expect(document.documentElement.lang).toBe("ar");
    // no session: the home route sends to the sign-in screen of that language
    expect(host.querySelector("[data-testid=location]")?.textContent).toBe(
      `/ar/connexion?next=${encodeURIComponent("/")}`,
    );
  });

  it("/ goes to fr when nothing was chosen", async () => {
    await renderAt("/");
    expect(document.documentElement.lang).toBe("fr");
  });

  it.each([["/de/missions"], ["/profil"], ["/fr/inconnu"], ["/fr/missions/x/y"]])(
    "%s is the localized not-found screen",
    async (path) => {
      localStorage.setItem("fg.driver.locale", "en");
      await renderAt(path);
      const known = path.startsWith("/fr/");
      const expected = known ? messages.fr : messages.en;
      expect(host.querySelector("h1")?.textContent).toBe(expected.driverApp.notFound.title);
      expect(document.documentElement.lang).toBe(known ? "fr" : "en");
    },
  );
});

describe("dev-only enrolment screen is gated (GH-49 S2)", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("/fr/dev is the not-found screen when the dev flag is off (a production build)", async () => {
    vi.stubEnv("DEV", false);
    vi.stubEnv("VITE_FG_DEV", "");
    await renderAt("/fr/dev");
    expect(host.querySelector("h1")?.textContent).toBe(messages.fr.driverApp.notFound.title);
    expect(host.querySelector("[data-dev-screen]")).toBeNull();
  });

  it.each([["0"], ["true"], ["yes"], [" 1"]])(
    "/fr/dev stays not-found for the flag value %j",
    async (value) => {
      vi.stubEnv("DEV", false);
      vi.stubEnv("VITE_FG_DEV", value);
      await renderAt("/fr/dev");
      expect(host.querySelector("h1")?.textContent).toBe(messages.fr.driverApp.notFound.title);
    },
  );

  it("/fr/dev is the enrolment screen in the dev server", async () => {
    vi.stubEnv("DEV", true);
    vi.stubEnv("VITE_FG_DEV", "");
    await renderAt("/fr/dev");
    expect(host.querySelector("[data-dev-screen]")).not.toBeNull();
  });

  it("/fr/dev is the enrolment screen when the flag is on (the e2e build)", async () => {
    vi.stubEnv("DEV", false);
    vi.stubEnv("VITE_FG_DEV", "1");
    await renderAt("/fr/dev");
    expect(host.querySelector("h1")?.textContent).toBe(messages.fr.driverApp.dev.title);
    expect(host.querySelector("[data-dev-screen]")).not.toBeNull();
  });
});

describe("dev screen: the device id field (A1, auth on the API)", () => {
  afterEach(() => vi.unstubAllEnvs());
  const PASTED = "44444444-4444-4444-8444-444444444444";

  async function paste(value: string) {
    const input = host.querySelector("input") as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      host
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
  }

  it("is absent on the mock (the default): the screen is as before", async () => {
    vi.stubEnv("DEV", true);
    await renderAt("/fr/dev");
    expect(host.querySelector("input")).toBeNull();
  });

  it("is a labelled field that stores a pasted id", async () => {
    vi.stubEnv("DEV", true);
    vi.stubEnv("VITE_FG_API_DOMAINS", "auth");
    await renderAt("/fr/dev");
    const input = host.querySelector("input") as HTMLInputElement;
    expect(host.querySelector(`label[for="${input.id}"]`)?.textContent).toBe(
      messages.fr.driverApp.dev.deviceIdLabel,
    );
    await paste(PASTED);
    expect(localStorage.getItem("fg.driver.deviceId")).toBe(PASTED);
    expect(host.textContent).toContain(messages.fr.driverApp.dev.deviceIdSaved);
  });

  it("says so and stores nothing when the text is not a UUID", async () => {
    vi.stubEnv("DEV", true);
    vi.stubEnv("VITE_FG_API_DOMAINS", "auth");
    await renderAt("/fr/dev");
    await paste("hello");
    expect(localStorage.getItem("fg.driver.deviceId")).toBeNull();
    expect(host.textContent).toContain(messages.fr.driverApp.dev.deviceIdInvalid);
  });
});

describe("sign-in: a lost device lookup is never an unknown device (RV-28)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("shows the generic error and a retry that asks again", async () => {
    const lookup = vi
      .spyOn(driverAuthPort(), "deviceStatus")
      .mockRejectedValueOnce(new Error("network"));
    await renderAt("/fr/connexion");
    expect(host.textContent).toContain(messages.fr.driverApp.genericError);
    expect(host.textContent).not.toContain(messages.fr.driverApp.unknownDevice.title);
    lookup.mockResolvedValueOnce({ known: false });
    const retry = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === messages.fr.driverApp.retry,
    )!;
    await act(async () => retry.click());
    expect(host.querySelector("h1")?.textContent).toBe(messages.fr.driverApp.unknownDevice.title);
  });

  it("greets without a name when the lookup was rate limited (empty first name)", async () => {
    vi.spyOn(driverAuthPort(), "deviceStatus").mockResolvedValueOnce({
      known: true,
      driver: { firstName: "" },
      lockedUntil: Date.now() + 60_000,
    });
    await renderAt("/fr/connexion");
    expect(host.querySelector("h1")?.textContent).toBe(messages.fr.driverApp.signIn.greetingNoName);
  });
});

describe("unknown-device screen: the way to the dev enrolment (GH-49 Android debug APK)", () => {
  afterEach(() => vi.unstubAllEnvs());
  const link = () => host.querySelector('a[href="/fr/dev"]');

  it("has a link to /fr/dev in a dev build, so the APK can enrol a phone", async () => {
    vi.stubEnv("DEV", false);
    vi.stubEnv("VITE_FG_DEV", "1");
    await renderAt("/fr/connexion");
    expect(host.querySelector("h1")?.textContent).toBe(messages.fr.driverApp.unknownDevice.title);
    expect(link()?.textContent).toBe(messages.fr.driverApp.dev.title);
  });

  it("has no such link in a production build, and shows the message as before", async () => {
    vi.stubEnv("DEV", false);
    vi.stubEnv("VITE_FG_DEV", "");
    await renderAt("/fr/connexion");
    expect(host.querySelector("h1")?.textContent).toBe(messages.fr.driverApp.unknownDevice.title);
    expect(link()).toBeNull();
  });
});

describe("profile screen: the way to the dev tools once signed in (the test-offer buttons)", () => {
  afterEach(() => vi.unstubAllEnvs());
  const link = () => host.querySelector('a[href="/fr/dev"]');
  async function signedIn() {
    enrollDevice(getDeviceId(), SAMI.id);
    expect((await driverAuthPort().signIn(SAMI.pin)).ok).toBe(true);
  }

  it("has a link to /fr/dev in a dev build", async () => {
    vi.stubEnv("DEV", false);
    vi.stubEnv("VITE_FG_DEV", "1");
    await signedIn();
    await renderAt("/fr/profil");
    expect(host.querySelector("h1")?.textContent).toBe(SAMI.firstName);
    expect(link()?.textContent).toBe(messages.fr.driverApp.dev.title);
  });

  it("has none in a production build, and the profile still shows", async () => {
    vi.stubEnv("DEV", false);
    vi.stubEnv("VITE_FG_DEV", "");
    await signedIn();
    await renderAt("/fr/profil");
    expect(host.querySelector("h1")?.textContent).toBe(SAMI.firstName);
    expect(link()).toBeNull();
  });
});

describe("session guard on the routes (LIV-01)", () => {
  it.each([
    ["/fr/missions", "/missions"],
    ["/fr/caisse", "/caisse"],
    ["/fr/profil", "/profil"],
  ])("%s without a session goes to sign-in and keeps the target", async (path, next) => {
    await renderAt(path);
    expect(host.querySelector("[data-testid=location]")?.textContent).toBe(
      `/fr/connexion?next=${encodeURIComponent(next)}`,
    );
  });

  it.each([["/fr/connexion"], ["/fr/langue"], ["/fr/nimporte"], ["/de/profil"]])(
    "%s does not need a session",
    async (path) => {
      await renderAt(path);
      expect(host.querySelector("[data-testid=location]")?.textContent).toBe(path);
    },
  );
});
