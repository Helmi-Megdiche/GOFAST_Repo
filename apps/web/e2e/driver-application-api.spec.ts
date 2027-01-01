import { createHash, randomBytes } from "node:crypto";
import { type Page, type Route } from "@playwright/test";
import type { components } from "@fastgo/contract";
import ar from "@fastgo/i18n/ar";
import en from "@fastgo/i18n/en";
import fr from "@fastgo/i18n/fr";
import { expect, offContract, test } from "./contract";
import { axe, noOverflow, openBeforeScripts, openForm, watchCspViolations } from "./helpers";

/**
 * FE-05 BO-11 (#62): the driver application (W08) on the API adapter (playwright.api.config.ts). Every
 * /v1 call is answered here; the captcha's proof of work is really solved. The fake keeps one upload
 * at a time, knows its tokens and names the missing papers, as the API does. Made-up people and files.
 */
type Challenge = components["schemas"]["CaptchaChallenge"];
type Field = components["schemas"]["FieldError"];
type Reply =
  { status: number; body?: unknown; headers?: Record<string, string> } | "abort" | "lost";

const CATALOG = { fr, ar, en };
const KINDS = ["cin", "licence", "registration", "insurance", "vehicle_photo", "bank_details"];
const WEB_KINDS = ["cin", "licence", "registration", "insurance", "vehiclePhoto", "bankDetails"];
const DRAFT_KEY = "fg-driver-application";

const err = (code: string, fields: Field[] = []) => ({
  error: { code, message: "SERVER TEXT, never shown", fields, trace_id: "tr-e2e" },
});
const refused = (name: string, reason: string): Reply => ({
  status: 422,
  body: err("RULE_REFUSED", [{ name, reason }]),
});
const limited: Reply = {
  status: 429,
  body: err("TOO_MANY_ATTEMPTS"),
  headers: { "retry-after": "90" },
};

type Upload = { token: string; kind: string; name: string; size: number };
type Sent = { upload_token: string; full_name: string; phone: string; vehicle: string };

async function fakeApi(page: Page) {
  const state = {
    starts: [] as string[],
    uploads: [] as Upload[],
    submits: [] as Sent[],
    /** The next answers of each route, in order; then the ordinary one. */
    next: { start: [] as Reply[], upload: [] as Reply[], submit: [] as Reply[] },
    tokens: new Map<string, { kinds: Set<string>; reference: string | null }>(),
    inFlight: 0,
    overlaps: 0,
    references: 0,
    /** Holds the answer of the send until it resolves. */
    hold: null as Promise<void> | null,
    holdUploads: null as Promise<void> | null,
  };
  const json = (route: Route, status: number, body: unknown, headers = {}) =>
    route.fulfill({
      status,
      contentType: "application/json",
      headers,
      body: JSON.stringify(body),
    });
  const scripted = (route: Route, reply: Reply) => {
    if (reply === "abort" || reply === "lost") return route.abort("connectionreset");
    return json(route, reply.status, reply.body ?? {}, {
      ...reply.headers,
      ...(reply.status === 413 ? offContract("413 comes from the proxy, not the API") : {}),
    });
  };

  await page.route("**/v1/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === "/v1/captcha-challenges") {
      const salt = `${randomBytes(12).toString("hex")}?expires=${Math.floor(Date.now() / 1000) + 600}&`;
      const number = 1 + Math.floor(Math.random() * 400);
      const challenge: Challenge = {
        algorithm: "SHA-256",
        challenge: createHash("sha256").update(`${salt}${number}`).digest("hex"),
        maxnumber: 500,
        salt,
        signature: randomBytes(32).toString("hex"),
      };
      return json(route, 200, challenge, { "cache-control": "no-store" });
    }
    if (path === "/v1/driver-application-uploads") {
      const { altcha } = request.postDataJSON() as { altcha: string };
      state.starts.push(altcha);
      const reply = state.next.start.shift();
      if (reply) return scripted(route, reply);
      const solved = JSON.parse(Buffer.from(altcha, "base64").toString("utf8"));
      const hash = createHash("sha256").update(`${solved.salt}${solved.number}`).digest("hex");
      if (hash !== solved.challenge) return scripted(route, refused("captcha", "failed"));
      const token = `tok-${randomBytes(8).toString("hex")}`;
      state.tokens.set(token, { kinds: new Set(), reference: null });
      return json(route, 201, {
        upload_token: token,
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      });
    }
    if (path === "/v1/driver-application-uploads/documents") {
      const upload = parseUpload(request.postDataBuffer() ?? Buffer.alloc(0), request.headers());
      state.uploads.push(upload);
      state.inFlight += 1;
      if (state.inFlight > 1) state.overlaps += 1;
      await new Promise((resolve) => setTimeout(resolve, 40));
      await state.holdUploads;
      state.inFlight -= 1;
      const reply = state.next.upload.shift();
      if (reply) return scripted(route, reply);
      const application = state.tokens.get(upload.token);
      if (!application || application.reference) {
        return scripted(route, refused("upload_token", "expired"));
      }
      application.kinds.add(upload.kind);
      return json(route, 201, {
        kind: upload.kind,
        content_type: "application/pdf",
        size_bytes: upload.size,
      });
    }
    if (path === "/v1/driver-applications") {
      const body = request.postDataJSON() as Sent;
      state.submits.push(body);
      await state.hold;
      const reply = state.next.submit.shift();
      if (reply && reply !== "lost") return scripted(route, reply);
      const application = state.tokens.get(body.upload_token);
      if (!application) return scripted(route, refused("upload_token", "expired"));
      if (!application.reference) {
        const missing = KINDS.filter((kind) => !application.kinds.has(kind));
        if (missing.length > 0) {
          const fields = missing.map((kind) => ({ name: `documents.${kind}`, reason: "missing" }));
          return json(route, 422, err("RULE_REFUSED", fields));
        }
        application.reference = `CL-${String(42 + state.references++).padStart(4, "0")}`;
      }
      // "lost": recorded, and the answer never arrives.
      if (reply === "lost") return scripted(route, reply);
      return json(route, 201, {
        reference: application.reference,
        received_at: "2026-12-23T09:30:00Z",
      });
    }
    return json(route, 501, {});
  });
  return state;
}

function parseUpload(raw: Buffer, headers: Record<string, string>): Upload {
  const boundary = /boundary=(.+)$/.exec(headers["content-type"] ?? "")?.[1] ?? "";
  const upload: Upload = { token: "", kind: "", name: "", size: 0 };
  for (const part of raw.toString("latin1").split(`--${boundary}`)) {
    const head = /name="([^"]*)"(?:; filename="([^"]*)")?/.exec(part);
    if (!head) continue;
    const [, name, filename] = head;
    const body = part.slice(part.indexOf("\r\n\r\n") + 4, part.length - 2);
    if (filename !== undefined) {
      upload.name = Buffer.from(filename, "latin1").toString("utf8");
      upload.size = body.length;
    } else if (name === "upload_token") upload.token = body;
    else if (name === "kind") upload.kind = body;
  }
  return upload;
}

const COPY = {
  fr: {
    robot: "Je ne suis pas un robot",
    name: "Nom complet",
    phone: "Téléphone",
    vehicle: "Véhicule",
    submit: "Envoyer ma candidature",
    sent: "Candidature envoyée.",
    keep: "Gardez cette référence.",
    check: "Nous vérifions vos documents.",
    contact: "Nous vous contacterons au +216 98 000 001.",
    received: "Reçu",
    tooLarge: "Le fichier dépasse 5 Mo.",
    badType: "Seuls les images et les PDF sont acceptés.",
    infected: "Ce fichier n'a pas passé le contrôle de sécurité.",
    count: (n: number) => `${n} sur 6`,
  },
  ar: {
    robot: "أنا لست روبوتًا",
    name: "الاسم الكامل",
    phone: "الهاتف",
    vehicle: "المركبة",
    submit: "إرسال ترشحي",
    sent: "تم إرسال الترشح.",
    keep: "احتفظ بهذا المرجع.",
    check: "سنتحقق من وثائقك.",
    contact: "سنتصل بك على الرقم +216 98 000 001.",
    received: "تم الاستلام",
    tooLarge: "حجم الملف يتجاوز 5 ميغابايت.",
    badType: "تُقبل الصور وملفات PDF فقط.",
    infected: "لم يجتز هذا الملف فحص الأمان.",
    count: (n: number) => `${n} من 6`,
  },
  en: {
    robot: "I am not a robot",
    name: "Full name",
    phone: "Phone",
    vehicle: "Vehicle",
    submit: "Send my application",
    sent: "Application sent.",
    keep: "Keep this reference.",
    check: "We will check your documents.",
    contact: "We will contact you on +216 98 000 001.",
    received: "Received",
    tooLarge: "The file is larger than 5 MB.",
    badType: "Only images and PDF files are accepted.",
    infected: "This file did not pass the security check.",
    count: (n: number) => `${n} of 6`,
  },
} as const;
type Lang = keyof typeof COPY;

const pdf = (name = "doc.pdf", size = 1000) => ({
  name,
  mimeType: "application/pdf",
  buffer: Buffer.alloc(size, 1),
});
const card = (page: Page, kind: string) => page.locator(`[data-document="${kind}"]`);
const picker = (page: Page, kind: string) => card(page, kind).locator("input:not([capture])");
const state = (page: Page, kind: string) => card(page, kind).locator("[aria-live] p");
const submit = (page: Page) => page.locator("main form button[type=submit]");
const nameField = (page: Page) => page.locator('input[autocomplete="name"]');
const phoneField = (page: Page) => page.locator("input[type=tel]");

async function solve(page: Page, lang: Lang = "fr") {
  await page.getByRole("checkbox", { name: COPY[lang].robot }).click();
}
async function fill(page: Page) {
  await nameField(page).fill("Amel Test");
  await phoneField(page).fill("98 000 001");
}
async function pickAll(page: Page, kinds = WEB_KINDS) {
  for (const kind of kinds) await picker(page, kind).setInputFiles(pdf(`${kind}.pdf`));
}
async function stored(page: Page, kinds = WEB_KINDS) {
  for (const kind of kinds) await expect(card(page, kind)).toHaveAttribute("data-state", "stored");
}
const draft = (page: Page) => page.evaluate((key) => sessionStorage.getItem(key), DRAFT_KEY);

async function open(page: Page, lang: Lang = "fr") {
  const api = await fakeApi(page);
  await openForm(page, `/${lang}/livreur`);
  return api;
}
/** Text typed, captcha solved, six papers stored. */
async function complete(page: Page) {
  await fill(page);
  await solve(page);
  await pickAll(page);
  await stored(page);
}

for (const lang of ["fr", "ar", "en"] as const) {
  for (const width of [1440, 360]) {
    test(`FE-05 BO-11 ${lang} at ${width} px: six papers, one at a time, then a reference`, async ({
      page,
    }) => {
      const copy = COPY[lang];
      await page.setViewportSize({ width, height: 900 });
      const violations = watchCspViolations(page);
      const api = await open(page, lang);
      await fill(page);
      await page.getByLabel(copy.vehicle, { exact: true }).selectOption("lightVan");
      await expect(page.getByText(copy.count(0))).toBeVisible();
      expect(await axe(page), "axe, empty form").toEqual([]);
      await solve(page, lang);
      await pickAll(page);
      await stored(page);
      await expect(state(page, "cin")).toHaveText(copy.received);
      await expect(page.getByText(copy.count(6))).toBeVisible();
      expect(await axe(page), "axe, papers in").toEqual([]);
      expect(await noOverflow(page)).toBeLessThanOrEqual(0);
      await submit(page).click();
      const done = page.locator('div[tabindex="-1"]', { hasText: copy.sent });
      await expect(done).toBeFocused();
      for (const text of ["CL-0042", copy.check, copy.keep, copy.contact]) {
        await expect(done).toContainText(text);
      }
      expect(await axe(page), "axe, sent").toEqual([]);
      expect(await noOverflow(page)).toBeLessThanOrEqual(0);
      expect(violations).toEqual([]);
      expect(api.uploads.map((u) => u.kind)).toEqual(KINDS);
      expect(api.overlaps).toBe(0);
      expect(api.starts).toHaveLength(1);
      expect(api.submits).toEqual([
        {
          upload_token: api.uploads[0]!.token,
          full_name: "Amel Test",
          phone: "+21698000001",
          vehicle: "utilitaire_leger",
        },
      ]);
      expect(await draft(page)).toBeNull();
    });
  }
}

for (const lang of ["fr", "ar", "en"] as const) {
  test(`SEC10 FE-05 ${lang}: a PDF that cannot be taken says why and what to send`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 360, height: 900 });
    const api = await open(page, lang);
    await fill(page);
    await solve(page, lang);
    api.next.upload.push({
      status: 400,
      body: err("VALIDATION_FAILED", [{ name: "file", reason: "pdfRefused" }]),
    });
    await picker(page, "licence").setInputFiles(pdf("permis.pdf"));
    await expect(state(page, "licence")).toHaveText(
      CATALOG[lang].forms.errors.pdfRefused.replace("{pages}", "50"),
    );
    expect(await axe(page)).toEqual([]);
    expect(await noOverflow(page)).toBeLessThanOrEqual(0);
    await pickAll(page, ["licence"]);
    await expect(card(page, "licence")).toHaveAttribute("data-state", "stored");
  });

  test(`FE-05 ${lang}: a too big, a wrong and an infected file say so, and another one is sent`, async ({
    page,
  }) => {
    const copy = COPY[lang];
    await page.setViewportSize({ width: 360, height: 900 });
    const api = await open(page, lang);
    await fill(page);
    await solve(page, lang);
    await picker(page, "cin").setInputFiles(pdf("big.pdf", 5 * 1024 * 1024 + 1));
    await expect(state(page, "cin")).toHaveText(copy.tooLarge);
    await picker(page, "licence").setInputFiles({
      name: "a.zip",
      mimeType: "application/zip",
      buffer: Buffer.alloc(10),
    });
    await expect(state(page, "licence")).toHaveText(copy.badType);
    expect(api.uploads).toHaveLength(0);
    api.next.upload.push({
      status: 400,
      body: err("VALIDATION_FAILED", [{ name: "file", reason: "badType" }]),
    });
    await picker(page, "registration").setInputFiles(pdf("not-a.pdf"));
    await expect(state(page, "registration")).toHaveText(copy.badType);
    api.next.upload.push(refused("file", "infected"));
    await picker(page, "insurance").setInputFiles(pdf("virus.pdf"));
    await expect(state(page, "insurance")).toContainText(copy.infected);
    await pickAll(page, ["vehiclePhoto", "bankDetails"]);
    // The send is refused: the first bad paper in page order takes the focus.
    await submit(page).click();
    await expect(card(page, "cin").locator("[data-choose]")).toBeFocused();
    await expect(card(page, "cin").locator("[data-choose]")).toHaveAccessibleDescription(
      copy.tooLarge,
    );
    expect(api.submits).toHaveLength(0);
    expect(await axe(page)).toEqual([]);
    expect(await noOverflow(page)).toBeLessThanOrEqual(0);
    await pickAll(page, ["cin", "licence", "registration", "insurance"]);
    await stored(page);
    await submit(page).click();
    await expect(page.getByText(copy.sent)).toBeVisible();
    expect(api.overlaps).toBe(0);
  });
}

test("FE-05 files picked before the captcha wait, then go; a send without it asks for it", async ({
  page,
}) => {
  const api = await open(page);
  await fill(page);
  await pickAll(page);
  await expect(state(page, "cin")).toHaveText("En attente de la vérification anti-robot");
  await submit(page).click();
  await expect(page.getByText("Confirmez que vous n'êtes pas un robot.")).toBeVisible();
  await expect(page.getByRole("checkbox", { name: COPY.fr.robot })).toBeFocused();
  expect(api.uploads).toHaveLength(0);
  await solve(page);
  await stored(page);
  await expect(page.getByText("Vérification réussie.")).toBeVisible();
  expect(api.overlaps).toBe(0);
});

test("FE-05 an empty form: every error shows, and the focus goes to the first problem", async ({
  page,
}) => {
  await open(page);
  await submit(page).click();
  await expect(page.getByText("Ce champ est obligatoire.")).toHaveCount(2);
  await expect(page.getByText("Ajoutez ce document.")).toHaveCount(6);
  await expect(nameField(page)).toBeFocused();
  await fill(page);
  await solve(page);
  await expect(page.getByText("Vérification réussie.")).toBeVisible();
  await submit(page).click();
  await expect(card(page, "cin").locator("[data-choose]")).toBeFocused();
});

test("FE-05 a send while papers are going up waits for them", async ({ page }) => {
  const api = await open(page);
  await fill(page);
  await solve(page);
  await expect(page.getByText("Vérification réussie.")).toBeVisible();
  let release = () => {};
  api.holdUploads = new Promise((resolve) => (release = resolve));
  await pickAll(page);
  await submit(page).click();
  await expect(submit(page)).toHaveText("Envoi des documents…");
  expect(api.submits).toHaveLength(0);
  release();
  await expect(page.getByText(COPY.fr.sent)).toBeVisible();
  expect(api.submits).toHaveLength(1);
});

test("FE-05 a refused captcha asks again; a lost answer to it is retried with the same answer", async ({
  page,
}) => {
  const api = await open(page);
  api.next.start.push(refused("captcha", "failed"));
  await solve(page);
  await expect(page.getByText("La vérification anti-robot a échoué.")).toBeVisible();
  await expect(page.getByRole("checkbox", { name: COPY.fr.robot })).not.toBeChecked();
  api.next.start.push("abort", limited);
  await solve(page);
  await expect(page.getByText("La vérification n'a pas pu être envoyée.")).toBeVisible();
  await page.getByRole("button", { name: "Réessayer" }).click();
  await expect(page.getByText("Réessayez dans 2 min")).toBeVisible();
  await page.getByRole("button", { name: "Réessayer" }).click();
  await expect(page.getByText("Vérification réussie.")).toBeVisible();
  expect(api.starts).toHaveLength(4);
  expect(api.starts[1]).not.toBe(api.starts[0]);
  expect(new Set(api.starts.slice(1)).size).toBe(1);
});

test("FE-05 a lost connection keeps everything; retry, or the network coming back, sends again", async ({
  page,
}) => {
  const api = await open(page);
  await fill(page);
  await solve(page);
  await picker(page, "cin").setInputFiles(pdf());
  await stored(page, ["cin"]);
  api.next.upload.push("abort");
  await picker(page, "licence").setInputFiles(pdf());
  await expect(state(page, "licence")).toContainText("Envoi interrompu.");
  await expect(nameField(page)).toHaveValue("Amel Test");
  await stored(page, ["cin"]);
  await card(page, "licence")
    .getByRole("button", { name: /^Réessayer/ })
    .click();
  await stored(page, ["licence"]);
  await expect(card(page, "licence").locator("[data-choose]")).toBeFocused();
  api.next.upload.push("abort");
  await picker(page, "insurance").setInputFiles(pdf());
  await expect(state(page, "insurance")).toContainText("Envoi interrompu.");
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await stored(page, ["insurance"]);
});

test("FE-05 a reload keeps the text and the stored papers; they are not sent twice", async ({
  page,
}) => {
  const api = await open(page);
  await fill(page);
  await page.getByLabel(COPY.fr.vehicle, { exact: true }).selectOption("car");
  await solve(page);
  const first = WEB_KINDS.slice(0, 3);
  await pickAll(page, first);
  await stored(page, first);
  await page.reload();
  await expect(page.getByText("Nous avons repris votre candidature")).toBeVisible();
  await expect(nameField(page)).toHaveValue("Amel Test");
  await expect(phoneField(page)).toHaveValue("98 000 001");
  await expect(page.getByLabel(COPY.fr.vehicle, { exact: true })).toHaveValue("car");
  await stored(page, first);
  await expect(page.getByText(COPY.fr.count(3))).toBeVisible();
  await pickAll(page, WEB_KINDS.slice(3));
  await stored(page);
  await submit(page).click();
  await expect(page.getByText(COPY.fr.sent)).toBeVisible();
  expect(api.starts).toHaveLength(1);
  expect(api.uploads).toHaveLength(6);
  expect(api.submits[0]?.vehicle).toBe("voiture");
  expect(await draft(page)).toBeNull();
});

test("FE-05 start over empties the form, the papers and the draft", async ({ page }) => {
  await open(page);
  await complete(page);
  await page.reload();
  await page.getByRole("button", { name: "Recommencer à zéro" }).click();
  await expect(nameField(page)).toHaveValue("");
  await expect(nameField(page)).toBeFocused();
  await expect(page.getByText(COPY.fr.count(0))).toBeVisible();
  await expect(page.getByRole("checkbox", { name: COPY.fr.robot })).toBeVisible();
  await expect.poll(() => draft(page)).toBeNull();
});

test("FE-05 text typed before the scripts load wins over the draft", async ({ page }) => {
  await fakeApi(page);
  await openForm(page, "/fr/livreur");
  await fill(page);
  await expect.poll(() => draft(page)).toContain("Amel Test");
  const loadScripts = await openBeforeScripts(page, "/fr/livreur");
  await nameField(page).fill("Nour Test");
  await loadScripts();
  await expect(phoneField(page)).toHaveValue("98 000 001");
  await expect(nameField(page)).toHaveValue("Nour Test");
  await expect.poll(() => draft(page)).toContain("Nour Test");
});

test("FE-05 a lost answer to the send locks the form; sending again gives the one reference", async ({
  page,
}) => {
  const api = await open(page);
  await complete(page);
  api.next.submit.push("lost");
  await submit(page).click();
  await expect(page.getByText("La réponse n'est pas arrivée.")).toBeVisible();
  await expect(nameField(page)).toHaveAttribute("readonly", "");
  await expect(phoneField(page)).toHaveAttribute("readonly", "");
  await expect(page.getByLabel(COPY.fr.vehicle, { exact: true })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  await expect(card(page, "cin").locator("[data-choose]")).toHaveAttribute("aria-disabled", "true");
  await expect(page.getByRole("button", { name: "Recommencer à zéro" })).toBeVisible();
  expect(await axe(page)).toEqual([]);
  // Still locked after a reload, and after a refusal that says nothing about the first send.
  await page.reload();
  await expect(nameField(page)).toHaveAttribute("readonly", "");
  api.next.submit.push(limited);
  await submit(page).click();
  await expect(page.getByText("Réessayez dans 2 min")).toBeVisible();
  await expect(nameField(page)).toHaveAttribute("readonly", "");
  await submit(page).click();
  await expect(page.getByText("CL-0042")).toBeVisible();
  expect(api.references).toBe(1);
  expect(new Set(api.submits.map((s) => s.upload_token)).size).toBe(1);
});

for (const [label, reply] of [
  ["500", { status: 500, body: err("INTERNAL_ERROR") }],
  ["502 of the proxy", { status: 502, headers: offContract("502 comes from the proxy") }],
] as const) {
  test(`FE-05 a ${label} on the send locks too`, async ({ page }) => {
    const api = await open(page);
    await complete(page);
    api.next.submit.push(reply as Reply);
    await submit(page).click();
    await expect(page.getByText("une seule candidature sera enregistrée")).toBeVisible();
    await expect(nameField(page)).toHaveAttribute("readonly", "");
  });
}

/** The next answer of `path` keeps its headers and loses its body, as a cut halfway does. */
async function breakBody(page: Page, path: string) {
  await page.evaluate((target) => {
    const real = window.fetch;
    window.fetch = async (input, init) => {
      const response = await real(input, init);
      const url = input instanceof Request ? input.url : String(input);
      if (new URL(url, location.href).pathname !== target) return response;
      window.fetch = real;
      const body = new ReadableStream({ start: (c) => c.error(new TypeError("cut")) });
      return new Response(body, { status: response.status, headers: response.headers });
    };
  }, path);
}

test("FE-05 an answer cut halfway is a lost answer: the start can be retried, the send locks", async ({
  page,
}) => {
  const api = await open(page);
  await fill(page);
  await breakBody(page, "/v1/driver-application-uploads");
  await page.getByRole("checkbox", { name: COPY.fr.robot }).click();
  await page.locator("[data-retry-start]").click();
  await expect(page.getByText("Vérification réussie.")).toBeVisible();
  for (const kind of ["cin", "licence", "registration", "insurance", "vehiclePhoto", "bankDetails"])
    await page.locator(`[data-document=${kind}] input:not([capture])`).setInputFiles(pdf("a.pdf"));
  await expect(page.locator("[data-state=stored]")).toHaveCount(6);
  await breakBody(page, "/v1/driver-applications");
  await submit(page).click();
  await expect(page.getByText("La réponse n'est pas arrivée.")).toBeVisible();
  await expect(phoneField(page)).toHaveAttribute("readonly", "");
  // A refusal by the proxy says nothing of the first send: still locked.
  api.next.submit.push({ status: 403, headers: offContract("403 comes from the firewall") });
  await submit(page).click();
  await expect(page.getByText("La candidature n'a pas pu être envoyée.")).toBeVisible();
  await expect(phoneField(page)).toHaveAttribute("readonly", "");
  await submit(page).click();
  await expect(page.getByText("CL-0042")).toBeVisible();
  expect(api.references).toBe(1);
});

test("FE-05 text typed before the scripts load never replaces what may have been sent", async ({
  page,
}) => {
  const api = await open(page);
  await complete(page);
  api.next.submit.push("lost");
  await submit(page).click();
  await expect(page.getByText("La réponse n'est pas arrivée.")).toBeVisible();
  const sent = await phoneField(page).inputValue();
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/_next/static/**/*.js", async (route) => {
    await held;
    await route.continue();
  });
  await page.reload({ waitUntil: "commit" });
  await phoneField(page).fill("98 000 009");
  release();
  await expect(phoneField(page)).toHaveAttribute("readonly", "");
  await expect(phoneField(page)).toHaveValue(sent);
});

test("FE-05 a definite refusal leaves the form open", async ({ page }) => {
  const api = await open(page);
  await complete(page);
  api.next.submit.push({
    status: 400,
    body: err("VALIDATION_FAILED", [{ name: "full_name", reason: "maxLength" }]),
  });
  await submit(page).click();
  await expect(page.getByText("Le nom ne peut pas dépasser 100 caractères.")).toBeVisible();
  await expect(nameField(page)).not.toHaveAttribute("readonly", "");
});

test("FE-05 an application that expires during an upload asks for the captcha again and sends the files again", async ({
  page,
}) => {
  const api = await open(page);
  await fill(page);
  await solve(page);
  await picker(page, "cin").setInputFiles(pdf("cin.pdf"));
  await stored(page, ["cin"]);
  api.next.upload.push(refused("upload_token", "expired"));
  await picker(page, "licence").setInputFiles(pdf("licence.pdf"));
  await expect(page.getByText("Le délai d'envoi est dépassé.")).toBeVisible();
  await expect(state(page, "cin")).toHaveText("En attente de la vérification anti-robot");
  await expect(nameField(page)).toHaveValue("Amel Test");
  await solve(page);
  await stored(page, ["cin", "licence"]);
  expect(api.uploads).toHaveLength(4);
  expect(api.uploads[3]!.token).not.toBe(api.uploads[0]!.token);
});

test("FE-05 an application that expires at the send keeps the text and the files", async ({
  page,
}) => {
  const api = await open(page);
  await complete(page);
  api.tokens.clear();
  await submit(page).click();
  await expect(page.getByText("Le délai d'envoi est dépassé.")).toBeVisible();
  await expect(nameField(page)).toHaveValue("Amel Test");
  await expect(nameField(page)).not.toHaveAttribute("readonly", "");
  await solve(page);
  await stored(page);
  await submit(page).click();
  await expect(page.getByText(COPY.fr.sent)).toBeVisible();
  expect(api.uploads).toHaveLength(12);
});

test("SEC8 FE-05 the hint says the limit of a file and of all of them", async ({ page }) => {
  await open(page);
  await expect(
    page.getByText("Images ou PDF, 5 Mo au maximum par fichier, 30 Mo en tout."),
  ).toBeVisible();
});

test("FE-05 a 429 or a 413 on an upload says so on that paper", async ({ page }) => {
  const api = await open(page);
  await solve(page);
  api.next.upload.push(limited, { status: 413 }, refused("file", "tooManyUploads"));
  await picker(page, "cin").setInputFiles(pdf());
  await expect(state(page, "cin")).toHaveText("Trop de demandes. Réessayez dans 2 min.");
  await picker(page, "licence").setInputFiles(pdf());
  await expect(state(page, "licence")).toHaveText(COPY.fr.tooLarge);
  await picker(page, "registration").setInputFiles(pdf());
  await expect(state(page, "registration")).toContainText(
    "plus de 30 Mo en tout. Recommencez à zéro",
  );
  await expect(page.getByRole("button", { name: "Recommencer à zéro" })).toBeVisible();
});

test("FE-05 neither storage nor the URL ever holds a file name; a name goes out safe", async ({
  page,
}) => {
  const api = await open(page);
  await fill(page);
  await solve(page);
  await picker(page, "cin").setInputFiles(pdf("carte d'identité;secret=1.pdf"));
  await stored(page, ["cin"]);
  expect(api.uploads[0]?.name).toBe("carte d’identité_secret_1.pdf");
  await expect(card(page, "cin")).toContainText("carte d'identité;secret=1.pdf");
  const kept = () =>
    page.evaluate(() =>
      JSON.stringify([{ ...localStorage }, { ...sessionStorage }, location.href]),
    );
  await expect.poll(kept).toContain("Amel Test");
  expect(await kept()).not.toContain("secret");
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage }))).not.toContain("Amel");
  await pickAll(page, WEB_KINDS.slice(1));
  await stored(page);
  await submit(page).click();
  await expect(page.getByText(COPY.fr.sent)).toBeVisible();
  expect(await kept()).not.toMatch(/secret|Amel Test|98 000 001|tok-/);
});

test("FE-05 a desktop has no camera button", async ({ page }) => {
  await open(page);
  await expect(card(page, "cin").locator("[data-choose]")).toBeVisible();
  await expect(card(page, "cin").locator("[data-camera]")).toBeHidden();
});

test.describe("on a touch phone", () => {
  test.use({ viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true });

  test("FE-05 each paper can be photographed; the buttons are 44 px high", async ({ page }) => {
    const api = await open(page);
    await solve(page);
    const camera = card(page, "cin").getByRole("button", {
      name: "Prendre une photo : Carte d'identité nationale (CIN)",
    });
    await expect(camera).toBeVisible();
    for (const button of [camera, card(page, "cin").locator("[data-choose]")]) {
      expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
    const chooser = page.waitForEvent("filechooser");
    await camera.click();
    const element = (await chooser).element();
    expect(await element.getAttribute("capture")).toBe("environment");
    expect(await element.getAttribute("accept")).toBe("image/*");
    await (await chooser).setFiles(pdf());
    await stored(page, ["cin"]);
    await expect(
      card(page, "cin").getByRole("button", { name: /^Reprendre la photo/ }),
    ).toBeFocused();
    expect(api.uploads).toHaveLength(1);
    expect(await noOverflow(page)).toBeLessThanOrEqual(0);
    expect(await axe(page)).toEqual([]);
  });
});

test("FE-05 a big phone photo is made smaller before it is sent", async ({ page }) => {
  const api = await open(page);
  await solve(page);
  // A real 3600x2400 picture of noise, far over 5 MB as it is.
  const size = await picker(page, "vehiclePhoto").evaluate(async (input: HTMLInputElement) => {
    const canvas = document.createElement("canvas");
    canvas.width = 3600;
    canvas.height = 2400;
    const context = canvas.getContext("2d")!;
    const image = context.createImageData(3600, 2400);
    for (let i = 0; i < image.data.length; i++) {
      image.data[i] = i % 4 === 3 ? 255 : (Math.random() * 256) | 0;
    }
    context.putImageData(image, 0, 0);
    const blob = await new Promise<Blob>((done) => canvas.toBlob((b) => done(b!), "image/jpeg", 1));
    const files = new DataTransfer();
    files.items.add(new File([blob], "IMG_0001.jpeg", { type: "image/jpeg" }));
    input.files = files.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
    return blob.size;
  });
  expect(size).toBeGreaterThan(5 * 1024 * 1024);
  await stored(page, ["vehiclePhoto"]);
  expect(api.uploads[0]?.name).toBe("IMG_0001.jpg");
  expect(api.uploads[0]!.size).toBeLessThan(5 * 1024 * 1024);
});

test("FE-05 start over waits while a send is running", async ({ page }) => {
  const api = await open(page);
  await complete(page);
  await page.reload();
  let release = () => {};
  api.hold = new Promise((resolve) => (release = resolve));
  await submit(page).click();
  const startOver = page.getByRole("button", { name: "Recommencer à zéro" });
  await expect(startOver).toHaveAttribute("aria-disabled", "true");
  await startOver.click({ force: true });
  await expect(nameField(page)).toHaveValue("Amel Test");
  release();
  await expect(page.getByText(COPY.fr.sent)).toBeVisible();
});

test("FE-05 a HEIC the browser cannot read is refused like any other type", async ({ page }) => {
  const api = await open(page);
  await solve(page);
  await picker(page, "cin").setInputFiles({
    name: "IMG_0002.HEIC",
    mimeType: "image/heic",
    buffer: Buffer.from("not a picture"),
  });
  await expect(state(page, "cin")).toHaveText(COPY.fr.badType);
  expect(api.uploads).toHaveLength(0);
});
