import { expect, test, type Page } from "@playwright/test";
import { messages } from "@fastgo/i18n";
import { pressBack } from "./back";
import { LOCALES, VIEWPORTS, checkPage, fakeApi, me, type Call } from "./helpers";
import {
  DUE_LATE,
  DUE_NEW,
  LOADS,
  MARSA_RECURRING,
  MERCHANTS,
  RECURRING,
  RR_LAC,
  RR_YASMINE,
  SAFA,
  YASMINE,
  YASMINE_SHOP,
  AMAL,
  ZINA,
} from "./recurring-fixtures";
import { DAY, LAC, QUEUE, R_LAC, R_MARSA, ZONES, refusal, summary } from "./rounds-fixtures";

// GES-09 A07 DR07 DR08 DR18: the recurring rounds, what is due on a day and the load of the zones, against a faked /v1.

const fr = messages.fr.backoffice.rounds;
const rec = fr.recurring;
type Reply = { status: number; body?: unknown };
type Over = {
  role?: string;
  due?: () => Reply;
  loads?: () => Reply;
  recurring?: () => Reply;
  merchants?: () => Reply;
  write?: (call: Call, n: number) => Reply | undefined;
};
const ok = (body: unknown): Reply => ({ status: 200, body });

const setup = async (page: Page, over: Over = {}) => {
  await page.clock.setFixedTime(`${DAY}T08:00:00Z`);
  const rounds: Record<string, typeof MARSA_RECURRING> = {
    [R_LAC]: LAC,
    [R_MARSA]: MARSA_RECURRING,
  };
  let writes = 0;
  return fakeApi(page, {
    me: me(over.role ?? "logistics"),
    queue: { status: 200, body: QUEUE },
    zones: { status: 200, body: ZONES },
    handlers: [
      (call) => {
        if (call.method !== "GET") return over.write?.(call, writes++);
        if (call.path === "/v1/rounds")
          return ok({ day: DAY, items: Object.values(rounds).map(summary) });
        if (call.path === "/v1/recurring-rounds/due")
          return over.due?.() ?? ok({ day: DAY, items: [DUE_NEW, DUE_LATE] });
        if (call.path === "/v1/zones/load") return over.loads?.() ?? ok({ day: DAY, items: LOADS });
        if (call.path === "/v1/recurring-rounds") return over.recurring?.() ?? ok(RECURRING);
        if (call.path === "/v1/recurring-rounds/merchants")
          return over.merchants?.() ?? ok(MERCHANTS);
        const one = /^\/v1\/rounds\/([^/]+)$/.exec(call.path);
        if (one && rounds[one[1]!]) return ok(rounds[one[1]!]);
        return undefined;
      },
    ],
  });
};
const open = async (page: Page, query = `jour=${DAY}`, locale = "fr") => {
  await page.goto(`/${locale}/tournees?${query}`);
  await expect(page.locator("main h1")).toBeVisible();
};
type Api = Awaited<ReturnType<typeof fakeApi>>;
const writes = (api: Api) => api.calls.filter((c) => c.method !== "GET");
const reads = (api: Api, path: string) => api.calls.filter((c) => c.path === path).length;
const notice = (page: Page) => page.locator('main [aria-live="polite"]').first();
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const box = (page: Page, name: string) => page.getByRole("checkbox", { name, exact: true });
const dueList = (page: Page) => page.getByRole("list", { name: rec.due.label });
const loadPanel = (page: Page) => page.getByRole("region", { name: fr.load.title });

for (const locale of ["fr", "ar", "en"] as const) {
  for (const viewport of VIEWPORTS) {
    test(`GES-09 A07 due cards, load, list and form in ${locale} at ${viewport.width}px: no horizontal scroll, axe`, async ({
      page,
    }) => {
      const l = LOCALES.find((x) => x.code === locale)!;
      const t = messages[locale].backoffice.rounds;
      await page.setViewportSize(viewport);
      const api = await setup(page);
      await open(page, `jour=${DAY}`, locale);
      await expect(page.getByRole("list", { name: t.recurring.due.label })).toBeVisible();
      await expect(page.getByRole("region", { name: t.load.title })).toContainText("30");
      await checkPage(page, l);
      await button(page, t.recurring.button).click();
      await expect(page.getByRole("list", { name: t.recurring.manage.label })).toBeVisible();
      await checkPage(page, l);
      await button(page, t.recurring.create).click();
      await expect(page.getByRole("checkbox", { name: "Librairie Safa" })).toBeVisible();
      await button(page, t.recurring.form.create).click();
      await expect(page.getByText(t.recurring.form.merchantsRequired)).toBeVisible();
      await checkPage(page, l);
      expect(api.unexpected).toEqual([]);
    });
  }
}

test("GES-09 A07 the due cards say the days, the average and what waits", async ({ page }) => {
  await setup(page);
  await open(page);
  const [made, late] = [
    dueList(page).getByRole("listitem").nth(0),
    dueList(page).getByRole("listitem").nth(1),
  ];
  await expect(made).toContainText("Tournée Boutique Yasmine, récurrente");
  await expect(made).toContainText("Tous les jours, 11 h 00, 12 colis en moyenne");
  await expect(made).toContainText("Planifiée");
  await expect(made).toContainText("2 commandes à collecter");
  await expect(late).toContainText("lun., mer., ven.");
  await expect(late).not.toContainText("en moyenne");
  await expect(late).not.toContainText("Planifiée");
  await expect(late).toContainText("1 commande à collecter");
  // The round made from it says so in words.
  await expect(page.getByRole("button", { name: /^La Marsa, .*récurrente$/ })).toBeVisible();
});

test("GES-09 A07 DR08 prepares the round of the day from its card", async ({ page }) => {
  const api = await setup(page, {
    due: () => ok({ day: DAY, items: [{ ...DUE_NEW, waiting_count: 53 }] }),
    write: () => ({ status: 201, body: MARSA_RECURRING }),
  });
  await open(page);
  await button(page, rec.due.prepare).click();
  await expect(page.getByRole("textbox", { name: fr.editor.name })).toHaveValue(YASMINE.name);
  await expect(page.getByLabel(fr.editor.date)).toBeDisabled();
  await expect(page.getByLabel(fr.editor.date)).toHaveValue(DAY);
  await expect(page.getByLabel(fr.editor.time)).toHaveValue("11:00");
  await expect(page.getByText("51 commandes en attente ne tiennent pas")).toBeVisible();
  // Nothing typed: nothing to lose.
  await button(page, fr.editor.cancel).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await button(page, rec.due.prepare).click();
  await button(page, fr.editor.create).click();
  await expect(notice(page)).toContainText(fr.result.created);
  expect(writes(api)[0]!.body).toEqual({
    name: YASMINE.name,
    start_at: "2026-12-24T10:00:00.000Z",
    stops: DUE_NEW.stops.map((s) => ({ order_id: s.order_id, leg: "pickup" })),
    recurring_round_id: RR_YASMINE,
  });
});

for (const reason of ["notDue", "alreadyMade"] as const) {
  test(`GES-09 A07 a day refused as ${reason} is read again`, async ({ page }) => {
    const api = await setup(page, {
      write: () => refusal(409, "recurring_round_id", reason),
    });
    await open(page);
    await button(page, rec.due.prepare).click();
    const before = reads(api, "/v1/recurring-rounds/due");
    await button(page, fr.editor.create).click();
    await expect(notice(page)).toContainText(fr.refusals[reason]);
    await expect.poll(() => reads(api, "/v1/recurring-rounds/due")).toBeGreaterThan(before);
  });
}

test("GES-09 A07 DR08 adds the late orders after the stops of the round", async ({ page }) => {
  const api = await setup(page, { write: () => ({ status: 200, body: MARSA_RECURRING }) });
  await open(page);
  await button(page, rec.due.add).click();
  await expect(page.getByRole("heading", { name: /Modifier la tournée/ })).toBeVisible();
  // It stays on its day.
  await expect(page.getByLabel(fr.editor.date)).toBeDisabled();
  // The added stop is unsaved work.
  await button(page, fr.editor.cancel).click();
  await expect(page.getByRole("dialog")).toContainText(fr.leave.title);
  await button(page, fr.leave.keep).click();
  await button(page, fr.editor.save).click();
  await expect(notice(page)).toContainText(fr.result.saved);
  const [put] = writes(api);
  expect(put!.method).toBe("PUT");
  expect(put!.path).toBe(`/v1/rounds/${R_MARSA}`);
  expect(put!.body).toEqual({
    name: MARSA_RECURRING.name,
    start_at: "2026-12-24T15:00:00.000Z",
    revision: 1,
    stops: [...MARSA_RECURRING.stops, ...DUE_LATE.stops].map((s) => ({
      order_id: s.order_id,
      leg: s.leg,
    })),
  });
});

test("GES-09 A07 the due list failing leaves the rounds, with its own retry", async ({ page }) => {
  let n = 0;
  await setup(page, {
    due: () => (n++ === 0 ? { status: 500, body: {} } : ok({ day: DAY, items: [DUE_NEW] })),
  });
  await open(page);
  await expect(page.getByRole("button", { name: /^Lac, 14/ })).toBeVisible();
  await expect(page.getByText(rec.due.error)).toBeVisible();
  await button(page, fr.retry).click();
  await expect(dueList(page)).toBeVisible();
});

test("GES-09 A07 DR18 the load of the zones, the fullest first, warns only", async ({ page }) => {
  await setup(page);
  await open(page);
  const rows = loadPanel(page).getByRole("listitem");
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText("La Marsa, 20 arrêts sur 20");
  await expect(rows.nth(0)).toContainText("Capacité atteinte");
  await expect(rows.nth(1)).toContainText("Lac, 26 arrêts sur 30");
  await expect(rows.nth(1)).toContainText("Capacité basse");
  await expect(rows.nth(2)).not.toContainText("Capacité");
  await expect(loadPanel(page)).toContainText(fr.load.warns);
});

test("GES-09 A07 no capacity links to Zones; a failed load leaves the rounds", async ({ page }) => {
  let n = 0;
  await setup(page, {
    loads: () => (n++ === 0 ? { status: 500, body: {} } : ok({ day: DAY, items: [LOADS[3]] })),
  });
  await open(page);
  await expect(loadPanel(page)).toContainText(fr.load.error);
  await expect(page.getByRole("button", { name: /^Lac, 14/ })).toBeVisible();
  await loadPanel(page).getByRole("button", { name: fr.retry }).click();
  await expect(loadPanel(page).getByRole("link", { name: "Zones" })).toHaveAttribute(
    "href",
    "/fr/zones",
  );
});

test("GES-09 A07 DR07 DR18 an agent reads: no action, no zone load", async ({ page }) => {
  const api = await setup(page, { role: "agent" });
  await open(page);
  await expect(dueList(page)).toBeVisible();
  for (const name of [rec.due.prepare, rec.due.add, fr.create])
    await expect(button(page, name)).toHaveCount(0);
  await button(page, rec.button).click();
  await expect(page.getByRole("list", { name: rec.manage.label })).toBeVisible();
  for (const name of [rec.create, rec.manage.edit, rec.manage.stop])
    await expect(page.getByRole("button", { name })).toHaveCount(0);
  expect(reads(api, "/v1/zones/load")).toBe(0);
  expect(reads(api, "/v1/recurring-rounds/merchants")).toBe(0);
  expect(writes(api)).toEqual([]);
  expect(api.unexpected).toEqual([]);
});

test("GES-09 A07 the management view has its address, and Back leaves it", async ({ page }) => {
  await setup(page);
  await open(page);
  await button(page, rec.button).click();
  await expect(page).toHaveURL(/vue=recurrentes/);
  await expect(page.getByRole("list", { name: rec.manage.label })).toContainText(
    "Atelier Amal, Parfums Zina",
  );
  await page.goBack();
  await expect(dueList(page)).toBeVisible();
});

test("GES-09 A07 #668 the Back button pressed twice on a begun recurring round keeps it and asks", async ({
  page,
}) => {
  await setup(page);
  await open(page);
  await button(page, rec.button).click();
  await button(page, rec.create).click();
  await page.getByLabel(rec.form.time).fill("17:30");
  await pressBack(page, 2);
  await expect(page.getByRole("dialog")).toContainText(fr.leave.title);
  await button(page, fr.leave.keep).click();
  await expect(page.getByLabel(rec.form.time)).toHaveValue("17:30");
  await expect(page).toHaveURL(/vue=recurrentes/);
});

test("GES-09 A07 DR08 RV-39 creates a recurring round, the same key after a lost answer", async ({
  page,
}) => {
  const api = await setup(page, {
    write: (_, n) => (n === 0 ? { status: 500, body: {} } : { status: 201, body: YASMINE }),
  });
  await open(page, "vue=recurrentes");
  await button(page, rec.create).click();
  await button(page, rec.form.create).click();
  await expect(page.getByRole("textbox", { name: fr.editor.name })).toBeFocused();
  await page.getByRole("textbox", { name: fr.editor.name }).fill("Marsa soir");
  await page.getByLabel(rec.form.time).fill("17:30");
  await button(page, rec.everyDay).click();
  await box(page, rec.days.long["7"]).uncheck();
  await page.locator("main").getByRole("searchbox").fill("safa");
  await expect(page.getByRole("checkbox", { name: AMAL.name })).toHaveCount(0);
  await box(page, SAFA.name).check();
  await button(page, rec.form.create).click();
  await expect(page.getByText(fr.refusals.unavailable)).toBeVisible();
  await expect(page.getByRole("textbox", { name: fr.editor.name })).toBeDisabled();
  await button(page, fr.editor.resend).click();
  await expect(notice(page)).toContainText(rec.result.created);
  const [first, second] = writes(api);
  expect(first!.body).toEqual({
    name: "Marsa soir",
    weekdays: [1, 2, 3, 4, 5, 6],
    start_time: "17:30",
    company_ids: [SAFA.company_id],
  });
  expect(second!.body).toEqual(first!.body);
  expect(second!.headers["idempotency-key"]).toBe(first!.headers["idempotency-key"]);
});

test("GES-09 A07 changes one: a suspended merchant stays ticked, the revision is sent", async ({
  page,
}) => {
  const api = await setup(page, {
    write: (_, n) =>
      n === 0 ? refusal(422, "company_ids.1", "notAMerchant") : { status: 200, body: YASMINE },
  });
  await open(page, "vue=recurrentes");
  await button(page, "Modifier la tournée récurrente Lac matin").click();
  await expect(box(page, ZINA.name)).toBeChecked();
  await box(page, YASMINE_SHOP.name).check();
  await button(page, fr.editor.save).click();
  await expect(page.locator("main").getByRole("alert")).toContainText(
    `${ZINA.name} n'est plus un commerçant actif`,
  );
  await box(page, ZINA.name).uncheck();
  await button(page, fr.editor.save).click();
  await expect(notice(page)).toContainText(rec.result.saved);
  const put = writes(api)[1]!;
  expect(put.path).toBe(`/v1/recurring-rounds/${RR_LAC}`);
  expect(put.body).toEqual({
    name: "Lac matin",
    weekdays: [1, 3, 5],
    start_time: "09:00",
    company_ids: [AMAL.company_id, YASMINE_SHOP.company_id],
    revision: 3,
  });
});

test("GES-09 A07 a recurring round changed by someone else closes the form and is read again", async ({
  page,
}) => {
  const api = await setup(page, {
    write: () => refusal(409, "recurring_round", "recurringRoundChanged"),
  });
  await open(page, "vue=recurrentes");
  await button(page, "Modifier la tournée récurrente Lac matin").click();
  await page.getByRole("textbox", { name: fr.editor.name }).fill("Autre");
  const before = reads(api, "/v1/recurring-rounds");
  await button(page, fr.editor.save).click();
  await expect(notice(page)).toContainText(fr.refusals.recurringRoundChanged);
  await expect.poll(() => reads(api, "/v1/recurring-rounds")).toBeGreaterThan(before);
});

test("GES-09 A07 unsaved changes are not lost by a link without a question", async ({ page }) => {
  await setup(page);
  await open(page, "vue=recurrentes");
  await button(page, rec.create).click();
  await page.getByRole("textbox", { name: fr.editor.name }).fill("Brouillon");
  await page.getByRole("link", { name: "Tournées", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText(fr.leave.title);
  await button(page, fr.leave.keep).click();
  await expect(page.getByRole("textbox", { name: fr.editor.name })).toHaveValue("Brouillon");
});

test("GES-09 A07 DR08 stops one after a confirm step that says the rounds made stay", async ({
  page,
}) => {
  const api = await setup(page, { write: () => ({ status: 204 }) });
  await open(page, "vue=recurrentes");
  await button(page, "Arrêter la tournée récurrente Lac matin").click();
  await expect(page.getByRole("dialog")).toContainText(rec.stopDialog.text);
  expect(writes(api)).toEqual([]);
  await expect(
    page.getByRole("dialog").getByRole("button", { name: rec.stopDialog.confirm }),
  ).toHaveClass(/border-danger/);
  await page.getByRole("dialog").getByRole("button", { name: rec.stopDialog.confirm }).click();
  await expect(notice(page)).toContainText(rec.result.stopped);
  expect(writes(api).map((c) => `${c.method} ${c.path}`)).toEqual([
    `DELETE /v1/recurring-rounds/${RR_LAC}`,
  ]);
});
