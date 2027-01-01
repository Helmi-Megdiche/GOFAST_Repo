import { createHash, randomBytes } from "node:crypto";
import { type Page, type Route } from "@playwright/test";
import { expect, offContract, test } from "./contract";
import ar from "@fastgo/i18n/ar";
import fr from "@fastgo/i18n/fr";
import type { components } from "@fastgo/contract";
import { axe, noOverflow, openForm, watchCspViolations } from "./helpers";

/**
 * FE-06 (GH-33): the contact form on the API adapter (playwright.api.config.ts). Built with
 * NEXT_PUBLIC_API_DOMAINS=auth,orders,pricing,account, so the form goes to /v1/contact-requests and the
 * captcha is the self-hosted ALTCHA widget fed by GET /v1/captcha-challenges. Every /v1 call is
 * answered here with page.route; no API runs. Answers are typed on the contract, and the fake checks
 * what it receives the way the API does (the proof of work is really solved and checked, once).
 * Fake names, phones and files only.
 */

type Challenge = components["schemas"]["CaptchaChallenge"];
type Created = components["schemas"]["ContactRequestCreated"];
type Field = components["schemas"]["FieldError"];
type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | "abort";

const err = (code: string, fields: Field[] = []) => ({
  error: { code, message: "SERVER TEXT, never shown", fields, trace_id: "tr-e2e" },
});
const REFERENCE: Created = {
  reference: "T-0042",
  received_at: "2026-12-14T09:30:00Z",
  receipt_email: false,
};
const TEXT_FIELDS = [
  "type",
  "name",
  "phone",
  "email",
  "tracking_code",
  "message",
  "altcha",
  "locale",
];

type Seen = {
  key: string | null;
  contentType: string | null;
  fields: Record<string, string>;
  names: string[];
  file: { name: string; size: number } | null;
  altcha: { challenge: string; number: number; salt: string } | null;
};

async function fakeApi(page: Page) {
  const state = {
    challenges: 0,
    /** Seconds of Retry-After on every challenge request; null = no limit. */
    challengeLimit: null as number | null,
    posts: [] as Seen[],
    /** The next answers of POST /v1/contact-requests, in order; then 201. */
    next: [] as Reply[],
    used: new Set<string>(),
    issued: new Map<string, Challenge>(),
  };
  await page.route("**/v1/**", async (route: Route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    // FE-12: the page reads the head office; here no address is set (head-office-api.spec.ts).
    if (path === "/v1/head-office") return route.fulfill({ json: { head_office: null } });
    if (request.method() === "GET" && path === "/v1/captcha-challenges") {
      if (state.challengeLimit !== null) {
        return route.fulfill({
          status: 429,
          contentType: "application/json",
          headers: { "retry-after": String(state.challengeLimit) },
          body: JSON.stringify(err("TOO_MANY_ATTEMPTS")),
        });
      }
      state.challenges += 1;
      const salt = `${randomBytes(12).toString("hex")}?expires=${Math.floor(Date.now() / 1000) + 600}&`;
      const number = 1 + Math.floor(Math.random() * 400);
      const challenge: Challenge = {
        algorithm: "SHA-256",
        challenge: createHash("sha256").update(`${salt}${number}`).digest("hex"),
        maxnumber: 500,
        salt,
        signature: randomBytes(32).toString("hex"),
      };
      state.issued.set(challenge.signature, challenge);
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: { "cache-control": "no-store" },
        body: JSON.stringify(challenge),
      });
    }
    if (request.method() === "POST" && path === "/v1/contact-requests") {
      const raw = request.postDataBuffer() ?? Buffer.alloc(0);
      const seen = parseMultipart(raw, request.headers());
      state.posts.push({ ...seen, key: request.headers()["idempotency-key"] ?? null });
      // The contract's PhoneE164: the real API refuses anything else (B1 of the review)
      if (!/^\+216[0-9]{8}$/.test(seen.fields.phone ?? "")) {
        return route.fulfill({
          status: 400,
          contentType: "application/json",
          body: JSON.stringify(err("VALIDATION_FAILED", [{ name: "phone", reason: "pattern" }])),
        });
      }
      const reply = state.next.shift() ?? { status: 201, body: REFERENCE };
      if (reply === "abort") return route.abort("connectionreset");
      return route.fulfill({
        status: reply.status,
        contentType: "application/json",
        // 413 is the proxy's answer to an oversized body, not the API's: off the contract on purpose
        headers: {
          ...reply.headers,
          ...(reply.status === 413 ? offContract("413 comes from the proxy, not the API") : {}),
        },
        body: JSON.stringify(reply.body ?? {}),
      });
    }
    return route.fulfill({ status: 501, contentType: "application/json", body: "{}" });
  });
  return state;
}

/** A multipart/form-data body into its text fields and its file part (what the API's parser sees). */
function parseMultipart(raw: Buffer, headers: Record<string, string>): Omit<Seen, "key"> {
  const contentType = headers["content-type"] ?? null;
  const boundary = /boundary=(.+)$/.exec(contentType ?? "")?.[1] ?? "";
  const fields: Record<string, string> = {};
  const names: string[] = [];
  let file: Seen["file"] = null;
  for (const part of raw.toString("latin1").split(`--${boundary}`)) {
    const head = /name="([^"]*)"(?:; filename="([^"]*)")?/.exec(part);
    if (!head) continue;
    const [, name = "", filename] = head;
    names.push(name);
    const body = part.slice(part.indexOf("\r\n\r\n") + 4, part.length - 2);
    if (filename !== undefined) file = { name: filename, size: Buffer.byteLength(body, "latin1") };
    else fields[name] = Buffer.from(body, "latin1").toString("utf8");
  }
  let altcha: Seen["altcha"] = null;
  try {
    const payload = JSON.parse(Buffer.from(fields.altcha ?? "", "base64").toString("utf8"));
    altcha = { challenge: payload.challenge, number: payload.number, salt: payload.salt };
  } catch {
    // a missing or malformed answer stays null
  }
  return { contentType, fields, names, file, altcha };
}

const solved = (seen: Seen) =>
  !!seen.altcha &&
  createHash("sha256").update(`${seen.altcha.salt}${seen.altcha.number}`).digest("hex") ===
    seen.altcha.challenge;

async function fill(page: Page) {
  await page.getByRole("textbox", { name: "Nom", exact: true }).fill("Amel Test");
  await page.getByRole("textbox", { name: "Téléphone", exact: true }).fill("+216 98 000 001");
  await page.getByRole("textbox", { name: "E-mail", exact: true }).fill("amel@example.test");
  await page.getByRole("textbox", { name: "Message", exact: true }).fill("Bonjour, un devis.");
}

/** The widget's checkbox (its text is the catalog's), ticked, then wait for the proof of work. */
const widgetBox = (page: Page) => page.getByRole("checkbox", { name: "Je ne suis pas un robot" });
async function solve(page: Page) {
  await widgetBox(page).click();
  await expect(page.getByText("Vérifié")).toBeVisible();
}
const send = (page: Page) => page.getByRole("button", { name: "Envoyer ma demande" });
const alert = (page: Page) => page.locator("main").getByRole("alert");

test("FE-06 the form opens a ticket through the API: multipart, one key, a solved challenge, no file part", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await openForm(page, "/fr/contact");
  await fill(page);
  await page.getByLabel("Numéro de suivi (facultatif)").fill("fg-7k4m-2qxp");
  await solve(page);
  await send(page).click();
  await expect(page.getByText("Votre demande est enregistrée.")).toBeVisible();
  // The reference of the API, never the mock's TK-20481 (RV-28)
  await expect(page.getByText("T-0042")).toBeVisible();
  await expect(page.getByText("TK-20481")).toHaveCount(0);
  await expect(page.getByText("Cette référence est votre accusé de réception")).toBeVisible();
  await expect(page.getByText("vous est envoyé automatiquement")).toHaveCount(0);
  expect(api.posts).toHaveLength(1);
  const [post] = api.posts;
  expect(post?.contentType).toMatch(/^multipart\/form-data; boundary=/);
  expect(post?.key).toMatch(/^[0-9a-f-]{36}$/);
  expect(post?.names.sort()).toEqual([...TEXT_FIELDS].sort());
  expect(post?.fields).toMatchObject({
    type: "question",
    name: "Amel Test",
    phone: "+21698000001",
    email: "amel@example.test",
    tracking_code: "fg-7k4m-2qxp",
    message: "Bonjour, un devis.",
    locale: "fr",
  });
  expect(post?.file).toBeNull();
  expect(solved(post!)).toBe(true);
});

for (const receipt of [true, false]) {
  test(`FE-06 R904 on the Arabic page the locale is sent, and the answer says ${receipt ? "the e-mail" : "no e-mail"}`, async ({
    page,
  }) => {
    const api = await fakeApi(page);
    api.next.push({ status: 201, body: { ...REFERENCE, receipt_email: receipt } });
    await openForm(page, "/ar/contact");
    const t = ar.contact;
    for (const [label, value] of [
      [t.form.name, "Amel Test"],
      [t.form.phone, "98 000 001"],
      [t.form.email, "amel@example.test"],
      [t.form.message, "Bonjour, un devis."],
    ] as const)
      await page.getByRole("textbox", { name: label, exact: true }).fill(value);
    await page.getByRole("checkbox", { name: t.form.captcha }).click();
    await expect(page.getByText(t.captcha.verified, { exact: true })).toBeVisible();
    await page.getByRole("button", { name: t.form.submit }).click();
    await expect(page.getByText("T-0042")).toBeVisible();
    await expect(page.getByText(receipt ? t.success.textEmail : t.success.textApi)).toBeVisible();
    await expect(page.getByText(receipt ? t.success.textApi : t.success.textEmail)).toHaveCount(0);
    expect(api.posts[0]?.fields.locale).toBe("ar");
  });
}

test("FE-06 a chosen file is one part named file with its bytes (the 5 MB form check stays)", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await openForm(page, "/fr/contact");
  await fill(page);
  await page.locator('input[type="file"]').setInputFiles({
    name: "devis.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from("%PDF-1.4 fake"),
  });
  await solve(page);
  await send(page).click();
  await expect(page.getByText("T-0042")).toBeVisible();
  expect(api.posts[0]?.file).toEqual({ name: "devis.pdf", size: 13 });
});

for (const lang of ["fr", "ar", "en"] as const) {
  for (const width of [1440, 360]) {
    test(`FE-06 ${lang} at ${width} px: the widget has its own words, axe is clean, no overflow, no CSP violation`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      const violations = watchCspViolations(page);
      await fakeApi(page);
      await openForm(page, `/${lang}/contact`);
      const words = {
        fr: ["Je ne suis pas un robot", "Vérifié"],
        en: ["I am not a robot", "Verified"],
        ar: ["أنا لست روبوتًا", "تم التحقق"],
      }[lang];
      const box = page.getByRole("checkbox", { name: words[0]! });
      await expect(box).toBeVisible();
      expect(await axe(page), `axe before ${lang}`).toEqual([]);
      await box.click();
      await expect(page.getByText(words[1]!, { exact: true })).toBeVisible();
      expect(await axe(page), `axe after ${lang}`).toEqual([]);
      expect(await noOverflow(page)).toBeLessThanOrEqual(1);
      expect(violations).toEqual([]);
      await page.screenshot({ path: `test-results/shots/contact-api-${lang}-${width}.png` });
    });
  }
}

test("FE-06 the widget is reached and ticked with the keyboard", async ({ page }) => {
  await fakeApi(page);
  await openForm(page, "/fr/contact");
  const box = widgetBox(page);
  await box.focus();
  await page.keyboard.press("Space");
  await expect(page.getByText("Vérifié")).toBeVisible();
});

test("FE-06 the form refuses to send without the solved challenge", async ({ page }) => {
  const api = await fakeApi(page);
  await openForm(page, "/fr/contact");
  await fill(page);
  await send(page).click();
  await expect(page.getByText("Confirmez que vous n'êtes pas un robot.")).toBeVisible();
  expect(api.posts).toHaveLength(0);
});

test("FE-06 a lost answer and a 503 keep the key and the captcha answer; 429 says when; the new request after success has a new key", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await openForm(page, "/fr/contact");
  await fill(page);
  await solve(page);
  api.next.push(
    "abort",
    { status: 503, body: err("PROVIDER_UNAVAILABLE") },
    { status: 429, body: err("TOO_MANY_ATTEMPTS"), headers: { "retry-after": "90" } },
  );
  await send(page).click();
  await expect(alert(page)).toContainText("ne sera enregistrée qu'une fois");
  await send(page).click();
  await expect(alert(page)).toContainText("ne sera enregistrée qu'une fois");
  await send(page).click();
  await expect(alert(page)).toContainText("Réessayez dans 2 min");
  await send(page).click();
  await expect(page.getByText("T-0042")).toBeVisible();
  expect(api.posts).toHaveLength(4);
  // same key and same answer for every retry; the answer was solved once, no new challenge
  expect(new Set(api.posts.map((p) => p.key)).size).toBe(1);
  expect(new Set(api.posts.map((p) => p.fields.altcha)).size).toBe(1);
  expect(api.challenges).toBe(1);
  // a second request after success is a new request
  await page.getByRole("button", { name: "Envoyer une autre demande" }).click();
  await fill(page);
  await solve(page);
  await send(page).click();
  await expect(page.getByText("T-0042")).toBeVisible();
  expect(api.posts[4]?.key).not.toBe(api.posts[0]?.key);
});

test("FE-06 a full file store (503 storageFull) is said on the attachment, in French", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await openForm(page, "/fr/contact");
  await fill(page);
  await page.locator('input[type="file"]').setInputFiles({
    name: "devis.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from("%PDF-1.4 fake"),
  });
  await solve(page);
  api.next.push({
    status: 503,
    body: err("PROVIDER_UNAVAILABLE", [{ name: "file", reason: "storageFull" }]),
  });
  await send(page).click();
  await expect(
    page.getByText(
      "Nous ne pouvons pas recevoir de fichier pour le moment. Envoyez votre message sans fichier, ou réessayez plus tard.",
    ),
  ).toBeVisible();
  expect(api.posts).toHaveLength(1);
});

test("SEC10 FE-06: a PDF that cannot be taken says why and what to send, on the attachment", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await openForm(page, "/fr/contact");
  await fill(page);
  await page.locator('input[type="file"]').setInputFiles({
    name: "devis.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from("%PDF-1.4 fake"),
  });
  await solve(page);
  api.next.push({
    status: 400,
    body: err("VALIDATION_FAILED", [{ name: "file", reason: "pdfRefused" }]),
  });
  await send(page).click();
  await expect(page.getByText(fr.forms.errors.pdfRefused.replace("{pages}", "50"))).toBeVisible();
  expect(api.posts).toHaveLength(1);
});

test("FE-06 a refused captcha asks for a new challenge and keeps the key", async ({ page }) => {
  const api = await fakeApi(page);
  await openForm(page, "/fr/contact");
  await fill(page);
  await solve(page);
  api.next.push({
    status: 422,
    body: err("RULE_REFUSED", [{ name: "captcha", reason: "failed" }]),
  });
  await send(page).click();
  await expect(alert(page)).toContainText("La vérification anti-robot a échoué");
  await expect(widgetBox(page)).not.toBeChecked();
  expect(api.challenges).toBeGreaterThanOrEqual(1);
  await solve(page);
  await send(page).click();
  await expect(page.getByText("T-0042")).toBeVisible();
  expect(api.posts).toHaveLength(2);
  expect(api.posts[1]?.key).toBe(api.posts[0]?.key);
  expect(api.posts[1]?.fields.altcha).not.toBe(api.posts[0]?.fields.altcha);
});

test("FE-06 400 field reasons show on their fields; a 409 takes a new key; a 413 is the 5 MB message", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await openForm(page, "/fr/contact");
  await fill(page);
  await solve(page);
  api.next.push(
    {
      status: 400,
      body: err("VALIDATION_FAILED", [
        { name: "email", reason: "format" },
        { name: "message", reason: "maxLength" },
        { name: "name", reason: "maxLength" },
      ]),
    },
    { status: 409, body: err("KEY_REUSED") },
    { status: 413, body: {} },
  );
  await send(page).click();
  await expect(page.getByText("Adresse e-mail invalide.")).toBeVisible();
  await expect(page.getByText("Le message ne peut pas dépasser 2 000 caractères.")).toBeVisible();
  await expect(page.getByText("Le nom ne peut pas dépasser 100 caractères.")).toBeVisible();
  await expect(alert(page)).toHaveCount(0);
  await send(page).click();
  await expect(alert(page)).toContainText("n'a pas pu être rapprochée");
  await send(page).click();
  await expect(page.getByText("Le fichier dépasse 5 Mo.")).toBeVisible();
  expect(api.posts[1]?.key).toBe(api.posts[0]?.key);
  expect(api.posts[2]?.key).not.toBe(api.posts[1]?.key);
});

test("FE-06 a name over 100 characters is refused on its field before anything is sent (S2)", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await openForm(page, "/fr/contact");
  await fill(page);
  await page.getByRole("textbox", { name: "Nom", exact: true }).fill("x".repeat(101));
  await solve(page);
  await send(page).click();
  await expect(page.getByText("Le nom ne peut pas dépasser 100 caractères.")).toBeVisible();
  expect(api.posts).toHaveLength(0);
});

test("FE-06 a phone typed with spaces goes out as +216XXXXXXXX, whatever the typing (B1)", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await openForm(page, "/fr/contact");
  await fill(page);
  await page.getByRole("textbox", { name: "Téléphone", exact: true }).fill("98 000 001");
  await solve(page);
  await send(page).click();
  await expect(page.getByText("T-0042")).toBeVisible();
  expect(api.posts[0]?.fields.phone).toBe("+21698000001");
});

test("FE-06 a 429 on the challenge says how long to wait", async ({ page }) => {
  const api = await fakeApi(page);
  api.challengeLimit = 120;
  await openForm(page, "/fr/contact");
  await widgetBox(page).click();
  await expect(page.getByText("Trop de demandes. Réessayez dans 2 min.")).toBeVisible();
});

test("FE-06 the ALTCHA MIT notice is served and the widget points to it (S1)", async ({
  page,
  request,
}) => {
  await fakeApi(page);
  await openForm(page, "/fr/contact");
  await expect(page.locator('[data-licence="/third-party-licenses.txt"]')).toBeVisible();
  const response = await request.get("/third-party-licenses.txt");
  expect(response.status()).toBe(200);
  expect(await response.text()).toContain("Daniel Regeci");
});
