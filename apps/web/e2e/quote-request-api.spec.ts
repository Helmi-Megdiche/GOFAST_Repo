import { createHash, randomBytes } from "node:crypto";
import { type Page, type Route } from "@playwright/test";
import { expect, offContract, test } from "./contract";
import type { components } from "@fastgo/contract";
import { axe, noOverflow, openForm, shot, VIEWPORTS } from "./helpers";

/**
 * FE-11: the quote request of the merchants page on the api adapter: a contact request of type
 * "quote". The captcha fake and the body parser are those of contact-api.spec.ts. Fake data only.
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
  receipt_email: true,
};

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
    /** While set, a POST waits for it before its answer. */
    held: null as Promise<void> | null,
    used: new Set<string>(),
    issued: new Map<string, Challenge>(),
  };
  await page.route("**/v1/**", async (route: Route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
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
      await state.held;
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

const form = (page: Page) => page.locator("#devis");
const field = (page: Page, name: string) => form(page).locator(`[name="${name}"]`);
const send = (page: Page) => form(page).locator('button[type="submit"]');

async function fill(page: Page, text = "") {
  await field(page, "shop").fill("Boutique Essai");
  await field(page, "phone").fill("20 000 000");
  await field(page, "email").fill("boutique@example.test");
  await field(page, "volume").selectOption("from50to200");
  await field(page, "message").fill(text);
}

async function solve(page: Page, verified = "Vérifié") {
  await form(page).getByRole("checkbox").click();
  await expect(form(page).getByText(verified)).toBeVisible();
}

const WORDS = {
  fr: {
    verified: "Vérifié",
    done: "Votre demande est enregistrée.",
    head: "Demande de devis depuis la page Commerçants.\nColis par mois : De 50 à 200",
  },
  ar: { verified: null, done: null, head: null },
  en: {
    verified: "Verified",
    done: null,
    head: "Quote request from the merchants page.\nParcels per month: 50 to 200",
  },
} as const;

/** A multipart form sends a line break as two characters. */
const lines = (value: string | undefined) => value?.replaceAll("\r\n", "\n");

for (const locale of ["fr", "ar", "en"] as const) {
  test(`FE-11 ${locale}: the request is sent and confirmed, at 1440 and 360`, async ({ page }) => {
    const api = await fakeApi(page);
    for (const viewport of VIEWPORTS) {
      await page.setViewportSize(viewport);
      await openForm(page, `/${locale}/commercants`);
      await fill(page, "Nous vendons des vêtements.");
      await form(page).getByRole("checkbox").click();
      await expect.poll(() => api.challenges).toBeGreaterThan(0);
      await expect(form(page).getByRole("checkbox")).toBeChecked();
      await page.evaluate(() => document.fonts.ready);
      expect(await noOverflow(page), "horizontal overflow in px").toBeLessThanOrEqual(0);
      await shot(page, `FE-11-commercants-${locale}-${viewport.width}`);
      expect(await axe(page), "axe violations").toEqual([]);
      await send(page).click();
      await expect(form(page).getByText(REFERENCE.reference)).toBeVisible();
      await expect(form(page).locator("form")).toHaveCount(0);
      expect(await axe(page), "axe violations").toEqual([]);
    }
    const [post] = api.posts;
    expect(post?.fields.locale, "R904: the page's language").toBe(locale);
    const head = WORDS[locale].head;
    if (head) expect(lines(post?.fields.message)).toBe(`${head}\n\nNous vendons des vêtements.`);
    else expect(lines(post?.fields.message)).toContain("\n\nNous vendons des vêtements.");
  });
}

test("FE-11 the body: type quote, the shop as name, no tracking code, no file", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await openForm(page, "/fr/commercants");
  await fill(page);
  await solve(page);
  await send(page).click();
  await expect(form(page).getByText(REFERENCE.reference)).toBeVisible();
  await expect(form(page).locator("[tabindex='-1']")).toBeFocused();
  const [post] = api.posts;
  await expect(
    form(page).getByText("Cette référence vous est aussi envoyée par e-mail"),
  ).toBeVisible();
  expect(post?.names.sort()).toEqual([
    "altcha",
    "email",
    "locale",
    "message",
    "name",
    "phone",
    "type",
  ]);
  expect(post?.fields).toMatchObject({
    type: "quote",
    name: "Boutique Essai",
    phone: "+21620000000",
    email: "boutique@example.test",
  });
  expect(lines(post?.fields.message)).toBe(WORDS.fr.head);
  expect(post?.key).toMatch(/^[0-9a-f-]{36}$/);
  expect(solved(post!)).toBe(true);
});

test("FE-11 empty fields and a text that does not fit send nothing", async ({ page }) => {
  const api = await fakeApi(page);
  await openForm(page, "/fr/commercants");
  await send(page).click();
  await expect(form(page).getByText("Ce champ est obligatoire.")).toHaveCount(4);
  await fill(page, "a".repeat(2000));
  await send(page).click();
  await expect(form(page).getByText(/Le message ne peut pas dépasser \d/)).toBeVisible();
  expect(api.posts).toEqual([]);
});

test("FE-11 429 and a cut are said; the retry keeps the key, a second click sends nothing", async ({
  page,
}) => {
  const api = await fakeApi(page);
  api.next.push(
    { status: 429, body: err("TOO_MANY_ATTEMPTS"), headers: { "retry-after": "120" } },
    "abort",
  );
  await openForm(page, "/fr/commercants");
  await fill(page);
  await solve(page);
  await send(page).click();
  await expect(form(page).getByRole("alert")).toContainText("Réessayez dans 2 min.");
  await send(page).click();
  await expect(form(page).getByRole("alert")).toContainText("La demande n'a pas pu être envoyée.");
  await send(page).dblclick();
  await expect(form(page).getByText(REFERENCE.reference)).toBeVisible();
  expect(api.posts).toHaveLength(3);
  expect(new Set(api.posts.map((post) => post.key)).size).toBe(1);
});

test("FE-11 a refused captcha asks for a new challenge and the retry keeps the key", async ({
  page,
}) => {
  const api = await fakeApi(page);
  api.next.push({
    status: 422,
    body: err("RULE_REFUSED", [{ name: "captcha", reason: "failed" }]),
  });
  await openForm(page, "/fr/commercants");
  await fill(page);
  await solve(page);
  await send(page).click();
  await expect(form(page).getByRole("alert")).toBeVisible();
  // The spent answer is gone: sending again without a new one sends nothing.
  await expect(form(page).getByText("Vérifié")).toHaveCount(0);
  await send(page).click();
  expect(api.posts).toHaveLength(1);
  await solve(page);
  await send(page).click();
  await expect(form(page).getByText(REFERENCE.reference)).toBeVisible();
  expect(api.posts).toHaveLength(2);
  expect(api.posts[1]?.altcha?.challenge).not.toBe(api.posts[0]?.altcha?.challenge);
  expect(api.posts[1]?.key).toBe(api.posts[0]?.key);
});

test("FE-11 a click while the request is on its way sends nothing", async ({ page }) => {
  const api = await fakeApi(page);
  let release: () => void = () => {};
  api.held = new Promise<void>((resolve) => (release = resolve));
  await openForm(page, "/fr/commercants");
  await fill(page);
  await solve(page);
  await send(page).click();
  const busy = form(page).locator('button[type="submit"]');
  await expect(busy).toHaveAttribute("aria-disabled", "true");
  await busy.click({ force: true });
  await busy.press("Enter");
  await page.waitForTimeout(300);
  expect(api.posts).toHaveLength(1);
  release();
  await expect(form(page).getByText(REFERENCE.reference)).toBeVisible();
  expect(api.posts).toHaveLength(1);
});
