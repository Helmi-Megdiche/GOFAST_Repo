import type { Page } from "@playwright/test";
import { axe, FIRST_CODE, LOCALES, noOverflow, VIEWPORTS } from "./helpers";
import { payAndAccept, start, toReview } from "./flow";
import { expect, test } from "./texts";

/**
 * FE-09: audience measurement (Matomo, same origin) only after consent. The build has the flag on
 * (playwright.config.ts); the other specs start with a refusal already stored, these start empty.
 * /stats/matomo.js is a stub that only records that it ran; /stats/matomo.php is a stub too.
 */
test.use({ storageState: { cookies: [], origins: [] } });

type Hit = { url: string };

async function stubMatomo(page: Page) {
  const requests: string[] = [];
  const hits: Hit[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith("/stats/")) requests.push(request.url());
  });
  await page.route("**/stats/matomo.js", (route) =>
    route.fulfill({
      contentType: "application/javascript",
      // A tiny tracker: reads the queue like Matomo does and sends one GET per tracking command.
      body: `
        (function () {
          var q = window._paq || [];
          var state = { url: "", title: "", ref: "" };
          function send(extra) {
            var p = new URLSearchParams(extra);
            p.set("url", state.url); p.set("action_name", state.title); p.set("urlref", state.ref);
            fetch("/stats/matomo.php?" + p.toString());
          }
          function run(c) {
            var name = c[0];
            if (name === "setCustomUrl") state.url = c[1];
            else if (name === "setDocumentTitle") state.title = c[1];
            else if (name === "setReferrerUrl") state.ref = c[1];
            else if (name === "trackPageView") send({ rec: "1" });
            else if (name === "trackEvent") send({ rec: "1", e_c: c[1], e_a: c[2], e_n: c[3] || "" });
            else if (name === "optUserOut") send({ opt: "out" });
          }
          window._paq = { push: function (c) { run(c); } };
          for (var i = 0; i < q.length; i++) run(q[i]);
        })();`,
    }),
  );
  await page.route("**/stats/matomo.php*", (route) => {
    hits.push({ url: route.request().url() });
    return route.fulfill({ status: 204, body: "" });
  });
  return { requests, hits };
}

const events = (hits: Hit[]) =>
  hits
    .map((hit) => new URL(hit.url).searchParams)
    .filter((p) => p.has("e_c"))
    .map((p) => [p.get("e_c"), p.get("e_a"), p.get("e_n")].filter(Boolean).join("/"));

const banner = (page: Page) => page.getByRole("region", { name: "Mesure d'audience" });

test("FE-09: no request to /stats before a choice, and none after Refuser", async ({ page }) => {
  const { requests } = await stubMatomo(page);
  await page.goto("/fr/services");
  await expect(banner(page)).toBeVisible();
  await page.goto("/fr/contact");
  expect(requests).toEqual([]);

  await banner(page).getByRole("button", { name: "Refuser" }).click();
  await expect(banner(page)).toBeHidden();
  await page.goto("/fr/zones");
  await page.goto("/fr/commander");
  await expect(banner(page)).toBeHidden();
  expect(requests).toEqual([]);
  expect(await page.evaluate(() => "_paq" in window)).toBe(false);
});

test("FE-09: the banner has two equal buttons, a link to the cookies page, and does not take focus", async ({
  page,
}) => {
  await stubMatomo(page);
  await page.goto("/fr");
  const region = banner(page);
  await expect(region).toBeVisible();
  expect(await page.evaluate(() => document.activeElement?.tagName)).toBe("BODY");
  const [accept, refuse] = await Promise.all([
    region.getByRole("button", { name: "Accepter" }).evaluate((el) => el.className),
    region.getByRole("button", { name: "Refuser" }).evaluate((el) => el.className),
  ]);
  expect(accept).toBe(refuse);
  await expect(region.getByRole("link", { name: "En savoir plus" })).toHaveAttribute(
    "href",
    "/fr/legal/cookies",
  );
  expect(await region.locator("input").count()).toBe(0);
});

test("FE-09: after Accepter matomo.js loads and the hits carry no query string, no code", async ({
  page,
}) => {
  const { requests, hits } = await stubMatomo(page);
  await page.goto("/fr/suivi/FG-AAAA-BBBB?code=FG-AAAA-BBBB&utm=x#top");
  await expect(banner(page)).toBeVisible();
  expect(requests).toEqual([]);
  await banner(page).getByRole("button", { name: "Accepter" }).click();
  await expect.poll(() => hits.length).toBeGreaterThan(0);
  expect(requests.some((url) => new URL(url).pathname === "/stats/matomo.js")).toBe(true);

  await page.goto("/fr/services?foo=bar");
  await expect.poll(() => hits.length).toBeGreaterThan(1);
  for (const hit of hits) {
    const params = new URL(hit.url).searchParams;
    const url = params.get("url") ?? "";
    expect(url, hit.url).not.toContain("?");
    expect(url, hit.url).not.toContain("#");
    expect(hit.url).not.toMatch(/FG-[A-Z0-9]{4}-[A-Z0-9]{4}/);
    expect(params.get("urlref") ?? "", hit.url).not.toContain("?");
    expect(params.get("action_name") ?? "", hit.url).not.toContain("?");
  }
  const urls = hits.map((hit) => new URL(hit.url).searchParams.get("url"));
  expect(urls[0]).toMatch(/\/fr\/suivi$/);
  expect(urls).toContainEqual(expect.stringMatching(/\/fr\/services$/));
  // The choice is remembered: no banner on the next page.
  await expect(banner(page)).toBeHidden();
});

test("FE-09: the account, merchant, sign-in and recipient pages send nothing, even after Accepter", async ({
  page,
}) => {
  const { hits } = await stubMatomo(page);
  await page.goto("/fr/services");
  await banner(page).getByRole("button", { name: "Accepter" }).click();
  await expect.poll(() => hits.length).toBeGreaterThan(0);
  const before = hits.length;
  for (const path of ["/fr/connexion", "/fr/compte", "/fr/pro", "/fr/d/abc123token"]) {
    await page.goto(path);
    await page.waitForTimeout(300);
  }
  expect(hits.length).toBe(before);
});

test("FE-09: order steps and the created order are measured, with no amount and no code", async ({
  page,
}) => {
  const { hits } = await stubMatomo(page);
  await page.goto("/fr/commander/expediteur");
  await banner(page).getByRole("button", { name: "Accepter" }).click();
  await expect.poll(() => events(hits)).toContain("commande/etape/expediteur");

  await start(page);
  await toReview(page);
  await payAndAccept(page);
  await page.getByRole("button", { name: "Valider la commande" }).click();
  await expect(page).toHaveURL(/\/commander\/code$/);
  await page.getByRole("textbox", { name: "Code à 6 chiffres" }).fill(FIRST_CODE);
  await page.getByRole("button", { name: "Vérifier" }).click();
  await expect(page).toHaveURL(/\/commander\/confirmation\?n=FG-/);
  await expect.poll(() => events(hits)).toContain("commande/creee");

  const seen = events(hits);
  for (const step of ["expediteur", "destinataire", "colis", "service", "verification", "code"]) {
    expect(seen, step).toContain(`commande/etape/${step}`);
  }
  expect(seen.filter((e) => e === "commande/creee")).toHaveLength(1);
  // A reload of the confirmation is not a second order.
  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await page.waitForTimeout(400);
  expect(events(hits).filter((e) => e === "commande/creee")).toHaveLength(1);
  // CLX1: the confirmation opened from the e-mail, in a new tab, is not a second order either.
  const mail = await page.context().newPage();
  const fromMail = await stubMatomo(mail);
  await mail.goto(`${new URL(page.url()).pathname}${new URL(page.url()).search}&from=email`);
  await expect(mail.getByRole("link", { name: "Suivre ma livraison" })).toBeVisible();
  await expect.poll(() => fromMail.hits.length).toBeGreaterThan(0);
  expect(events(fromMail.hits)).not.toContain("commande/creee");
  await mail.close();
  for (const hit of hits) {
    expect(hit.url).not.toMatch(/FG-[A-Z0-9]{4}-[A-Z0-9]{4}|\?n=|20 000 000|20000000|%2B216/);
    const params = new URL(hit.url).searchParams;
    expect(params.get("url") ?? "").not.toContain("?");
  }
});

test("FE-09: Gérer les cookies then Refuser stops new hits, with no reload", async ({ page }) => {
  const { hits } = await stubMatomo(page);
  await page.goto("/fr/services");
  await banner(page).getByRole("button", { name: "Accepter" }).click();
  await expect.poll(() => hits.length).toBeGreaterThan(0);

  await page.getByRole("button", { name: "Gérer les cookies" }).click();
  await expect(banner(page)).toBeVisible();
  await expect(banner(page)).toBeFocused();
  await banner(page).getByRole("button", { name: "Refuser" }).click();
  await expect(banner(page)).toBeHidden();
  await expect(page.getByRole("button", { name: "Gérer les cookies" })).toBeFocused();
  const stored = await page.evaluate(() => localStorage.getItem("fg.consent.v1"));
  expect(JSON.parse(stored ?? "{}").analytics).toBe(false);

  const before = hits.length;
  // Client-side navigations after the withdrawal, then a full load.
  await page.getByRole("link", { name: "Confidentialité" }).click();
  await expect(page).toHaveURL(/\/fr\/legal\/confidentialite$/);
  await page.goto("/fr/zones");
  await page.waitForTimeout(400);
  expect(hits.length).toBe(before);
  expect(hits.some((hit) => new URL(hit.url).searchParams.has("opt"))).toBe(false);
  // The stub writes no cookie; the real tracker's would be named mtm_* or _pk_* (no optUserOut is ever sent, above).
  const matomoCookies = (await page.context().cookies()).filter((c) => /^(mtm_|_pk_)/.test(c.name));
  expect(matomoCookies).toEqual([]);

  // Accepting again after a reload measures again (no opt-out left behind).
  await page.reload();
  await page.getByRole("button", { name: "Gérer les cookies" }).click();
  await banner(page).getByRole("button", { name: "Accepter" }).click();
  await expect.poll(() => hits.length).toBeGreaterThan(before);
});

test("FE-09: an expired choice (older than 6 months) asks again", async ({ page }) => {
  const { requests } = await stubMatomo(page);
  await page.addInitScript(() =>
    localStorage.setItem(
      "fg.consent.v1",
      JSON.stringify({ analytics: true, at: "2020-01-01T00:00:00.000Z" }),
    ),
  );
  await page.goto("/fr/services");
  await expect(banner(page)).toBeVisible();
  expect(requests).toEqual([]);
});

test("FE-09: a corrupted stored choice is no consent", async ({ page }) => {
  const { requests } = await stubMatomo(page);
  await page.addInitScript(() => localStorage.setItem("fg.consent.v1", "{broken"));
  await page.goto("/fr/services");
  await expect(banner(page)).toBeVisible();
  expect(requests).toEqual([]);
});

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`FE-09: banner axe clean, no horizontal scroll (${locale.code}, ${viewport.width} px)`, async ({
      page,
    }) => {
      await stubMatomo(page);
      await page.setViewportSize(viewport);
      await page.goto(`/${locale.code}/services`);
      await expect(page.locator('[role="region"][tabindex="-1"]')).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      expect(await axe(page)).toEqual([]);
      expect(await noOverflow(page)).toBeLessThanOrEqual(0);
      await expect(page.locator("html")).toHaveAttribute("dir", locale.dir);
    });
  }
}
