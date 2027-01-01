import { readFileSync } from "node:fs";
import { deflateSync, crc32 } from "node:zlib";
import type { Page, Route } from "@playwright/test";
import type { components, ErrorBody, ErrorCode } from "@fastgo/contract";
import frCatalog from "@fastgo/i18n/fr";
import enCatalog from "@fastgo/i18n/en";
import arCatalog from "@fastgo/i18n/ar";
import { expect, offContract, test } from "./contract";
import { NOTIFICATIONS, uuid } from "./contract-fixtures";
import { axe, noOverflow } from "./helpers";
import { catalog } from "./funnel-api";

/**
 * The files of a claim on the API adapter (ESP-06, EX10, T30): the upload, the send and the reading,
 * for a customer and a merchant, in fr, ar and en. Every /v1 call is answered here: no API, scanner or
 * store runs. Fake data only.
 */

type S = components["schemas"];
type FileMeta = S["TicketAttachment"];
type Reply =
  | { status: number; body?: unknown }
  | { status: number; raw: Buffer; type: string }
  /** The request arrived, its answer never does. */
  | { lost: true };
type Call = {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
  multipart: string;
  key: string | null;
};
type Handler = (call: Call) => Reply | Promise<Reply>;

const LOCALES = [
  ["fr", frCatalog],
  ["ar", arCatalog],
  ["en", enCatalog],
] as const;

const CODE = "FG-7K4M-2QXP";
const MB = 1024 * 1024;

/** A valid one-colour PNG, built here so that no binary file is committed. */
function png(width = 8, height = 8): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([head, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, 0x99)]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const PDF = Buffer.from(
  "%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n",
);

const picture = (name: string, buffer = png()) => ({ name, mimeType: "image/png", buffer });
const pdf = (name: string) => ({ name, mimeType: "application/pdf", buffer: PDF });

const meta = (n: number, name: string, over: Partial<FileMeta> = {}): FileMeta => ({
  id: uuid(900 + n),
  name,
  content_type: name.endsWith(".pdf") ? "application/pdf" : "image/png",
  size_bytes: 345_000,
  ...over,
});

const ok = (body: unknown): Reply => ({ status: 200, body });
const err = (code: ErrorCode, fields: S["FieldError"][] = []): ErrorBody => ({
  error: { code, message: "SERVER TEXT, never shown", fields, trace_id: "tr-rc5" },
});
const refuse = (status: number, code: ErrorCode, name: string, reason: string): Reply => ({
  status,
  body: err(code, [{ name, reason }]),
});

const message = (
  n: number,
  author: "client" | "staff",
  body: string,
  attachments: FileMeta[] = [],
): S["TicketMessage"] => ({
  id: uuid(700 + n),
  author,
  body,
  created_at: `2026-12-0${n}T09:00:00.000Z`,
  attachments,
});
const detail = (messages: S["TicketMessage"][] = [message(1, "client", "Colis abîmé.")]) =>
  ({
    ref: "T-3001",
    order_code: CODE,
    category: "damage",
    state: "open",
    created_at: "2026-12-01T09:00:00.000Z",
    updated_at: "2026-12-02T09:00:00.000Z",
    messages,
    reopenable_until: null,
    found_on: "2026-12-01",
    found_time: null,
    report_delay_hours: 48,
    answer_hours: 48,
  }) satisfies S["TicketDetail"];

const ORDER: S["Order"] = {
  id: uuid(2001),
  tracking_number: CODE,
  address_unconfirmed: false,
  departure: { zone_id: uuid(11), zone_name: "Tunis" },
  arrival: { zone_id: uuid(12), zone_name: "Sfax" },
  pickup_slot: { start_at: "2026-12-01T08:00:00Z", end_at: "2026-12-01T10:00:00Z" },
  status: "confirmed",
  service: "express",
  payment_mode: "cashPickup",
  freight_payer: "sender",
  total_millimes: 9_500,
  cod_total_millimes: 0,
  lines: [{ kind: "base", unit_millimes: 9_500, count: 1, millimes: 9_500 }],
  created_at: "2026-11-30T08:00:00.000Z",
  eta_at: "2026-12-01T12:00:00Z",
  sender: { name: "Amel Test", phone: "+21698000001", address: "1 rue A", city: "Tunis" },
  recipient: { name: "Sami Test", phone: "+21698000002", address: "2 rue B", city: "Sfax" },
  parcels: [
    {
      id: uuid(301),
      index: 1,
      barcode: "BC-1",
      type: "medium",
      weight_declared_g: 1500,
      weight_measured_g: null,
      weight_tolerance_g: 500,
      proof_level: "codeOrPhotoWithPosition",
      proof_at: null,
      status: "to_collect",
      attempts: 0,
      cod_millimes: 0,
    },
  ],
  loss_reported: false,
  cancel: null,
  cancel_option: { option: "free", fee_millimes: null, travel_fees_millimes: 0 },
  fragile: false,
};

/** The name of the file in a multipart body (read byte for byte, so decoded here). */
const sentName = (call: Call) =>
  Buffer.from(/filename="([^"]+)"/.exec(call.multipart)?.[1] ?? "", "latin1").toString("utf8");

/** An upload the API accepts: the answer carries the name it was sent with. */
function accept(): Handler {
  let n = 0;
  return (call) => {
    n += 1;
    return { status: 201, body: meta(n, sentName(call)) };
  };
}

async function fakeApi(
  page: Page,
  on: Record<string, Handler> = {},
  kind: "customer" | "merchant" = "customer",
) {
  const calls: Call[] = [];
  const unexpected: string[] = [];
  const merchant = kind === "merchant";
  const me = {
    account_id: uuid(7),
    user_id: uuid(7),
    kind,
    role: merchant ? "admin" : null,
    contract: merchant ? "validated" : null,
    phone_verified: true,
    email_verified: false,
    password_set: true,
    name: "Nour Test",
    phone: "+21620000011",
    email: null,
    google: false,
    locale: "fr",
    notifications: NOTIFICATIONS,
    suspended: false,
  } satisfies S["Me"];
  await page.addInitScript(
    (session) => localStorage.setItem("fg.mock.session", JSON.stringify(session)),
    {
      accountId: uuid(7),
      userId: uuid(7),
      role: me.role,
      kind,
      contract: me.contract,
      phoneVerified: true,
      maskedPhone: "+216 20 ••• 011",
    },
  );
  const always: Record<string, Handler> = {
    "GET /v1/services": () => ok(catalog()),
    "GET /v1/me": () => ok(me),
    "GET /v1/orders": () => ok({ items: [ORDER], next_cursor: null }),
    "GET /v1/tickets/T-3001": () => ok(detail()),
  };
  await page.route("**/v1/**", async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    const key = `${request.method()} ${url.pathname}`;
    const multipart = (request.headers()["content-type"] ?? "").startsWith("multipart/");
    const raw = multipart ? (request.postDataBuffer()?.toString("latin1") ?? "") : "";
    const text = multipart ? null : request.postData();
    const call: Call = {
      method: request.method(),
      path: url.pathname,
      body: text ? (JSON.parse(text) as Record<string, unknown>) : null,
      multipart: raw,
      key: request.headers()["idempotency-key"] ?? null,
    };
    calls.push(call);
    const handler = on[key] ?? always[key];
    if (!handler) {
      unexpected.push(key);
      return route.fulfill({ status: 501 });
    }
    const reply = await handler(call);
    if ("lost" in reply) return route.abort("connectionreset");
    if ("raw" in reply) {
      // The contract check reads JSON bodies only: it would take these bytes for a body it does not list.
      return route.fulfill({
        status: reply.status,
        contentType: reply.type,
        headers: offContract("the bytes of a file"),
        body: reply.raw,
      });
    }
    return route.fulfill({
      status: reply.status,
      contentType: "application/json",
      body: reply.body === undefined ? undefined : JSON.stringify(reply.body),
    });
  });
  return {
    unexpected,
    calls: (key: string) => calls.filter((c) => `${c.method} ${c.path}` === key),
  };
}

const main = (page: Page) => page.locator("main");
const fill = (text: string, values: Record<string, string>) =>
  Object.entries(values).reduce((out, [key, value]) => out.replace(`{${key}}`, value), text);
const row = (page: Page, name: string) =>
  main(page).getByRole("listitem").filter({ hasText: name });
const UPLOAD = "POST /v1/ticket-attachments";
const CREATE = "POST /v1/tickets";
const REPLY = "POST /v1/tickets/T-3001/messages";
const created = (): Reply => ({ status: 201, body: { ref: "T-3001" } });

type Catalog = typeof frCatalog;

/** The new claim form, hydrated (RV-10), its subject and message filled. */
async function openNew(page: Page, locale: string, t: Catalog, space = "compte") {
  await page.goto(`/${locale}/${space}/reclamations/nouvelle?commande=${CODE}`);
  await expect(page.getByLabel(t.claims.new.message)).toBeVisible();
  await page.waitForLoadState("networkidle");
  await page.getByLabel(t.claims.new.category).selectOption("damage");
  await page.getByLabel(t.claims.new.foundOn).fill("2026-12-01");
  await page.getByLabel(t.claims.new.message).fill("Voir les photos.");
}

async function openThread(page: Page, locale: string, space = "compte") {
  await page.goto(`/${locale}/${space}/reclamations/T-3001`);
  await expect(main(page).getByRole("textbox")).toBeVisible();
  await page.waitForLoadState("networkidle");
}

const picker = (page: Page) => page.locator('input[type="file"]');
const send = (page: Page, t: Catalog) =>
  main(page).getByRole("button", { name: t.claims.new.submit, exact: true });
const reply = (page: Page, t: Catalog) =>
  main(page).getByRole("button", { name: t.claims.detail.reply.submit, exact: true });
const removeButton = (page: Page, t: Catalog, name: string) =>
  row(page, name).getByRole("button", { name: fill(t.claims.new.removeAttachment, { name }) });
const openName = (t: Catalog, name: string) =>
  new RegExp(`^${fill(t.claims.detail.openFile, { name, size: ".+" })}$`);

async function expectClean(page: Page) {
  expect(await noOverflow(page), "horizontal overflow in px").toBeLessThanOrEqual(0);
  expect(await axe(page), "axe violations").toEqual([]);
}

for (const [locale, t] of LOCALES) {
  const texts = t.claims.new;
  const problems = texts.errors;

  test.describe(locale, () => {
    for (const space of ["compte", "pro"] as const) {
      test(`ESP-06 T30 ${space}: a new claim sends a picture and a PDF, and the thread shows both`, async ({
        page,
      }) => {
        let files: FileMeta[] = [];
        const api = await fakeApi(
          page,
          {
            [UPLOAD]: accept(),
            [CREATE]: () => {
              files = [meta(1, "colis.png"), meta(2, "facture.pdf")];
              return created();
            },
            "GET /v1/tickets/T-3001": () =>
              ok(detail([message(1, "client", "Voir les photos.", files)])),
          },
          space === "pro" ? "merchant" : "customer",
        );
        await openNew(page, locale, t, space);
        await picker(page).setInputFiles([picture("colis.png"), pdf("facture.pdf")]);
        for (const name of ["colis.png", "facture.pdf"]) {
          await expect(row(page, name)).toContainText(texts.ready);
        }
        await expect(row(page, "colis.png").locator("img")).toBeVisible();
        const uploads = api.calls(UPLOAD);
        expect(uploads.map(sentName)).toEqual(["colis.png", "facture.pdf"]);
        for (const upload of uploads) {
          expect(upload.multipart.match(/Content-Disposition: form-data/g)).toHaveLength(1);
          expect(upload.multipart).toContain('name="file"');
          expect(upload.key).toMatch(/^[0-9a-f-]{36}$/);
        }
        expect(uploads[0]!.key).not.toBe(uploads[1]!.key);
        await send(page, t).click();
        await expect(page).toHaveURL(new RegExp(`/${locale}/${space}/reclamations/T-3001$`));
        expect(api.calls(CREATE)[0]?.body).toEqual({
          order_code: CODE,
          category: "damage",
          found_on: "2026-12-01",
          message: "Voir les photos.",
          attachment_ids: [uuid(901), uuid(902)],
        });
        for (const name of ["colis.png", "facture.pdf"]) {
          await expect(main(page).getByRole("button", { name: openName(t, name) })).toBeVisible();
        }
        expect(api.unexpected).toEqual([]);
      });

      test(`ESP-06 EX10 ${space}: a reply sends its file`, async ({ page }) => {
        const api = await fakeApi(
          page,
          {
            [UPLOAD]: accept(),
            [REPLY]: () => ({ status: 201, body: message(2, "client", "Voici la photo.") }),
          },
          space === "pro" ? "merchant" : "customer",
        );
        await openThread(page, locale, space);
        await main(page).getByRole("textbox").fill("Voici la photo.");
        await picker(page).setInputFiles(picture("colis.png"));
        await expect(row(page, "colis.png")).toContainText(texts.ready);
        await reply(page, t).click();
        await expect.poll(() => api.calls(REPLY).length).toBe(1);
        expect(api.calls(REPLY)[0]?.body).toEqual({
          message: "Voici la photo.",
          attachment_ids: [uuid(901)],
        });
        await expect(main(page).getByRole("textbox")).toHaveValue("");
        await expect(row(page, "colis.png")).toHaveCount(0);
      });
    }

    test("SEC10 ESP-06: a PDF that cannot be taken says why and what to send", async ({ page }) => {
      await page.setViewportSize({ width: 360, height: 800 });
      await fakeApi(page, {
        [UPLOAD]: () => refuse(400, "VALIDATION_FAILED", "file", "pdfRefused"),
      });
      await openNew(page, locale, t);
      await picker(page).setInputFiles({
        name: "contrat.pdf",
        mimeType: "application/pdf",
        buffer: Buffer.from("%PDF-1.4 fake"),
      });
      await expect(row(page, "contrat.pdf")).toContainText(
        fill(t.forms.errors.pdfRefused, { pages: "50" }),
      );
      expect(await axe(page)).toEqual([]);
      expect(await noOverflow(page)).toBeLessThanOrEqual(0);
    });

    test("EX10: a file too large, of a wrong kind or refused by the antivirus blocks the send until removed", async ({
      page,
    }) => {
      const api = await fakeApi(page, {
        [UPLOAD]: () => refuse(422, "RULE_REFUSED", "file", "infected"),
        [CREATE]: created,
      });
      await openNew(page, locale, t);
      const cases = [
        [
          picture("grand.png", Buffer.alloc(5 * MB + 1, 1)),
          fill(problems.fileTooLarge, { size: "5" }),
        ],
        [
          {
            name: "note.docx",
            mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            buffer: Buffer.alloc(100, 1),
          },
          problems.fileBadType,
        ],
        [picture("virus.png"), problems.fileInfected],
      ] as const;
      for (const [file, text] of cases) {
        await picker(page).setInputFiles(file);
        await expect(row(page, file.name)).toContainText(text);
        await send(page, t).click();
        await expect(main(page).getByText(problems.filesBlocked)).toBeVisible();
        const remove = row(page, file.name).getByRole("button", {
          name: fill(texts.removeAttachment, { name: file.name }),
        });
        await expect(remove).toBeFocused();
        await expect(remove).toHaveAccessibleDescription(new RegExp(problems.filesBlocked));
        expect(api.calls(CREATE)).toHaveLength(0);
        await remove.click();
        await expect(row(page, file.name)).toHaveCount(0);
        await expect(main(page).getByText(problems.filesBlocked)).toHaveCount(0);
      }
      // Only the file the browser could not judge was sent.
      expect(api.calls(UPLOAD).map(sentName)).toEqual(["virus.png"]);
      await send(page, t).click();
      await expect.poll(() => api.calls(CREATE).length).toBe(1);
      expect(api.calls(CREATE)[0]?.body).not.toHaveProperty("attachment_ids");
    });

    test("ESP-06: a sixth file is neither added nor uploaded", async ({ page }) => {
      const api = await fakeApi(page, { [UPLOAD]: accept() });
      await openNew(page, locale, t);
      await picker(page).setInputFiles(
        Array.from({ length: 6 }, (_, i) => pdf(`piece-${i + 1}.pdf`)),
      );
      await expect(row(page, "piece-5.pdf")).toContainText(texts.ready);
      await expect(row(page, "piece-6.pdf")).toHaveCount(0);
      await expect(
        main(page).getByText(fill(problems.attachmentTooMany, { count: "5" })),
      ).toBeVisible();
      expect(api.calls(UPLOAD)).toHaveLength(5);
    });

    test("EX10 RV-39: an upload that fails with 503 is retried with the same key", async ({
      page,
    }) => {
      let n = 0;
      const api = await fakeApi(page, {
        [UPLOAD]: (call) =>
          ++n === 1
            ? { status: 503, body: err("PROVIDER_UNAVAILABLE") }
            : { status: 201, body: meta(1, sentName(call)) },
      });
      await openNew(page, locale, t);
      await picker(page).setInputFiles(picture("colis.png"));
      await expect(row(page, "colis.png")).toContainText(problems.fileUnavailable);
      await row(page, "colis.png")
        .getByRole("button", { name: fill(texts.retryName, { name: "colis.png" }) })
        .click();
      await expect(row(page, "colis.png")).toContainText(texts.ready);
      const [first, second] = api.calls(UPLOAD);
      expect(second?.key).toBe(first?.key);
    });

    test("ESP-06: send pressed while files upload posts once, after them", async ({ page }) => {
      let finish = () => {};
      const held = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const api = await fakeApi(page, {
        [UPLOAD]: async (call) => {
          await held;
          return { status: 201, body: meta(1, sentName(call)) };
        },
        [CREATE]: created,
      });
      await openNew(page, locale, t);
      await picker(page).setInputFiles(picture("colis.png"));
      await expect(row(page, "colis.png")).toContainText(texts.uploading);
      await send(page, t).click();
      const busy = main(page).getByRole("button", { name: texts.sendingFiles });
      await expect(busy).toHaveAttribute("aria-disabled", "true");
      // A second press while it waits, and nothing that is shown can change.
      await busy.dispatchEvent("click");
      await expect(page.getByLabel(texts.message)).toHaveAttribute("readonly", "");
      await expect(
        row(page, "colis.png").getByRole("button", {
          name: fill(texts.removeAttachment, { name: "colis.png" }),
        }),
      ).toHaveAttribute("aria-disabled", "true");
      await expectClean(page);
      expect(api.calls(CREATE)).toHaveLength(0);
      finish();
      await expect(page).toHaveURL(/reclamations\/T-3001$/);
      expect(api.calls(CREATE)).toHaveLength(1);
      expect(api.calls(CREATE)[0]?.body).toMatchObject({ attachment_ids: [uuid(901)] });
    });

    test("EX10: an expired upload is sent again with a new key, then the claim goes", async ({
      page,
    }) => {
      let posts = 0;
      let uploads = 0;
      const api = await fakeApi(page, {
        [UPLOAD]: (call) => ({ status: 201, body: meta(++uploads, sentName(call)) }),
        [CREATE]: () =>
          ++posts === 1
            ? refuse(422, "RULE_REFUSED", "attachment_ids", "attachmentNotFound")
            : created(),
      });
      await openNew(page, locale, t);
      await picker(page).setInputFiles(picture("colis.png"));
      await expect(row(page, "colis.png")).toContainText(texts.ready);
      await send(page, t).click();
      await expect(row(page, "colis.png")).toContainText(problems.fileExpired);
      const retry = row(page, "colis.png").getByRole("button", {
        name: fill(texts.retryName, { name: "colis.png" }),
      });
      await expect(retry).toBeFocused();
      await expect(page.getByLabel(texts.message)).toHaveValue("Voir les photos.");
      await retry.click();
      await expect(row(page, "colis.png")).toContainText(texts.ready);
      await send(page, t).click();
      await expect(page).toHaveURL(/reclamations\/T-3001$/);
      const [first, second] = api.calls(UPLOAD);
      expect(second?.key).not.toBe(first?.key);
      expect(api.calls(CREATE)[1]?.body).toMatchObject({ attachment_ids: [uuid(902)] });
      expect(api.calls(CREATE)[1]?.key).not.toBe(api.calls(CREATE)[0]?.key);
    });

    test("T30 EX10: a staff picture opens in a dialog and a PDF is saved under its name", async ({
      page,
    }) => {
      const staff = [meta(1, "quai.png"), meta(2, "constat.pdf")];
      await fakeApi(page, {
        "GET /v1/tickets/T-3001": () =>
          ok(detail([message(1, "staff", "Voici nos constats.", staff)])),
        [`GET /v1/tickets/T-3001/attachments/${uuid(901)}`]: () => ({
          status: 200,
          type: "image/png",
          raw: png(64, 48),
        }),
        [`GET /v1/tickets/T-3001/attachments/${uuid(902)}`]: () => ({
          status: 200,
          type: "application/pdf",
          raw: PDF,
        }),
      });
      await openThread(page, locale);
      const opener = main(page).getByRole("button", { name: openName(t, "quai.png") });
      await opener.click();
      const dialog = page.getByRole("dialog", { name: "quai.png" });
      await expect(dialog.getByRole("img", { name: "quai.png" })).toBeVisible();
      await expect(dialog.getByRole("button", { name: t.claims.detail.close })).toBeFocused();
      await expect(dialog.getByRole("link", { name: t.claims.detail.save })).toHaveAttribute(
        "download",
        "quai.png",
      );
      await page.setViewportSize({ width: 360, height: 800 });
      await expectClean(page);
      await dialog.getByRole("button", { name: t.claims.detail.close }).click();
      await expect(dialog).toHaveCount(0);
      await expect(opener).toBeFocused();
      const download = page.waitForEvent("download");
      await main(page)
        .getByRole("button", { name: openName(t, "constat.pdf") })
        .click();
      const saved = await download;
      expect(saved.suggestedFilename()).toBe("constat.pdf");
      expect(readFileSync(await saved.path()).equals(PDF)).toBe(true);
    });

    test("EX10: a file that is gone or cannot be read says so under the files", async ({
      page,
    }) => {
      let n = 0;
      await fakeApi(page, {
        "GET /v1/tickets/T-3001": () =>
          ok(detail([message(1, "staff", "Voici.", [meta(1, "quai.png")])])),
        [`GET /v1/tickets/T-3001/attachments/${uuid(901)}`]: () =>
          ++n === 1
            ? { status: 404, body: err("NOT_FOUND") }
            : { status: 503, body: err("PROVIDER_UNAVAILABLE") },
      });
      await openThread(page, locale);
      const opener = main(page).getByRole("button", { name: openName(t, "quai.png") });
      await opener.click();
      await expect(main(page).getByRole("alert")).toHaveText(t.claims.detail.fileGone);
      await opener.click();
      await expect(main(page).getByRole("alert")).toHaveText(t.claims.detail.openFailed);
      await expect(page.getByRole("dialog")).toHaveCount(0);
    });

    test("ESP-06 EX10: a name with an apostrophe is sent with the curly one, the row keeps the person's own", async ({
      page,
    }) => {
      const api = await fakeApi(page, { [UPLOAD]: accept() });
      await openNew(page, locale, t);
      await picker(page).setInputFiles(picture("l'emballage.png"));
      await expect(row(page, "l'emballage.png")).toContainText(texts.ready);
      expect(api.calls(UPLOAD).map(sentName)).toEqual(["l’emballage.png"]);
    });

    test("ESP-06 keyboard: after a retry the focus is on the file's remove button", async ({
      page,
    }) => {
      let n = 0;
      await fakeApi(page, {
        [UPLOAD]: (call) =>
          ++n === 1
            ? { status: 503, body: err("PROVIDER_UNAVAILABLE") }
            : { status: 201, body: meta(1, sentName(call)) },
      });
      await openNew(page, locale, t);
      await picker(page).setInputFiles(picture("colis.png"));
      const retry = row(page, "colis.png").getByRole("button", {
        name: fill(texts.retryName, { name: "colis.png" }),
      });
      await retry.press("Enter");
      await expect(row(page, "colis.png")).toContainText(texts.ready);
      await expect(removeButton(page, t, "colis.png")).toBeFocused();
    });

    test("ESP-06 keyboard: after a removal the focus is on the next file, else the previous one, else Add", async ({
      page,
    }) => {
      await fakeApi(page, { [UPLOAD]: accept() });
      await openNew(page, locale, t);
      await picker(page).setInputFiles([pdf("un.pdf"), pdf("deux.pdf"), pdf("trois.pdf")]);
      await expect(row(page, "trois.pdf")).toContainText(texts.ready);
      await removeButton(page, t, "deux.pdf").press("Enter");
      await expect(removeButton(page, t, "trois.pdf")).toBeFocused();
      await removeButton(page, t, "trois.pdf").press("Enter");
      await expect(removeButton(page, t, "un.pdf")).toBeFocused();
      await removeButton(page, t, "un.pdf").press("Enter");
      await expect(main(page).getByRole("button", { name: texts.attach })).toBeFocused();
    });

    test("EX10 RV-39: a reply whose answer was lost, then edited, warns before it is sent twice", async ({
      page,
    }) => {
      let posts = 0;
      let uploads = 0;
      const gone = () => refuse(422, "RULE_REFUSED", "attachment_ids", "attachmentNotFound");
      const api = await fakeApi(page, {
        [UPLOAD]: (call) => ({ status: 201, body: meta(++uploads, sentName(call)) }),
        [REPLY]: () => {
          posts += 1;
          if (posts === 1) return { lost: true };
          if (posts < 4) return gone();
          return { status: 201, body: message(2, "client", "Voici la photo, corrigée.") };
        },
      });
      await openThread(page, locale);
      const box = main(page).getByRole("textbox");
      await box.fill("Voici la photo.");
      await picker(page).setInputFiles(picture("colis.png"));
      await expect(row(page, "colis.png")).toContainText(texts.ready);
      await reply(page, t).click();
      await expect(main(page).getByRole("alert")).toContainText(problems.network);

      await box.fill("Voici la photo, corrigée.");
      await reply(page, t).click();
      const alert = main(page).getByRole("alert");
      await expect(alert).toContainText(problems.maybeSent);
      await expect(row(page, "colis.png")).toContainText(texts.ready);
      await expect(main(page).getByText(problems.fileExpired)).toHaveCount(0);
      await expectClean(page);
      const reads = api.calls("GET /v1/tickets/T-3001").length;
      await alert.getByRole("button", { name: t.claims.detail.reply.refresh }).click();
      await expect.poll(() => api.calls("GET /v1/tickets/T-3001").length).toBe(reads + 1);
      await expect(box).toHaveValue("Voici la photo, corrigée.");
      await expect(row(page, "colis.png")).toContainText(texts.ready);
      expect(api.calls(REPLY)).toHaveLength(2);

      // Sent again all the same: the files have to go again, so the person is not stuck.
      await reply(page, t).click();
      await expect(row(page, "colis.png")).toContainText(problems.fileExpired);
      await expect(main(page).getByText(problems.maybeSent)).toHaveCount(0);
      await row(page, "colis.png")
        .getByRole("button", { name: fill(texts.retryName, { name: "colis.png" }) })
        .click();
      await expect(row(page, "colis.png")).toContainText(texts.ready);
      await reply(page, t).click();
      await expect(box).toHaveValue("");
      expect(api.calls(REPLY).map((c) => c.body)).toEqual([
        { message: "Voici la photo.", attachment_ids: [uuid(901)] },
        { message: "Voici la photo, corrigée.", attachment_ids: [uuid(901)] },
        { message: "Voici la photo, corrigée.", attachment_ids: [uuid(901)] },
        { message: "Voici la photo, corrigée.", attachment_ids: [uuid(902)] },
      ]);
    });

    test("ESP-06 RV-39: a refresh that fails keeps the typed reply and its file, and says so", async ({
      page,
    }) => {
      let posts = 0;
      let down: 500 | 401 | null = null;
      let updated = false;
      const api = await fakeApi(page, {
        [UPLOAD]: (call) => ({ status: 201, body: meta(1, sentName(call)) }),
        [REPLY]: () =>
          ++posts === 1
            ? { lost: true }
            : refuse(422, "RULE_REFUSED", "attachment_ids", "attachmentNotFound"),
        "GET /v1/tickets/T-3001": () => {
          if (down)
            return { status: down, body: err(down === 401 ? "AUTH_REQUIRED" : "INTERNAL_ERROR") };
          const first = message(1, "client", "Colis abîmé.");
          return ok(detail(updated ? [first, message(2, "client", "Voici la photo.")] : [first]));
        },
      });
      await openThread(page, locale);
      const box = main(page).getByRole("textbox");
      await box.fill("Voici la photo.");
      await picker(page).setInputFiles(picture("colis.png"));
      await expect(row(page, "colis.png")).toContainText(texts.ready);
      await reply(page, t).click();
      await expect(main(page).getByRole("alert")).toContainText(problems.network);
      await box.fill("Voici la photo, corrigée.");
      await reply(page, t).click();
      const alert = main(page).getByRole("alert");
      await expect(alert).toContainText(problems.maybeSent);

      down = 500;
      const refresh = alert.getByRole("button", { name: t.claims.detail.reply.refresh });
      await refresh.click();
      await expect(alert).toContainText(t.claims.detail.error.title);
      await expect(box).toHaveValue("Voici la photo, corrigée.");
      await expect(row(page, "colis.png")).toContainText(texts.ready);
      await expectClean(page);

      down = null;
      updated = true;
      await refresh.click();
      await expect(main(page).getByText("Voici la photo.", { exact: true })).toBeVisible();
      await expect(main(page).getByText(t.claims.detail.error.title)).toHaveCount(0);
      await expect(box).toHaveValue("Voici la photo, corrigée.");
      await expect(row(page, "colis.png")).toContainText(texts.ready);
      expect(api.calls(REPLY)).toHaveLength(2);

      // The session is gone: sign in, and come back to this claim.
      down = 401;
      await refresh.click();
      await expect(page).toHaveURL(/\/connexion\?.*T-3001/);
    });

    test("ESP-06 RV-39: a refresh that reads a closed claim keeps the typed reply and its file", async ({
      page,
    }) => {
      let posts = 0;
      let closed = false;
      await fakeApi(page, {
        [UPLOAD]: (call) => ({ status: 201, body: meta(1, sentName(call)) }),
        [REPLY]: () =>
          ++posts === 1
            ? { lost: true }
            : refuse(422, "RULE_REFUSED", "attachment_ids", "attachmentNotFound"),
        "GET /v1/tickets/T-3001": () => ok(closed ? { ...detail(), state: "archived" } : detail()),
      });
      await openThread(page, locale);
      const box = main(page).getByRole("textbox");
      await box.fill("Voici la photo.");
      await picker(page).setInputFiles(picture("colis.png"));
      await expect(row(page, "colis.png")).toContainText(texts.ready);
      await reply(page, t).click();
      await expect(main(page).getByRole("alert")).toContainText(problems.network);
      await box.fill("Voici la photo, corrigée.");
      await reply(page, t).click();
      const alert = main(page).getByRole("alert");
      await expect(alert).toContainText(problems.maybeSent);

      closed = true;
      await alert.getByRole("button", { name: t.claims.detail.reply.refresh }).click();
      await expect(main(page).getByText(t.claims.detail.archived)).toBeVisible();
      await expect(box).toHaveValue("Voici la photo, corrigée.");
      await expect(box).toHaveAttribute("readonly", "");
      await expect(row(page, "colis.png")).toContainText(texts.ready);
      await expect(removeButton(page, t, "colis.png")).toHaveAttribute("aria-disabled", "true");
      await expect(reply(page, t)).toHaveCount(0);
      await expectClean(page);
    });

    for (const space of ["compte", "pro"] as const) {
      test(`EX10 RV-39 ${space}: a new claim whose answer was lost, then edited, warns before it is made twice`, async ({
        page,
      }) => {
        let posts = 0;
        const api = await fakeApi(
          page,
          {
            [UPLOAD]: accept(),
            [CREATE]: () =>
              ++posts === 1
                ? { lost: true }
                : refuse(422, "RULE_REFUSED", "attachment_ids", "attachmentNotFound"),
          },
          space === "pro" ? "merchant" : "customer",
        );
        await openNew(page, locale, t, space);
        await picker(page).setInputFiles(picture("colis.png"));
        await expect(row(page, "colis.png")).toContainText(texts.ready);
        await send(page, t).click();
        await expect(main(page).getByRole("alert")).toContainText(problems.network);

        await page.getByLabel(texts.message).fill("Voir la photo, corrigée.");
        await send(page, t).click();
        const alert = main(page).getByRole("alert");
        await expect(alert).toContainText(problems.maybeSent);
        await expect(alert.getByRole("link", { name: texts.viewClaims })).toHaveAttribute(
          "href",
          `/${locale}/${space}/reclamations`,
        );
        await expect(row(page, "colis.png")).toContainText(texts.ready);
        await expectClean(page);
        expect(api.calls(CREATE)).toHaveLength(2);

        await send(page, t).click();
        await expect(row(page, "colis.png")).toContainText(problems.fileExpired);
        await expect(main(page).getByText(problems.maybeSent)).toHaveCount(0);
        expect(api.calls(CREATE).map((c) => c.body?.message)).toEqual([
          "Voir les photos.",
          "Voir la photo, corrigée.",
          "Voir la photo, corrigée.",
        ]);
      });
    }

    test("ESP-06: at 360 px the rows of every state and the files of a thread fit and pass axe", async ({
      page,
    }) => {
      await page.setViewportSize({ width: 360, height: 800 });
      const long = "photo-du-colis-abime-a-la-livraison-vue-de-face-et-de-cote.png";
      await fakeApi(page, {
        [UPLOAD]: (call) =>
          sentName(call) === "panne.png"
            ? { status: 503, body: err("PROVIDER_UNAVAILABLE") }
            : { status: 201, body: meta(1, sentName(call)) },
        "GET /v1/tickets/T-3001": () =>
          ok(
            detail([
              message(1, "client", "Colis abîmé.", [meta(1, long)]),
              message(2, "staff", "Voici nos constats.", [meta(2, "constat.pdf")]),
            ]),
          ),
      });
      await openNew(page, locale, t);
      await picker(page).setInputFiles([
        picture(long),
        picture("panne.png"),
        { name: "note.docx", mimeType: "application/msword", buffer: Buffer.alloc(9, 1) },
      ]);
      await expect(row(page, "panne.png")).toContainText(problems.fileUnavailable);
      await send(page, t).click();
      await expect(main(page).getByText(problems.filesBlocked)).toBeVisible();
      await expectClean(page);
      await openThread(page, locale);
      await expect(main(page).getByRole("button", { name: openName(t, long) })).toBeVisible();
      await picker(page).setInputFiles(picture("reponse.png"));
      await expect(row(page, "reponse.png")).toContainText(texts.ready);
      await expectClean(page);
    });
  });
}
