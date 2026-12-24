import { expect, type Page } from "@playwright/test";
import {
  askCode,
  fakeApi,
  fill,
  h1,
  signIn,
  text,
  typeCode,
  refusal,
  type LocaleCase,
  me,
} from "./helpers";

/** Every screen of the app on the faked API, each opened from nothing: screens.spec.ts checks them, shots.spec.ts pictures them. */
export const SCREENS: {
  name: string;
  open: (page: Page, locale: LocaleCase) => Promise<void>;
}[] = [
  {
    name: "splash",
    async open(page, { code }) {
      const api = await fakeApi(page);
      // A token and no display copy: the splash stays while the server is silent.
      api.answers["GET /v1/me"] = () => new Promise(() => {});
      await page.addInitScript((locale) => {
        localStorage.setItem("fg.client.locale", locale);
        sessionStorage.setItem("fg-client-dev-token", "tok-old");
      }, code);
      await page.goto(`/${code}`);
      await expect(page.getByRole("status")).toContainText(text(code).common.loading);
    },
  },
  {
    name: "welcome",
    async open(page, { code }) {
      await fakeApi(page);
      await page.goto(`/${code}/bienvenue`);
      await expect(h1(page)).toHaveText(text(code).clientApp.welcome.title);
    },
  },
  {
    name: "home-signed-out",
    async open(page, { code }) {
      await fakeApi(page);
      await page.goto(`/${code}`);
      await expect(h1(page)).toHaveText(text(code).clientApp.home.greeting);
    },
  },
  {
    name: "phone",
    async open(page, { code }) {
      await fakeApi(page);
      await page.goto(`/${code}/connexion`);
      await expect(h1(page)).toHaveText(text(code).clientApp.signIn.title);
    },
  },
  {
    name: "phone-errors",
    async open(page, { code }) {
      await fakeApi(page);
      await page.goto(`/${code}/connexion`);
      await page.getByRole("button", { name: text(code).auth.googlePhone.submit }).click();
      await expect(page.locator('[aria-invalid="true"]')).toHaveCount(2);
    },
  },
  {
    name: "not-customer",
    async open(page, { code }) {
      const api = await fakeApi(page);
      api.answers["POST /v1/app/sessions"] = () => refusal(422, "notCustomer", "phone");
      await page.goto(`/${code}/connexion`);
      await askCode(page, code);
      await typeCode(page, "123456", code);
      await expect(page.getByRole("alert")).toContainText(text(code).clientApp.signIn.notCustomer);
    },
  },
  {
    name: "code",
    async open(page, { code }) {
      await fakeApi(page);
      await page.goto(`/${code}/connexion`);
      await askCode(page, code);
      await expect(page.getByRole("button", { name: text(code).auth.code.verify })).toBeVisible();
    },
  },
  {
    name: "home",
    async open(page, { code }) {
      const api = await fakeApi(page);
      api.setAccount(me(code));
      await signIn(page, code);
      await expect(page.getByRole("main")).toContainText(text(code).clientApp.home.soon);
    },
  },
  {
    name: "account-signed-out",
    async open(page, { code }) {
      await fakeApi(page);
      await page.goto(`/${code}/compte`);
      await expect(page.getByRole("link", { name: text(code).auth.signIn.submit })).toBeVisible();
    },
  },
  {
    name: "account",
    async open(page, { code }) {
      const api = await fakeApi(page);
      api.setAccount(me(code));
      await signIn(page, code);
      await page.goto(`/${code}/compte`);
      await expect(h1(page)).toHaveText("Amel B.");
    },
  },
  {
    name: "appearance",
    async open(page, { code }) {
      await fakeApi(page);
      await page.goto(`/${code}/compte/apparence`);
      await expect(h1(page)).toHaveText(text(code).theme.title);
    },
  },
  {
    name: "language",
    async open(page, { code }) {
      await fakeApi(page);
      await page.goto(`/${code}/compte/langue`);
      await expect(h1(page)).toHaveText(text(code).profile.language.title);
    },
  },
  ...["cgv", "confidentialite", "mentions-legales", "cookies"].map((doc) => ({
    name: `legal-${doc}`,
    async open(page: Page, { code }: LocaleCase) {
      await fakeApi(page);
      await page.goto(`/${code}/legal/${doc}`);
      await expect(h1(page)).toBeVisible();
    },
  })),
  {
    name: "not-found",
    async open(page, { code }) {
      await fakeApi(page);
      await page.goto(`/${code}/nulle-part`);
      await expect(h1(page)).toHaveText(fill(text(code).driverApp.notFound.title, {}));
    },
  },
];
