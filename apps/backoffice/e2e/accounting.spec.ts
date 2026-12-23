import { expect, test, type Page } from "@playwright/test";
import { LOCALES, VIEWPORTS, apiError, checkPage, fakeApi, me, stallBody } from "./helpers";

// INV9 FIN-09 DR02 DR26 (A24 Comptabilité), against a faked /v1: the accountant export of INV6.

type Role = Parameters<typeof me>[0] & string;
const PATH = "/v1/accounting-export";

/** Signs a role in; the export answers a CSV, or the given refusal. `asked` holds every query sent to the export. */
async function signIn(page: Page, role: Role, refusal?: { status: number; body: unknown }) {
  const fake = await fakeApi(page, { me: me(role) });
  const asked: Record<string, string>[] = [];
  // Registered after the fake, so it answers first.
  await page.route(`**${PATH}**`, (route) => {
    const query = Object.fromEntries(new URL(route.request().url()).searchParams);
    asked.push(query);
    if (refusal)
      return route.fulfill({
        status: refusal.status,
        contentType: "application/json",
        body: JSON.stringify(refusal.body),
      });
    return route.fulfill({
      status: 200,
      contentType: "text/csv; charset=utf-8",
      headers: {
        "content-disposition": `attachment; filename="gofast-${query.kind}-${query.from}-${query.to}.csv"`,
      },
      body: "number\r\n",
    });
  });
  return { fake, asked };
}

const today = () =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Tunis",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());

const KINDS = [
  ["invoices", "Factures"],
  ["creditNotes", "Avoirs"],
  ["payments", "Règlements"],
  ["refunds", "Remboursements"],
] as const;

const button = (page: Page, name: string) => page.locator("main").getByRole("button", { name });
const period = async (page: Page, from: string, to: string) => {
  await page.getByLabel("Du", { exact: true }).fill(from);
  await page.getByLabel("Au", { exact: true }).fill(to);
};

test("FIN-09 DR26: the accountant downloads each kind for the current month, under the API's file name", async ({
  page,
}) => {
  const { fake, asked } = await signIn(page, "accountant");
  await page.goto("/fr/comptabilite");
  await expect(page.locator("main h1")).toHaveText("Comptabilité");
  await expect(page.getByRole("heading", { name: "Export expert-comptable" })).toBeVisible();
  const from = `${today().slice(0, 8)}01`;
  await expect(page.getByLabel("Du", { exact: true })).toHaveValue(from);
  await expect(page.getByLabel("Au", { exact: true })).toHaveValue(today());
  for (const [kind, name] of KINDS) {
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      button(page, name).click(),
    ]);
    expect(download.suggestedFilename()).toBe(`gofast-${kind}-${from}-${today()}.csv`);
    expect(asked.at(-1)).toEqual({ kind, from, to: today() });
  }
  expect(asked).toHaveLength(KINDS.length);
  expect(fake.unexpected).toEqual([]);
});

test("FIN-09 DR26: 367 days is refused on the Au field with no call, 366 days is sent", async ({
  page,
}) => {
  const { asked } = await signIn(page, "accountant");
  await page.goto("/fr/comptabilite");
  await period(page, "2026-01-01", "2027-01-02");
  await button(page, "Factures").click();
  const to = page.getByLabel("Au", { exact: true });
  await expect(to).toHaveAttribute("aria-invalid", "true");
  await expect(to).toHaveAccessibleDescription("La période ne peut pas dépasser 366 jours.");
  await expect(to).toBeFocused();
  // To before from.
  await period(page, "2026-02-02", "2026-02-01");
  await button(page, "Factures").click();
  await expect(to).toHaveAccessibleDescription(
    "La date de fin doit être égale ou postérieure à la date de début.",
  );
  await page.getByLabel("Du", { exact: true }).fill("");
  await button(page, "Factures").click();
  await expect(to).toHaveAccessibleDescription("Choisissez deux dates valides.");
  expect(asked).toEqual([]);

  await period(page, "2026-01-01", "2027-01-01");
  await expect(to).not.toHaveAttribute("aria-invalid", "true");
  await Promise.all([page.waitForEvent("download"), button(page, "Factures").click()]);
  expect(asked).toEqual([{ kind: "invoices", from: "2026-01-01", to: "2027-01-01" }]);
});

test("FIN-09: an export that stalls has a minute, then the screen says it failed and can be asked again", async ({
  page,
}) => {
  await signIn(page, "accountant");
  await stallBody(page, PATH);
  await page.clock.install();
  await page.goto("/fr/comptabilite");
  const invoices = page.getByRole("button", { name: "Factures", exact: true });
  await invoices.click();
  await expect(invoices).toHaveAttribute("aria-busy", "true");
  // A big file on a slow line: the 10 s of the other calls must not cut it.
  await page.clock.runFor(59_000);
  await expect(invoices).toHaveAttribute("aria-busy", "true");
  await page.clock.runFor(2_000);
  await expect(page.locator("main").getByRole("alert")).toBeVisible();
  await expect(invoices).toHaveAttribute("aria-busy", "false");
});

test("FIN-09 DR26: a 400 tooLong of the API is shown on the Au field", async ({ page }) => {
  const { asked } = await signIn(page, "accountant", {
    status: 400,
    body: {
      error: {
        code: "VALIDATION_FAILED",
        message: "SERVER TEXT, never shown",
        fields: [{ name: "to", reason: "tooLong" }],
        trace_id: "tr-e2e",
      },
    },
  });
  await page.goto("/fr/comptabilite");
  await button(page, "Règlements").click();
  await expect(page.getByLabel("Au", { exact: true })).toHaveAccessibleDescription(
    "La période ne peut pas dépasser 366 jours.",
  );
  expect(asked).toHaveLength(1);
  await expect(page.getByText("SERVER TEXT")).toHaveCount(0);
});

for (const status of [403, 500]) {
  test(`FIN-09: a ${status} of the export shows a general error line and downloads nothing`, async ({
    page,
  }) => {
    const reply = apiError(status, "X") as { status: number; body: unknown };
    await signIn(page, "accountant", reply);
    let downloads = 0;
    page.on("download", () => downloads++);
    await page.goto("/fr/comptabilite");
    await button(page, "Factures").click();
    await expect(page.locator("main").getByRole("alert")).toHaveText(
      "L'export a échoué. Réessayez.",
    );
    expect(downloads).toBe(0);
  });
}

for (const role of ["management", "operations", "admin"] as const) {
  test(`FIN-09 DR26: ${role} opens Comptabilité, sees no export and the export is never asked`, async ({
    page,
  }) => {
    const { fake, asked } = await signIn(page, role);
    await page.goto("/fr/comptabilite");
    await expect(page.locator("main h1")).toHaveText("Comptabilité");
    await expect(page.getByText("Le journal comptable viendra plus tard.")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Export expert-comptable" })).toHaveCount(0);
    await expect(page.locator("main").getByRole("button")).toHaveCount(0);
    expect(asked).toEqual([]);
    expect(fake.unexpected).toEqual([]);
  });
}

test("FIN-09 DR02: agent, logistics, customer service and cashier get no access, and the export is never asked", async ({
  page,
}) => {
  for (const role of ["agent", "logistics", "customer_service", "cashier"] as const) {
    const { asked } = await signIn(page, role);
    await page.goto("/fr/comptabilite");
    await expect(page.locator("main h1")).toHaveText("Accès refusé");
    await expect(
      page
        .getByRole("navigation", { name: "Back-office" })
        .getByRole("link", { name: "Comptabilité" }),
    ).toHaveCount(0);
    expect(asked).toEqual([]);
    await page.unroute("**/v1/**");
    await page.unroute(`**${PATH}**`);
  }
});

for (const locale of LOCALES.filter((l) => l.code !== "en")) {
  for (const viewport of VIEWPORTS) {
    test(`FIN-09 A24 in ${locale.code} at ${viewport.width}px: lang, dir, no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const { fake } = await signIn(page, "accountant");
      await page.goto(`/${locale.code}/comptabilite`);
      await expect(page.locator('input[type="date"]')).toHaveCount(2);
      await checkPage(page, locale);
      const shots = process.env.SHOTS_DIR ?? "test-results/shots";
      await page.screenshot({
        path: `${shots}/A24-${locale.code}-${viewport.width}.png`,
        fullPage: true,
      });
      expect(fake.unexpected).toEqual([]);
    });
  }
}
