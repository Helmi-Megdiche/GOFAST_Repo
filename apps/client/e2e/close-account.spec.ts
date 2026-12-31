import { expect, test, type Page } from "@playwright/test";
import {
  askCode,
  fill,
  h1,
  LOCALES,
  me,
  refusal,
  signIn,
  tab,
  text,
  typeCode,
  type Answer,
  type Messages,
} from "./helpers";
import { accountApi, openSignedIn, storage } from "./account-api";
import { ordersApi } from "./orders-fakes";
import { CENTRE, office, orderOf } from "./order-api";

// APP-06, ESP-02, R105: closing the account from the app, with the website's dialog and DELETE /v1/me.

const TOKEN_KEY = "fg-client-dev-token";
const DRAFT = "fg.order.draft.v1";

/** The last row of the account screen; the dialog's confirm also holds its words, further on. */
const row = (page: Page, t: Messages) =>
  page.getByRole("button", { name: new RegExp(`^${t.profile.account.close}`) });
const dialog = (page: Page) => page.getByRole("dialog");
const confirm = (page: Page, t: Messages) =>
  dialog(page).getByRole("button", { name: t.profile.close.confirm });
const PASSWORD = "nouveau-mdp-1";
/** The dialog asks for the password of the account, then the closing is confirmed. */
const prove = async (page: Page, t: Messages, password = PASSWORD) => {
  await dialog(page).getByLabel(t.profile.close.password).fill(password);
  await confirm(page, t).click();
};
const token = (page: Page) => page.evaluate((key) => sessionStorage.getItem(key), TOKEN_KEY);
/** No `?next=`: the next person to sign in does not land on a page of this one. */
const signedOutUrl = (code: string) => new RegExp(`/${code}/connexion$`);

/** A move inside the app: no reload, one more history entry. */
const go = (page: Page, path: string) =>
  page.evaluate((to) => {
    history.pushState(null, "", to);
    dispatchEvent(new PopStateEvent("popstate"));
  }, path);

const BLOCKERS = [
  ["activeOrder", "orders", "seeOrders", "/compte/commandes"],
  ["amountDue", "amount_due", "seeInvoices", "/compte/factures"],
  ["openClaim", "claims", "seeClaims", "/compte/reclamations"],
] as const;

for (const { code } of LOCALES) {
  const t = text(code);

  test.describe(`APP-06 ESP-02 R105 closing the account in ${code}`, () => {
    for (const [reason, name, label, path] of BLOCKERS) {
      test(`APP-06 ESP-02 R105 refused, ${reason}: the reason and the way to the app's screen`, async ({
        page,
      }) => {
        const api = await accountApi(page, code);
        api.answers["DELETE /v1/me"] = () => refusal(409, reason, name, "STATE_CONFLICT");
        await openSignedIn(page, "/compte", code);
        await row(page, t).click();
        await prove(page, t);
        await expect(dialog(page)).toContainText(t.profile.close.refused[reason]);
        await expect(confirm(page, t)).toHaveCount(0);
        const link = dialog(page).getByRole("link", { name: t.profile.close.refused[label] });
        await expect(link).toHaveAttribute("href", `/${code}${path}`);
        await link.click();
        await expect(page).toHaveURL(new RegExp(`/${code}${path}$`));
        await expect(dialog(page)).toHaveCount(0);
        await expect(h1(page)).toBeVisible();
        expect(await token(page)).toBe("tok-secret-1");
        await go(page, `/${code}/compte`);
        await expect(h1(page)).toHaveText("Amel B.");
      });
    }

    test("APP-06 ESP-02 R105 closed: one DELETE, the sign-in, and nothing of the person left", async ({
      page,
    }) => {
      const order = orderOf("Personne 1", 1, { status: "in_transit" });
      const api = await ordersApi(page, code, [order]);
      api.book.addresses.push(office({ pin: CENTRE }));
      api.answers["DELETE /v1/me"] = () => ({ status: 204 });
      const personal = ["Amel", office().text, order.tracking_number];

      await signIn(page, code);
      await go(page, `/${code}/compte/adresses`);
      await expect(page.getByRole("main")).toContainText(office().text);
      await go(page, `/${code}/compte/commandes/${order.tracking_number}`);
      await expect(page.locator("body")).toContainText(order.tracking_number);
      await go(page, `/${code}/commander`);
      await expect.poll(() => storage(page)).toContain(DRAFT);
      // The step's own redirect is done once its heading is there.
      await expect(page).toHaveURL(/\/commander\/[a-z-]+$/);
      await expect(h1(page)).toBeVisible();
      await go(page, `/${code}/compte`);
      await expect(h1(page)).toHaveText("Amel B.");
      await page.evaluate((placed) => {
        localStorage.setItem("fg.order.placedKeys", JSON.stringify([{ key: "k-1", code: placed }]));
        sessionStorage.setItem("fg.order.placedHere", JSON.stringify([placed]));
      }, order.tracking_number);
      for (const kept of ["Amel", "tok-secret-1", order.tracking_number])
        expect(await storage(page)).toContain(kept);

      await row(page, t).click();
      await prove(page, t);
      await expect(page).toHaveURL(signedOutUrl(code));
      await expect(h1(page)).toHaveText(t.clientApp.signIn.title);
      expect(api.sent("DELETE /v1/me")).toHaveLength(1);
      expect(api.sent("DELETE /v1/me")[0]!.authorization).toBe("Bearer tok-secret-1");
      expect(await token(page)).toBeNull();
      const left = await storage(page);
      for (const gone of ["Amel", "50000000", "tok-secret", order.tracking_number, DRAFT])
        expect(left).not.toContain(gone);

      const clean = async () => {
        await expect(h1(page)).toBeVisible();
        for (const word of personal) await expect(page.locator("body")).not.toContainText(word);
      };
      // The four entries made above, behind the sign-in that took the account screen's place.
      for (let i = 0; i < 4; i++) {
        await page.goBack();
        await clean();
      }
      await page.reload();
      await clean();
      await go(page, `/${code}/compte`);
      await expect(page.getByRole("link", { name: t.auth.signIn.submit })).toBeVisible();
      await expect(row(page, t)).toHaveCount(0);
      expect(await token(page)).toBeNull();
    });
  });
}

test.describe("APP-06 ESP-02 R105 closing the account, the other answers", () => {
  const t = text("fr");
  const open = async (page: Page, answer: () => Answer | Promise<Answer>) => {
    const api = await accountApi(page);
    api.answers["DELETE /v1/me"] = answer;
    await signIn(page);
    await tab(page, "fr", "account").click();
    await row(page, t).click();
    return api;
  };

  test("APP-06 ESP-02 keeping the account sends nothing", async ({ page }) => {
    const api = await open(page, () => ({ status: 204 }));
    // The row's title is in the danger colour, as the confirm button is.
    const colour = await confirm(page, t).evaluate((el) => getComputedStyle(el).color);
    await expect(row(page, t).getByText(t.profile.account.close, { exact: true })).toHaveCSS(
      "color",
      colour,
    );
    await dialog(page).getByRole("button", { name: t.profile.close.keep }).click();
    await expect(dialog(page)).toHaveCount(0);
    await expect(h1(page)).toHaveText("Amel B.");
    expect(api.sent("DELETE /v1/me")).toHaveLength(0);
  });

  test("APP-06 ESP-02 R105 a 500 with the account still there keeps the session", async ({
    page,
  }) => {
    const api = await open(page, () => ({ status: 500 }));
    await prove(page, t);
    await expect(dialog(page)).toContainText(t.profile.close.network);
    await expect(h1(page)).toHaveText("Amel B.");
    expect(api.sent("DELETE /v1/me")).toHaveLength(1);
    expect(await token(page)).toBe("tok-secret-1");
  });

  test("APP-06 ESP-02 R105 a lost answer then a 401: the sign-in, the token gone", async ({
    page,
  }) => {
    const api = await open(page, () => {
      api.answers["GET /v1/me"] = () => ({ status: 401 });
      return "lost";
    });
    await prove(page, t);
    await expect(page).toHaveURL(signedOutUrl("fr"));
    await expect(h1(page)).toHaveText(t.clientApp.signIn.title);
    expect(api.sent("DELETE /v1/me")).toHaveLength(1);
    expect(await token(page)).toBeNull();
  });

  test("APP-06 ESP-02 R105 Back while the closing waits: it still ends on the sign-in", async ({
    page,
  }) => {
    let answer!: (value: Answer) => void;
    const api = await open(page, () => new Promise<Answer>((resolve) => (answer = resolve)));
    await prove(page, t);
    await expect.poll(() => api.sent("DELETE /v1/me").length).toBe(1);
    await page.goBack();
    await expect(h1(page)).toHaveText(fill(t.clientApp.home.greetingName, { name: "Amel" }));
    answer({ status: 204 });
    await expect(page).toHaveURL(signedOutUrl("fr"));
    await expect(h1(page)).toHaveText(t.clientApp.signIn.title);
    await expect(page.locator("body")).not.toContainText("Amel");
    expect(await token(page)).toBeNull();
  });

  const order = orderOf("Personne 1", 1, { status: "in_transit" });
  for (const path of [
    `/fr/compte/commandes/${order.tracking_number}`,
    "/fr/compte/adresses",
    "/fr/commander",
  ])
    test(`APP-06 ESP-02 R105 on ${path} while the closing waits: the plain sign-in, nothing kept`, async ({
      page,
    }) => {
      const api = await ordersApi(page, "fr", [order]);
      api.book.addresses.push(office({ pin: CENTRE }));
      let answer!: (value: Answer) => void;
      api.answers["DELETE /v1/me"] = () => new Promise<Answer>((resolve) => (answer = resolve));
      await openSignedIn(page, "/compte");
      await row(page, t).click();
      await prove(page, t);
      await expect.poll(() => api.sent("DELETE /v1/me").length).toBe(1);
      await go(page, path);
      await expect(dialog(page)).toHaveCount(0);
      await expect(h1(page)).toBeVisible();
      if (path.endsWith("commander")) await expect.poll(() => storage(page)).toContain(DRAFT);
      answer({ status: 204 });
      await expect(h1(page)).toHaveText(t.clientApp.signIn.title);
      await expect(page).toHaveURL(signedOutUrl("fr"));
      const left = await storage(page);
      for (const gone of ["Amel", "tok-secret", order.tracking_number, DRAFT])
        expect(left).not.toContain(gone);
    });

  test("SEC4 APP-06 ESP-02 R105 an account made with a phone code closes with an SMS code", async ({
    page,
  }) => {
    const api = await accountApi(page);
    api.answers["GET /v1/me"] = () => ({ status: 200, body: { ...me(), password_set: false } });
    api.answers["POST /v1/me/closing-codes"] = () => ({
      status: 202,
      body: {
        expires_at: new Date(Date.now() + 600_000).toISOString(),
        resend_at: new Date(Date.now() + 60_000).toISOString(),
      },
    });
    api.answers["DELETE /v1/me"] = () => ({ status: 204 });
    await signIn(page);
    await tab(page, "fr", "account").click();
    await row(page, t).click();
    await dialog(page).getByRole("button", { name: t.profile.close.sendCode }).click();
    await dialog(page).getByRole("textbox").fill("482615");
    await confirm(page, t).click();
    await expect(page).toHaveURL(signedOutUrl("fr"));
    expect(api.sent("DELETE /v1/me")).toMatchObject([{ body: { phone_code: "482615" } }]);
    expect(await token(page)).toBeNull();
  });

  test("APP-06 ESP-02 signed out: no row to close an account", async ({ page }) => {
    await accountApi(page);
    await page.goto("/fr/compte");
    await expect(page.getByRole("link", { name: t.auth.signIn.submit })).toBeVisible();
    await expect(page.getByRole("button", { name: t.profile.account.close })).toHaveCount(0);
  });

  test("APP-06 ESP-02 R105 mock build: a closed account's data does not come back", async ({
    page,
  }, info) => {
    const { mockURL } = info.config.metadata as { mockURL: string };
    await page.route("**/v1/**", (route) => {
      throw new Error(`the mock build called ${route.request().url()}`);
    });
    const enter = async (mockCode: string) => {
      await askCode(page, "fr", "98 000 003");
      await typeCode(page, mockCode);
    };
    await page.clock.install();
    await page.goto(`${mockURL}/fr/connexion`);
    await enter("482615");
    await expect(h1(page)).toHaveText(fill(t.clientApp.home.greetingName, { name: "Lina" }));
    await tab(page, "fr", "account").click();
    await row(page, t).click();
    await prove(page, t, "fastgo-demo-2026");
    await expect(page).toHaveURL(signedOutUrl("fr"));
    expect(await storage(page)).not.toContain("Lina");
    // Past the mock's resend delay, then its second code for the same number.
    await page.clock.fastForward("02:00");
    await enter("731904");
    await expect(h1(page)).toHaveText(t.clientApp.home.greeting);
    await expect(page.locator("body")).not.toContainText("Lina");
  });
});
