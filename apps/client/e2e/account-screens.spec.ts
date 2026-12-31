import { expect, test, type Page } from "@playwright/test";
import { fill, h1, refusal, text, type Answer } from "./helpers";
import { catalog } from "../../web/e2e/funnel-api";
import {
  accountApi,
  CREDIT_NOTE,
  endSession,
  INVOICE,
  INVOICE_ID,
  ORDER_CODE,
  openSignedIn,
  picture,
  storage,
  ticket,
} from "./account-api";
import { main, money } from "./order-api";

const t = text("fr");
const PDF = { name: "preuve.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\n") };

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const link = (page: Page, name: string) => page.getByRole("link", { name, exact: true });
/** A held answer: `release` sends it. */
function held(answer: Answer) {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => (release = resolve));
  return { release: () => release(), answer: () => wait.then(() => answer) };
}

test("APP-06 ESP-05: the invoices tab lists what is due, an invoice and a credit note", async ({
  page,
}) => {
  await accountApi(page);
  await openSignedIn(page, "/compte/factures");
  await expect(h1(page)).toHaveText(t.clientApp.tabs.invoices);
  await expect(main(page)).toContainText(t.clientApp.invoices.upToDate);
  await expect(main(page).getByRole("link", { name: new RegExp(INVOICE) })).toContainText(
    money(9_520),
  );
  const note = main(page).getByRole("link", { name: new RegExp(CREDIT_NOTE) });
  await expect(note).toContainText(t.invoices.list.creditNote);
  await expect(note).toContainText(money(-2_000));
});

test("APP-06 ESP-05: one invoice, with one back arrow, and its credit note", async ({ page }) => {
  await accountApi(page);
  await openSignedIn(page, "/compte/factures");
  await main(page)
    .getByRole("link", { name: new RegExp(INVOICE) })
    .click();
  await expect(main(page)).toContainText(ORDER_CODE);
  await expect(link(page, t.invoices.detail.back)).toBeHidden();
  await main(page)
    .getByRole("link", { name: new RegExp(CREDIT_NOTE) })
    .click();
  await expect(main(page)).toContainText(money(-2_000));
});

test("APP-06 ESP-05: the PDF of an invoice is fetched with the token, and a refused receipt says so", async ({
  page,
}) => {
  const api = await accountApi(page);
  await openSignedIn(page, `/compte/factures/${INVOICE}`);
  const saved = page.waitForEvent("download");
  await button(page, t.invoices.detail.downloadInvoice).click();
  expect((await saved).suggestedFilename()).toBe(`${INVOICE}.pdf`);
  const [asked] = api.sent(`GET /v1/invoices/${INVOICE_ID}/pdf`);
  expect(asked?.authorization).toMatch(/^Bearer tok-/);
  expect(asked?.query.get("lang")).toBe("fr");
  await button(page, t.invoices.detail.downloadReceipt).click();
  await expect(page.getByRole("alert")).toContainText(t.claims.detail.openFailed);
});

test("APP-06 ESP-05: signed out while a PDF is on its way, no file is saved", async ({ page }) => {
  const api = await accountApi(page);
  await openSignedIn(page, `/compte/factures/${INVOICE}`);
  const pdf = held({ status: 200, body: "invoice" });
  api.answers[`GET /v1/invoices/${INVOICE_ID}/pdf`] = pdf.answer;
  let files = 0;
  page.on("download", () => (files += 1));
  await button(page, t.invoices.detail.downloadInvoice).click();
  await expect.poll(() => api.sent(`GET /v1/invoices/${INVOICE_ID}/pdf`).length).toBe(1);
  await endSession(page);
  const answered = page.waitForResponse((r) => r.url().includes("/pdf"));
  pdf.release();
  await answered;
  await expect(h1(page)).toHaveText(t.clientApp.signIn.title);
  expect(files).toBe(0);
});

test("APP-06 ESP-06: a claim from an invoice is a billing claim", async ({ page }) => {
  await accountApi(page);
  await openSignedIn(page, `/compte/factures/${INVOICE}`);
  await link(page, t.invoices.detail.contest).click();
  await expect(h1(page)).toHaveText(t.claims.new.title);
  await expect(page.getByLabel(t.claims.new.category)).toHaveValue("billing");
});

test("APP-06 ESP-05: signed out, the tab offers the sign-in and an invoice asks for it", async ({
  page,
}) => {
  const api = await accountApi(page);
  await page.goto("/fr/compte/factures");
  await expect(link(page, t.auth.signIn.submit)).toBeVisible();
  await expect(page).toHaveURL(/\/fr\/compte\/factures$/);
  expect(api.sent("GET /v1/invoices")).toEqual([]);
  await page.goto(`/fr/compte/factures/${INVOICE}`);
  await expect(page).toHaveURL(/\/fr\/connexion\?next=/);
});

test("APP-06 CMD-02: add, edit and delete an address; the back arrow closes the form", async ({
  page,
}) => {
  const api = await accountApi(page);
  await openSignedIn(page, "/compte/adresses");
  const add = button(page, t.addressBook.addresses.add);
  await add.click();
  await expect(main(page)).not.toContainText("12 rue de Rome");
  // Android Back takes the same step as the arrow (lib/back.ts).
  await button(page, t.driverApp.language.back).click();
  await expect(main(page)).toContainText("12 rue de Rome");
  await expect(page).toHaveURL(/\/fr\/compte\/adresses$/);

  await add.click();
  await page.getByLabel(t.addressBook.form.label).fill("Domicile");
  await main(page).locator('input[autocomplete="street-address"]').fill("Rue Ibn Khaldoun");
  await button(page, t.addressBook.form.save).click();
  await expect(main(page)).toContainText(t.addressBook.form.saved);
  await expect(main(page)).toContainText("Rue Ibn Khaldoun");

  await button(page, fill(t.addressBook.addresses.editLabel, { label: "Domicile" })).click();
  await page.getByLabel(t.addressBook.form.label).fill("Maison");
  await button(page, t.addressBook.form.save).click();
  await expect(main(page)).toContainText("Maison");

  await button(page, fill(t.addressBook.addresses.removeLabel, { label: "Maison" })).click();
  await button(page, t.addressBook.removeDialog.confirm).click();
  await expect(main(page)).not.toContainText("Maison");
  expect(api.book.addresses.map((a) => a.label)).toEqual(["Bureau"]);
});

test("APP-06 CMD-02: send to a saved recipient, then delete them", async ({ page }) => {
  const api = await accountApi(page);
  await openSignedIn(page, "/compte/adresses");
  await button(page, fill(t.addressBook.recipients.sendToLabel, { name: "Personne 1" })).click();
  await expect(page).toHaveURL(/\/fr\/commander/);
  await page.goto("/fr/compte/adresses");
  await button(page, fill(t.addressBook.recipients.removeLabel, { name: "Personne 1" })).click();
  await button(page, t.addressBook.removeDialog.confirm).click();
  await expect(main(page)).toContainText(t.addressBook.recipients.empty);
  expect(api.book.recipients).toEqual([]);
});

test("APP-06 R902: the account row counts the book, and only when signed in", async ({ page }) => {
  await accountApi(page);
  await page.goto("/fr/compte");
  await expect(link(page, t.clientApp.help.title)).toBeVisible();
  await expect(main(page)).not.toContainText(t.addressBook.title);
  await openSignedIn(page, "/compte");
  await expect(
    main(page).getByRole("link", { name: new RegExp(t.addressBook.title) }),
  ).toContainText("2 enregistrés");
});

test("APP-06 ESP-06: a new claim with a camera photo and a PDF", async ({ page }) => {
  const api = await accountApi(page);
  await openSignedIn(page, "/compte/reclamations");
  await link(page, t.claims.list.new).click();
  await expect(h1(page)).toHaveText(t.claims.new.title);
  // The header's arrow only: the website's own back link is not drawn.
  await expect(link(page, t.claims.new.back)).toHaveCount(0);
  const camera = main(page).locator("input[data-camera]");
  await expect(camera).toHaveAttribute("accept", "image/*");
  await expect(camera).toHaveAttribute("capture", "environment");
  await page.getByLabel(t.claims.new.order).selectOption(ORDER_CODE);
  await page.getByLabel(t.claims.new.category).selectOption("delay");
  await page.getByLabel(t.claims.new.message).fill("Le colis est en retard.");
  await camera.setInputFiles(await picture(page));
  await main(page).locator('input[type="file"][multiple]').setInputFiles(PDF);
  await expect(main(page).getByText(t.claims.new.ready)).toHaveCount(2);
  await button(page, t.claims.new.submit).click();
  await expect(page).toHaveURL(/\/fr\/compte\/reclamations\/T-2042$/);
  const sent = api.sent("POST /v1/tickets")[0]!.body as { attachment_ids: string[] };
  expect(sent.attachment_ids).toHaveLength(2);
  // The PDF may go first: the photo is shrunk before it is queued.
  const uploads = api.sent("POST /v1/ticket-attachments").map((call) => String(call.body));
  expect(uploads.join()).toMatch(/filename="photo-\d+\.jpg"/);
});

test("APP-06 ESP-06: a photo that cannot be read says so and is not sent", async ({ page }) => {
  const api = await accountApi(page);
  api.answers["POST /v1/ticket-attachments"] = () =>
    refusal(400, "badType", "file", "VALIDATION_FAILED");
  await openSignedIn(page, `/compte/reclamations/nouvelle?commande=${ORDER_CODE}`);
  await page.getByLabel(t.claims.new.category).selectOption("delay");
  await page.getByLabel(t.claims.new.message).fill("Le colis est en retard.");
  await main(page)
    .locator("input[data-camera]")
    .setInputFiles({ name: "IMG.jpg", mimeType: "image/jpeg", buffer: Buffer.from("no") });
  await expect(main(page)).toContainText(t.claims.new.errors.fileBadType);
  await button(page, t.claims.new.submit).click();
  await expect(main(page)).toContainText(t.claims.new.errors.filesBlocked);
  expect(api.sent("POST /v1/tickets")).toEqual([]);
});

test("SEC10 APP-06 ESP-06: a PDF that cannot be taken says why and what to send", async ({
  page,
}) => {
  const api = await accountApi(page);
  api.answers["POST /v1/ticket-attachments"] = () =>
    refusal(400, "pdfRefused", "file", "VALIDATION_FAILED");
  await openSignedIn(page, `/compte/reclamations/nouvelle?commande=${ORDER_CODE}`);
  await main(page).locator('input[type="file"][multiple]').setInputFiles(PDF);
  await expect(main(page)).toContainText(t.forms.errors.pdfRefused.replace("{pages}", "50"));
});

test("APP-06 ESP-06: the picture of a claim is handed to the phone, not to a link", async ({
  page,
}) => {
  const api = await accountApi(page);
  const file = "00000000-0000-4000-8000-000000000901";
  const claim = api.addClaim(ticket());
  claim.messages[0]!.attachments = [
    { id: file, name: "colis.jpg", content_type: "image/jpeg", size_bytes: 1_000 },
  ];
  api.answers[`GET /v1/tickets/${claim.ref}/attachments/${file}`] = () => ({
    status: 200,
    body: "picture",
  });
  await openSignedIn(page, `/compte/reclamations/${claim.ref}`);
  await page.getByRole("button", { name: /colis\.jpg/ }).click();
  const save = page.getByRole("dialog").getByRole("button", { name: t.claims.detail.save });
  await expect(
    page.getByRole("dialog").getByRole("button", { name: t.claims.detail.close }),
  ).toBeFocused();
  const saved = page.waitForEvent("download");
  await save.click();
  expect((await saved).suggestedFilename()).toBe("colis.jpg");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /colis\.jpg/ })).toBeFocused();
});

test("APP-06 R804: reply to a claim, and reopen a resolved one", async ({ page }) => {
  const api = await accountApi(page);
  api.addClaim(ticket());
  api.addClaim(
    ticket({ ref: "T-1988", state: "resolved", reopenable_until: "2026-11-20T09:00:00Z" }),
  );
  await openSignedIn(page, "/aide");
  await main(page)
    .getByRole("link", { name: /T-2041/ })
    .click();
  await page.getByLabel(t.claims.detail.reply.label).fill("Toujours rien reçu.");
  await button(page, t.claims.detail.reply.submit).click();
  await expect(main(page)).toContainText("Toujours rien reçu.");
  await page.goto("/fr/compte/reclamations/T-1988");
  await button(page, t.claims.detail.reopen.button).click();
  await expect(main(page)).toContainText(t.claims.state.open);
});

test("APP-06 FE-05: signed out, help shows the questions and no claim", async ({ page }) => {
  const api = await accountApi(page);
  // R205 R801: not today's values.
  const terms = {
    quote_validity_minutes: 20,
    claim_report_delay_hours: 72,
    claim_answer_hours: 24,
    promise_express_hours: 12,
    promise_standard_days: 1,
  };
  api.answers["GET /v1/services"] = () => ({ status: 200, body: catalog({ terms }) });
  await page.goto("/fr/aide");
  await expect(h1(page)).toHaveText(t.clientApp.help.title);
  await expect(main(page)).toContainText(t.help.questions.price.q);
  for (const { a } of [
    t.help.questions.cancel,
    t.help.questions.absent,
    t.help.questions.deliveryCode,
  ])
    await expect(main(page)).toContainText(a);
  await expect(main(page)).toContainText("Dans les 72 h qui suivent");
  await expect(main(page)).toContainText("garanti 20 minutes.");
  await expect(main(page)).toContainText(t.help.questions.invoice.aWithSpace);
  await expect(main(page)).not.toContainText(t.placeholders.answer);
  await expect(main(page)).not.toContainText(t.clientApp.help.requests);
  await expect(link(page, t.auth.signIn.submit)).toBeVisible();
  expect(api.sent("GET /v1/tickets")).toEqual([]);
  await page.goto("/fr/compte/reclamations/nouvelle");
  await expect(page).toHaveURL(/\/fr\/connexion\?next=/);
});

test("APP-06 FE-05: with the catalog down, help answers with no number", async ({ page }) => {
  const api = await accountApi(page);
  api.answers["GET /v1/services"] = () => ({ status: 500 });
  await page.goto("/fr/aide");
  await expect(main(page)).toContainText(t.help.questions.price.aPlain);
  await expect(main(page)).toContainText(t.help.questions.damaged.aPlain);
});

test("APP-06 FE-06: the contact form, sent with no token", async ({ page }) => {
  const api = await accountApi(page);
  await openSignedIn(page, "/aide");
  await link(page, t.clientApp.help.write).click();
  await page.getByLabel(t.contact.form.name).fill("Amel B.");
  await page.getByLabel(t.contact.form.phone).fill("50 000 000");
  await page.getByLabel(t.contact.form.email).fill("amel@example.com");
  await page.getByLabel(t.contact.form.message).fill("Bonjour, une question.");
  await page.getByRole("checkbox").click();
  await expect(main(page)).toContainText(t.contact.captcha.verified);
  await button(page, t.contact.form.submit).click();
  await expect(main(page)).toContainText("C-1001");
  for (const key of ["GET /v1/captcha-challenges", "POST /v1/contact-requests"])
    expect(api.sent(key)[0]!.authorization).toBeUndefined();
});

test("APP-06 R902: signed out while the address book loads, nothing of it is shown", async ({
  page,
}) => {
  const api = await accountApi(page);
  const slow = held({ status: 200, body: api.book.addresses });
  api.answers["GET /v1/me/addresses"] = slow.answer;
  await openSignedIn(page, "/compte/adresses");
  await expect(main(page)).toContainText(t.addressBook.loading);
  await endSession(page);
  await expect(page).toHaveURL(/\/fr\/connexion/);
  const before = await storage(page);
  slow.release();
  await page.waitForTimeout(300);
  await expect(page.locator("body")).not.toContainText("12 rue de Rome");
  await expect(page).toHaveURL(/\/fr\/connexion/);
  expect(await storage(page)).toBe(before);
});

test("APP-06 R902: signed out while a claim is being sent, the screen is not moved", async ({
  page,
}) => {
  const api = await accountApi(page);
  const slow = held({ status: 201, body: { ref: "T-2042" } });
  api.answers["POST /v1/tickets"] = slow.answer;
  await openSignedIn(page, "/compte/reclamations/nouvelle");
  await page.getByLabel(t.claims.new.order).selectOption(ORDER_CODE);
  await page.getByLabel(t.claims.new.category).selectOption("delay");
  await page.getByLabel(t.claims.new.message).fill("Le colis est en retard.");
  await button(page, t.claims.new.submit).click();
  await expect.poll(() => api.sent("POST /v1/tickets").length).toBe(1);
  await endSession(page);
  await expect(page).toHaveURL(/\/fr\/connexion/);
  const before = await storage(page);
  slow.release();
  await page.waitForTimeout(300);
  await expect(page).toHaveURL(/\/fr\/connexion/);
  expect(await storage(page)).toBe(before);
});
