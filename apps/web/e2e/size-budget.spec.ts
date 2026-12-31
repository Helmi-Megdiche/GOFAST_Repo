import type { Page } from "@playwright/test";
import { expect, test } from "./texts";

/**
 * What a first visit may cost on a phone, with an empty cache. A page that grows past its line fails: find
 * what was added before you raise a number, and say why in the pull request.
 * `kb` is the transferred size (compressed, headers included), `requests` counts every request.
 * The processor is slowed 4 times: a shift that a fast machine hides shows on every machine.
 * Each limit is what the page measured plus about 5 % (requests: plus 3); `cls` is the shift
 * a page may reach.
 */
const BUDGETS = [
  { path: "/fr", kb: 625, requests: 31, cls: 0.05 },
  { path: "/ar", kb: 825, requests: 32, cls: 0.05 },
  { path: "/fr/services", kb: 595, requests: 35, cls: 0.05 },
  { path: "/fr/suivi", kb: 705, requests: 49, cls: 0.05 },
  { path: "/fr/connexion", kb: 660, requests: 49, cls: 0.05 },
  // 0.115: the price box moves down when the form replaces "loading your order". To bring under 0.05 with the
  // loading states of the order flow.
  { path: "/fr/commander/expediteur", kb: 615, requests: 37, cls: 0.12 },
] as const;

test.use({ viewport: { width: 360, height: 780 }, isMobile: true, hasTouch: true });

type Loaded = { url: string; type: string; bytes: number };

/** Opens the page and returns its requests, once React runs and no request has been running for a second. */
async function firstLoad(page: Page, path: string): Promise<Loaded[]> {
  const cdp = await page.context().newCDPSession(page);
  const requests = new Map<string, Loaded>();
  const running = new Set<string>();
  let last = Date.now();
  cdp.on("Network.requestWillBeSent", ({ requestId, request, type }) => {
    requests.set(requestId, { url: request.url, type: type ?? "Other", bytes: 0 });
    running.add(requestId);
    last = Date.now();
  });
  const end = (requestId: string, bytes: number) => {
    const request = requests.get(requestId);
    if (request) request.bytes = bytes;
    running.delete(requestId);
    last = Date.now();
  };
  cdp.on("Network.loadingFinished", (e) => end(e.requestId, e.encodedDataLength));
  cdp.on("Network.loadingFailed", (e) => end(e.requestId, 0));
  await cdp.send("Network.enable");
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  await page.addInitScript(() => {
    const shifts = window as unknown as { __cls: number };
    shifts.__cls = 0;
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as (PerformanceEntry & {
        value: number;
        hadRecentInput: boolean;
      })[])
        if (!entry.hadRecentInput) shifts.__cls += entry.value;
    }).observe({ type: "layout-shift", buffered: true });
  });
  await page.goto(path, { waitUntil: "load" });
  // React runs first: it asks for the pages of the visible links, which count too.
  await page.waitForFunction(() =>
    Object.keys(document.querySelector("header a") ?? {}).some((key) => key.startsWith("__react")),
  );
  await page.evaluate(() => new Promise((idle) => requestIdleCallback(idle)));
  last = Date.now();
  await expect.poll(() => running.size === 0 && Date.now() - last > 1000).toBe(true);
  return [...requests.values()];
}

for (const budget of BUDGETS) {
  test(`size budget of a first visit: ${budget.path}`, async ({ page }) => {
    const requests = await firstLoad(page, budget.path);
    const kb = Math.round(requests.reduce((sum, r) => sum + r.bytes, 0) / 1024);
    const cls = await page.evaluate(() => (window as unknown as { __cls: number }).__cls);
    const heaviest = [...requests]
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, 8)
      .map((r) => `${Math.round(r.bytes / 1024)} KB ${r.type} ${new URL(r.url).pathname}`);
    const seen = `${budget.path}: ${kb} KB, ${requests.length} requests, CLS ${cls.toFixed(3)}`;
    console.log(seen);
    const detail = [seen, ...heaviest].join("\n");
    expect.soft(kb, detail).toBeLessThanOrEqual(budget.kb);
    expect.soft(requests.length, detail).toBeLessThanOrEqual(budget.requests);
    expect.soft(cls, detail).toBeLessThanOrEqual(budget.cls);
  });
}

/** Family and style of each font file the page took, and how many files that was. */
async function fontsOf(page: Page, path: string) {
  const requests = await firstLoad(page, path);
  const loaded = await loadedFonts(page);
  return { files: requests.filter((r) => r.type === "Font").length, loaded };
}

const loadedFonts = (page: Page) =>
  page.evaluate(async () => {
    await document.fonts.ready;
    return [...document.fonts]
      .filter((f) => f.status === "loaded")
      .map((f) => `${f.family.replaceAll('"', "")} ${f.style}`)
      .sort();
  });

test("the home page loads only the font files its text uses", async ({ page }) => {
  const { files, loaded } = await fontsOf(page, "/fr");
  // One line per file: Poppins 700 and 800 italic (true italics, never slanted by the browser), 600 and 700.
  expect(loaded).toEqual([
    "Inter normal",
    "JetBrains Mono normal",
    "Poppins italic",
    "Poppins italic",
    "Poppins normal",
    "Poppins normal",
  ]);
  // None was fetched for nothing.
  expect(files).toBe(loaded.length);
});

test("the Arabic word of the language switcher does not load the whole Arabic font; other Arabic text does", async ({
  page,
}) => {
  const { loaded } = await fontsOf(page, "/fr/commander/expediteur");
  // Closed on a phone (O2), the languages cost no font at all, even if the browser measures them.
  await page
    .locator("header details")
    .getByRole("link", { includeHidden: true })
    .last()
    .evaluate((link) => link.getBoundingClientRect().width);
  expect(loaded.filter((f) => /arabic/i.test(f))).toEqual([]);
  expect((await loadedFonts(page)).filter((f) => /arabic/i.test(f))).toEqual([]);
  await page.locator("header summary").click();
  // Noto Sans Arabic here: the label has a letter its small file lacks. Cut it again (src/app/font-files/README.md).
  await expect
    .poll(async () => (await loadedFonts(page)).filter((f) => /arabic/i.test(f)))
    .toEqual(["arabicSwitcher normal"]);

  // A name or an address typed in Arabic on a French page keeps the site's Arabic font.
  await page.getByRole("main").getByRole("textbox").first().fill("أمل بن صالح");
  await expect.poll(() => loadedFonts(page)).toContain("Noto Sans Arabic normal");
});

/** SEC4 R101: the common passwords are read only when a new password is typed. "1q2w3e4r5t" is one of them. */
for (const path of ["/fr", "/fr/connexion", "/fr/inscription"])
  test(`SEC4 R101: the first load of ${path} does not carry the common passwords`, async ({
    page,
    request,
  }) => {
    const scripts = (await firstLoad(page, path)).filter((r) => r.type === "Script");
    expect(scripts.length).toBeGreaterThan(0);
    for (const { url } of scripts)
      expect((await (await request.get(url)).text()).includes("1q2w3e4r5t"), url).toBe(false);
  });
