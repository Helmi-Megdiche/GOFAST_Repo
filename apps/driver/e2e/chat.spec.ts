import { expect, test, type Page } from "@playwright/test";
import { FIXTURE_MISSIONS } from "../src/lib/data/fixtures/missions";
import {
  LOCALES,
  checkScreen,
  fill,
  goOnDuty,
  putMissions,
  signIn,
  text,
  type LocaleCase,
} from "./helpers";

const MIS2 = FIXTURE_MISSIONS.find((m) => m.id === "mis-2");
if (!MIS2) throw new Error("fixture missing");
const SEEDED = "Bonjour, vous arrivez vers quelle heure ?";

/** Another writer (the mock has no server): the table is changed and the page told. */
async function store(page: Page, key: string, value: unknown) {
  await page.evaluate(
    ([k, v]) => {
      localStorage.setItem(k as string, v as string);
      window.dispatchEvent(new Event("storage"));
    },
    [key, JSON.stringify(value)],
  );
}

const customerWrites = (page: Page, ...texts: string[]) =>
  store(page, "fg.driver.mock.chat", {
    "mis-2": {
      messages: texts.map((value, i) => ({
        id: `c${i}`,
        from: "customer",
        text: value,
        sentAt: "2026-12-09T08:15:00.000Z",
      })),
      readUpTo: null,
      keys: {},
    },
  });

async function start(page: Page, locale: LocaleCase) {
  await signIn(page, locale.code);
  await putMissions(page, { "mis-2": MIS2! });
  await goOnDuty(page, locale.code);
}

for (const locale of LOCALES) {
  const t = text(locale.code).chat;
  const notice = fill(t.notice, {}).replace(/\s*$/, "");
  const badge = (count: number) => t.unread.replace("<count></count>", String(count));

  test.describe(`XC4 chat with the customer (${locale.code})`, () => {
    test("ESP-07 notice on another screen, the chat, a message sent, unread cleared, text stays text", async ({
      page,
    }) => {
      await start(page, locale);
      const toast = page.getByRole("status").filter({ hasText: notice });
      await expect(toast).toContainText(MIS2!.trackingCode);
      await checkScreen(page, locale, "chat-notice");

      await page.goto(`/${locale.code}/missions/mis-2`);
      const button = page.getByRole("link", { name: new RegExp(t.open) });
      await expect(button).toContainText(badge(1));
      await checkScreen(page, locale, "chat-button");

      await toast.getByRole("link", { name: t.read }).click();
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions/mis-2/messages$`));
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.title);
      await expect(page.getByText(t.who)).toBeVisible();
      await expect(page.getByText(t.hint)).toBeVisible();
      const log = page.getByRole("log");
      await expect(log.getByText(SEEDED)).toBeVisible();
      await expect(toast).toHaveCount(0);

      const send = page.getByRole("button", { name: t.send });
      await send.click();
      await expect(page.getByRole("alert")).toHaveText(t.error.required);
      const written = "<b>5 min</b> https://example.com\nOK";
      const field = page.getByLabel(t.label);
      await field.fill("<b>5 min</b> https://example.com");
      await field.press("Enter");
      await field.pressSequentially("OK");
      await expect(field).toHaveValue(written);
      expect((await send.boundingBox())!.height).toBeGreaterThanOrEqual(48);
      await send.click();
      await expect(field).toHaveValue("");
      const mine = log.getByRole("listitem").last();
      await expect(mine).toContainText(t.you);
      await expect(mine.locator("p").last()).toHaveText(written, { useInnerText: true });
      await expect(log.locator("a, b")).toHaveCount(0);
      // The button is on screen, under a long thread too.
      await expect(send).toBeInViewport();
      await checkScreen(page, locale, "chat");

      await page.getByRole("link", { name: t.back }).click();
      await expect(button).toBeVisible();
      await expect(button).not.toContainText(badge(1));
      await expect(toast).toHaveCount(0);
    });

    test("ESP-07 an unsent message stays in the field and is not sent by itself", async ({
      page,
    }) => {
      await start(page, locale);
      await page.goto(`/${locale.code}/missions/mis-2/messages`);
      await expect(page.getByRole("log").getByText(SEEDED)).toBeVisible();
      await page.evaluate(() => localStorage.setItem("fg.driver.mock.offline", "1"));
      const field = page.getByLabel(t.label);
      await field.fill("J'arrive");
      await page.getByRole("button", { name: t.send }).click();
      await expect(page.getByRole("alert")).toHaveText(t.error.failed);
      await expect(field).toHaveValue("J'arrive");
      await expect(field).toHaveAttribute("aria-invalid", "true");
      await expect(page.getByText(t.stale)).toBeVisible({ timeout: 10_000 });
      await page.evaluate(() => localStorage.removeItem("fg.driver.mock.offline"));
      await expect(page.getByText(t.stale)).toHaveCount(0, { timeout: 10_000 });
      await expect(page.getByRole("log").getByRole("listitem")).toHaveCount(1);
      await page.getByRole("button", { name: t.send }).click();
      await expect(page.getByRole("log").getByRole("listitem")).toHaveCount(2);
      await expect(field).toHaveValue("");
    });

    test("ESP-07 a new message raises the badge; the chat closes with the delivery", async ({
      page,
    }) => {
      await start(page, locale);
      await page.goto(`/${locale.code}/missions/mis-2`);
      await customerWrites(page, "un", "deux");
      await expect(page.getByRole("link", { name: new RegExp(t.open) })).toContainText(badge(2));
      await page.goto(`/${locale.code}/missions/mis-2/messages`);
      await expect(page.getByRole("log").getByText("deux")).toBeVisible();
      await page.getByLabel(t.label).fill("J'arrive");
      await store(page, "fg.driver.mock.missions", { "mis-2": { ...MIS2!, status: "finished" } });
      await expect(page.getByText(t.closed)).toBeVisible();
      // What was written and not sent is not lost in silence.
      await expect(page.getByRole("alert")).toHaveText(t.error.chatClosed);
      await expect(page.getByText("J'arrive", { exact: true })).toBeVisible();
      await expect(page.getByText("deux")).toHaveCount(0);
      await expect(page.getByLabel(t.label)).toHaveCount(0);
      await checkScreen(page, locale, "chat-closed");
    });
  });
}
