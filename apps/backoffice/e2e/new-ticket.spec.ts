import { expect, test } from "@playwright/test";
import { claimsApi, NOW } from "./claims-fixtures";
import { fakeApi, me } from "./helpers";

// BO-12: the new ticket dialog of A18, against the claims fake.

test("BO-12 a ticket opened is not opened again while its page loads", async ({ page }) => {
  await page.clock.setFixedTime(NOW);
  const claims = claimsApi("agent");
  const api = await fakeApi(page, { me: me("agent"), handlers: [claims.handler] });
  await claims.files(page);
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(
    (url) => url.pathname === "/fr/reclamations/T-2050" && url.searchParams.has("_rsc"),
    async (route) => {
      await held;
      await route.continue().catch(() => {});
    },
  );
  await page.goto("/fr/reclamations");
  await page.getByRole("button", { name: "Nouveau ticket" }).click();
  const dialog = page.getByRole("dialog", { name: "Nouveau ticket" });
  await dialog.getByLabel("Numéro de commande").fill("FG-Q2PV-6XKB");
  await dialog.getByLabel("Sujet").selectOption("delay");
  await dialog.getByLabel("Message").fill("Le colis a du retard.");
  const submit = dialog.getByRole("button", { name: "Ouvrir le ticket" });
  const navigation = page.waitForRequest((r) => r.url().includes("/reclamations/T-2050"));
  await submit.click();
  await navigation;
  await expect(submit).toBeDisabled();
  await submit.click({ force: true });
  release();
  await expect(page).toHaveURL(/\/fr\/reclamations\/T-2050$/);
  expect(api.calls.filter((c) => c.method === "POST" && c.path === "/v1/tickets")).toHaveLength(1);
});
