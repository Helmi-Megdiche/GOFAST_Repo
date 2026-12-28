import { expect, test as base, type Page } from "@playwright/test";
import { loadContractChecker } from "@fastgo/contract/check";
import { FIRST, createFakeStack, type FakeStack } from "./fake-stack";
import { text, typePin } from "./helpers";

// SUI-08: what a tap on "call" sends after each answer. The API-mode build on the fake server, the call answered here; Playwright's clock.

const t = text("fr").call;
const contract = loadContractChecker();

const test = base.extend<{ stack: FakeStack }>({
  stack: async ({ page }, provide) => {
    const stack = await createFakeStack();
    await provide(stack);
    // a read still on its way through `route.fetch` must not meet a stopped server
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await stack.stop().catch(() => {});
    expect(stack.problems).toEqual([]);
  },
});

/** What the next call requests get, then 201. `cut`: no answer comes back. */
type Answer = "cut" | "hold" | { status: 409 | 503; reason: string };

async function setup(page: Page, stack: FakeStack, ...answers: Answer[]) {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const state = { keys: [] as string[], missionReads: 0, release, problems: [] as string[] };
  await page.clock.install();
  // Without a service worker: the page routes below must see the requests.
  await page.addInitScript(() => {
    delete (Navigator.prototype as { serviceWorker?: unknown }).serviceWorker;
    localStorage.setItem("fg.driver.permissionsSeen", "1");
  });
  await page.route(/\/v1\/missions(\?|$)/, async (route) => {
    const response = await route.fetch();
    const json = (await response.json()) as { items: { can_call?: boolean }[] };
    state.missionReads += 1;
    for (const item of json.items) item.can_call = true;
    await route.fulfill({ response, json });
  });
  await page.route(/\/v1\/missions\/[^/]+\/calls$/, async (route) => {
    const request = route.request();
    state.keys.push(request.headers()["idempotency-key"] ?? "");
    const answer = answers.shift();
    if (answer === "cut") return route.abort();
    if (answer === "hold") await held;
    const refused = typeof answer === "object" ? answer : null;
    const status = refused?.status ?? 201;
    const json = refused
      ? {
          error: {
            code: status === 503 ? "PROVIDER_UNAVAILABLE" : "STATE_CONFLICT",
            message: "x",
            fields: [{ name: "call", reason: refused.reason }],
            trace_id: "tr-1",
          },
        }
      : { id: FIRST.missionId, requested_at: "2026-12-09T08:00:00.000Z" };
    state.problems.push(
      ...contract.problems({ method: "POST", url: request.url(), status, body: json }),
    );
    await route.fulfill({ status, json });
  });
  await page.goto(`${stack.url}/fr/connexion`);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await typePin(page, FIRST.pin);
  await page.getByRole("link", { name: new RegExp(FIRST.shop) }).click();
  const button = page.getByRole("button", { name: t.button, exact: true });
  const dialog = page.getByRole("dialog", { name: t.senderTitle });
  await button.click();
  return {
    state,
    button,
    dialog,
    confirm: dialog.getByRole("button", { name: t.confirm, exact: true }),
    alert: dialog.getByRole("alert"),
    ringing: page.getByRole("status").filter({ hasText: t.ringing }),
  };
}

test("SUI-08 after a lost answer the retry sends the same key", async ({ page, stack }) => {
  const { state, confirm, alert, ringing } = await setup(page, stack, "cut");
  await confirm.click();
  await expect(alert).toHaveText(t.error.failed);
  await confirm.click();
  await expect(ringing).toBeVisible();
  expect(state.keys).toHaveLength(2);
  expect(state.keys[1]).toBe(state.keys[0]);
  expect(state.problems).toEqual([]);
});

test("SUI-08 60 s later a tap sends a new key, and the ringing line goes after 60 s", async ({
  page,
  stack,
}) => {
  const { state, confirm, alert, ringing } = await setup(page, stack, "cut");
  await confirm.click();
  await expect(alert).toHaveText(t.error.failed);
  await page.clock.fastForward(60_000);
  await confirm.click();
  await expect(ringing).toBeVisible();
  expect(state.keys).toHaveLength(2);
  expect(state.keys[1]).not.toBe(state.keys[0]);
  await page.clock.fastForward(60_000);
  await expect(ringing).toHaveCount(0);
});

test("SUI-08 after callUnknown the next tap sends a new key", async ({ page, stack }) => {
  const { state, button, dialog, confirm, alert, ringing } = await setup(page, stack, {
    status: 503,
    reason: "callUnknown",
  });
  await confirm.click();
  await expect(alert).toHaveText(t.error.callUnknown);
  await dialog.getByRole("button", { name: t.close }).click();
  await button.click();
  await confirm.click();
  await expect(ringing).toBeVisible();
  expect(state.keys).toHaveLength(2);
  expect(state.keys[1]).not.toBe(state.keys[0]);
});

test("SUI-08 callLimit is said, and the button is gone once closed", async ({ page, stack }) => {
  const { button, dialog, confirm, alert } = await setup(page, stack, {
    status: 409,
    reason: "callLimit",
  });
  await confirm.click();
  await expect(alert).toHaveText(t.error.callLimit);
  await dialog.getByRole("button", { name: t.close }).click();
  await expect(dialog).toBeHidden();
  await expect(button).toHaveCount(0);
});

test("SUI-08 callClosed reads the missions again", async ({ page, stack }) => {
  const { state, confirm, alert } = await setup(page, stack, { status: 409, reason: "callClosed" });
  // the clock stands still: the reading every few seconds cannot pass for the one asked here
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1_000);
  const reads = state.missionReads;
  await confirm.click();
  await expect(alert).toHaveText(t.error.callClosed);
  await expect.poll(() => state.missionReads).toBeGreaterThan(reads);
});

test("SUI-08 a double tap sends one request", async ({ page, stack }) => {
  const { state, confirm, ringing } = await setup(page, stack, "hold");
  await confirm.dblclick();
  await expect.poll(() => state.keys.length).toBe(1);
  state.release();
  await expect(ringing).toBeVisible();
  expect(state.keys).toHaveLength(1);
});
