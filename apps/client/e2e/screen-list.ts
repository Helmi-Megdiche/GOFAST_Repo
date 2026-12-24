import { expect, type Page } from "@playwright/test";
import type { Locale } from "@fastgo/i18n/locales";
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
import {
  addressBox,
  CENTRE,
  delegation,
  field,
  main,
  next,
  office,
  onStep,
  open as openOrder,
  orderApi,
  orderOf,
  payAndAccept,
  recipient,
  saved,
  sender,
  signedIn,
  toReview,
  toService,
  ZONES,
} from "./order-api";
import { accountApi, INVOICE, openSignedIn, ticket } from "./account-api";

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
      await expect(page.getByRole("main")).toContainText(text(code).clientApp.home.where);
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
  {
    name: "home-orders",
    async open(page, { code }) {
      const api = await orderApi(page, code);
      api.book.addresses.push(office({ pin: CENTRE }));
      api.book.recipients.push(saved(1), saved(2));
      api.orders.push(
        orderOf("Personne 1", 1, { status: "received" }),
        orderOf("Personne 2", 2, { status: "in_transit", eta_at: "2026-11-04T13:20:00Z" }),
      );
      await signedIn(page, code);
      await page.goto(`/${code}`);
      await expect(main(page).locator("div[data-inverse].rounded-xl")).toHaveCount(2);
      await expect(
        page.getByRole("region", { name: text(code).clientApp.home.frequent }),
      ).toBeVisible();
    },
  },
  ...(
    [
      ["order-sender", "expediteur", 1, async () => {}],
      ["order-recipient", "destinataire", 2, sender],
      [
        "order-parcel",
        "colis",
        3,
        async (page, code) => {
          await sender(page, code);
          await recipient(page, code);
        },
      ],
    ] satisfies [string, string, number, (page: Page, code: Locale) => Promise<void>][]
  ).map(([name, path, n, reach]) => ({
    name,
    async open(page: Page, { code }: LocaleCase) {
      await orderApi(page, code);
      await signedIn(page, code);
      await openOrder(page, code);
      await reach(page, code);
      await onStep(page, path, n, code);
      await expect(next(page)).toBeVisible();
    },
  })),
  {
    name: "order-service",
    async open(page, { code }) {
      await orderApi(page, code);
      await signedIn(page, code);
      await toService(page, code);
      await main(page).locator("#service-standard").check();
    },
  },
  {
    name: "order-review",
    async open(page, { code }) {
      await orderApi(page, code);
      await signedIn(page, code);
      await toReview(page, code);
      await payAndAccept(page);
    },
  },
  {
    name: "order-review-errors",
    async open(page, { code }) {
      await orderApi(page, code);
      await signedIn(page, code);
      await toReview(page, code);
      await next(page).click();
      await expect(main(page).locator("#payment-error")).toBeVisible();
    },
  },
  {
    name: "order-confirmation",
    async open(page, { code }) {
      await orderApi(page, code);
      await signedIn(page, code);
      await toReview(page, code);
      await payAndAccept(page);
      await next(page).click();
      await expect(h1(page)).toHaveText(text(code).clientApp.order.done);
      await expect(main(page)).toContainText(text(code).order.confirmation.steps.checking);
    },
  },
  {
    name: "order-out-of-zone",
    async open(page, { code }) {
      await orderApi(page, code);
      await signedIn(page, code);
      await openOrder(page, code);
      await addressBox(page, "sender", code).fill("Route de Test");
      await delegation(page, code).selectOption(ZONES.outside);
      await field(page, "name").fill("Amel B.");
      await next(page).click();
      await expect(main(page)).toContainText(text(code).order.outOfZone.textApp);
    },
  },
  {
    name: "order-suspended",
    async open(page, { code }) {
      const api = await orderApi(page, code);
      api.setAccount({ ...me(code), suspended: true });
      await signedIn(page, code);
      await page.goto(`/${code}/commander`);
      await expect(main(page)).toContainText(text(code).order.suspended.text);
    },
  },
  // XC13. The signed-in invoice screens need the invoices on the API (task A).
  ...(
    [
      ["invoices-signed-out", "/compte/factures", (t) => t.clientApp.tabs.invoices],
      ["help-signed-out", "/aide", (t) => t.clientApp.help.title],
      ["contact", "/contact", (t) => t.help.notFound.cta],
    ] satisfies [string, string, (t: ReturnType<typeof text>) => string][]
  ).map(([name, path, title]) => ({
    name,
    async open(page: Page, { code }: LocaleCase) {
      await accountApi(page, code);
      await page.goto(`/${code}${path}`);
      await expect(h1(page)).toHaveText(title(text(code)));
      if (name === "contact") await expect(page.getByRole("checkbox")).toBeVisible();
    },
  })),
  ...(
    [
      ["invoices", "/compte/factures", INVOICE],
      ["invoice", `/compte/factures/${INVOICE}`, "FG-7K4M-2QXP"],
      ["help", "/compte/reclamations", "T-2041"],
      ["claim-new", "/compte/reclamations/nouvelle", "FG-7K4M-2QXP"],
      ["claim", "/compte/reclamations/T-2041", "T-2041"],
      ["claim-resolved", "/compte/reclamations/T-1988", "T-1988"],
      ["addresses", "/compte/adresses", "12 rue de Rome"],
      ["address-form", "/compte/adresses", "12 rue de Rome"],
      ["account-book", "/compte", "Amel B."],
    ] as const
  ).map(([name, path, shown]) => ({
    name,
    async open(page: Page, { code }: LocaleCase) {
      const api = await accountApi(page, code);
      api.addClaim(ticket({ state: "to_complete" }));
      api.addClaim(
        ticket({ ref: "T-1988", state: "resolved", reopenable_until: "2026-11-20T09:00:00Z" }),
      );
      await openSignedIn(page, path, code);
      await expect(page.getByRole("main")).toContainText(shown);
      if (name === "address-form") {
        await page.locator("#address-add").click();
        await expect(page.getByRole("main").locator("form[aria-labelledby]")).toBeVisible();
      }
    },
  })),
];
