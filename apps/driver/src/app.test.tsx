import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { messages, locales } from "@fastgo/i18n";
import { App } from "./app";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

async function renderAt(path: string) {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <App />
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
    "/%s sets lang and dir=%s and shows the localized not-yet screen on missions",
    async (locale, dir) => {
      await renderAt(`/${locale}/missions`);
      expect(document.documentElement.lang).toBe(locale);
      expect(document.documentElement.dir).toBe(dir);
      expect(host.querySelector("h1")?.textContent).toBe(messages[locale].driverApp.notYet.title);
    },
  );

  it("/ goes to the last chosen language", async () => {
    localStorage.setItem("fg.driver.locale", "ar");
    await renderAt("/");
    expect(document.documentElement.lang).toBe("ar");
    expect(host.querySelector("h1")?.textContent).toBe(messages.ar.driverApp.notYet.title);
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
