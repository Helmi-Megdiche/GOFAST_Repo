import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { throwIfAnswerLost } from "@fastgo/ui/answer-lost";
import { App } from "./app";
import { appSession } from "~/lib/app-session";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const me = {
  account_id: "a1",
  user_id: "a1",
  kind: "customer",
  role: "individual",
  contract: null,
  name: "Amel B.",
  phone: "+21650000000",
  email: null,
  google: false,
  phone_verified: true,
  email_verified: false,
  password_set: true,
  locale: "fr",
  notifications: { sms: true, email: true, offers: false },
};
const json = (status: number, body?: unknown) =>
  new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

let signIn: () => Response;
let calls: { method: string; path: string; body: string }[];

/** The API, answering as the contract does. */
async function api(request: Request): Promise<Response> {
  const { pathname } = new URL(request.url);
  calls.push({ method: request.method, path: pathname, body: await request.clone().text() });
  if (pathname === "/v1/phone-checks")
    return json(202, {
      expires_at: new Date(Date.now() + 600_000).toISOString(),
      resend_at: new Date(Date.now() + 60_000).toISOString(),
    });
  if (pathname === "/v1/phone-checks/verify") return json(200, { phone_check_id: "check-1" });
  if (pathname === "/v1/app/sessions") return signIn();
  if (pathname === "/v1/me") return json(200, me);
  if (pathname === "/v1/sessions") return json(204);
  return json(404);
}

let host: HTMLDivElement;
let root: Root;
const location = () => host.querySelector("output")?.textContent;

function Probe() {
  const { pathname, search } = useLocation();
  return <output hidden>{`${pathname}${search}`}</output>;
}

async function renderAt(path: string) {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <App ready />
        <Probe />
      </MemoryRouter>,
    );
  });
}

const h1 = () => host.querySelector("h1")?.textContent;
const byText = (selector: string, text: string) =>
  [...host.querySelectorAll<HTMLElement>(selector)].find((el) => el.textContent?.includes(text));
const click = (el: HTMLElement | undefined | null) => act(async () => el!.click());
async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const settle = (check: () => void) =>
  vi.waitFor(async () => {
    await act(async () => {});
    check();
  });

/** What was typed stays in memory between visits of the screen. */
async function acceptTerms() {
  const box = host.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  if (!box.checked) await click(box);
}

async function typeNumberAndCode() {
  await type(host.querySelector('input[type="tel"]')!, "50 000 000");
  await acceptTerms();
  await click(byText("button", "Recevoir le code"));
  await settle(() => expect(calls.some((c) => c.path === "/v1/phone-checks")).toBe(true));
  await type(host.querySelector('input[autocomplete="one-time-code"]')!, "123456");
  await click(byText("button", "Vérifier"));
}

beforeEach(() => {
  calls = [];
  localStorage.clear();
  sessionStorage.clear();
  signIn = () => json(201, { session_token: "tok-1", me });
  vi.stubGlobal("fetch", api);
  window.matchMedia ??= (() => ({ matches: false })) as never;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await appSession().signOut();
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("APP-01 first launch", () => {
  it("APP-01 shows the welcome screen once", async () => {
    await renderAt("/");
    expect(location()).toBe("/fr/bienvenue");
    expect(document.activeElement?.tagName).toBe("H1");
    await click(byText("button", "Voir sans compte"));
    expect(location()).toBe("/fr");
    act(() => root.unmount());
    root = createRoot(host);
    await renderAt("/");
    expect(location()).toBe("/fr");
    expect(h1()).toBe("Bonjour");
    expect(byText("a", "Se connecter")?.getAttribute("href")).toBe("/fr/connexion");
  });

  it("APP-01 changes language at the tap, and keeps it", async () => {
    await renderAt("/fr/bienvenue");
    await click(byText("button", "العربية"));
    expect(location()).toBe("/ar/bienvenue");
    expect(document.documentElement.dir).toBe("rtl");
    act(() => root.unmount());
    root = createRoot(host);
    await renderAt("/");
    expect(location()).toBe("/ar/bienvenue");
  });
});

describe("APP-01 sign-in", () => {
  it("APP-01 has no Google button, and asks for a number and the terms", async () => {
    await renderAt("/fr/connexion");
    expect(host.textContent).not.toContain("Google");
    const links = [...host.querySelectorAll("main a")].map((a) => [
      a.getAttribute("href"),
      a.getAttribute("target"),
    ]);
    expect(links).toEqual([
      ["/fr/legal/cgv", null],
      ["/fr/legal/confidentialite", null],
    ]);
    await click(byText("button", "Recevoir le code"));
    expect(host.querySelectorAll('[aria-invalid="true"]')).toHaveLength(2);
    expect(document.activeElement?.getAttribute("type")).toBe("tel");
    expect(calls).toHaveLength(0);
  });

  it("APP-01 phone, code, session: home greets the person", async () => {
    await renderAt("/fr/connexion");
    await typeNumberAndCode();
    await settle(() => expect(h1()).toBe("Bonjour Amel"));
    expect(location()).toBe("/fr");
    expect(JSON.parse(calls[0]!.body)).toEqual({ phone: "+21650000000", purpose: "appSignIn" });
    expect(JSON.stringify(localStorage)).not.toContain("tok-1");
  });

  it.each([
    ["?next=%2Fcompte%2Flangue", "/fr/compte/langue"],
    ["?next=https%3A%2F%2Fevil.test", "/fr/compte"],
  ])("APP-01 %s leads to %s", async (query, path) => {
    await renderAt(`/fr/connexion${query}`);
    await typeNumberAndCode();
    await settle(() => expect(location()).toBe(path));
  });

  it.each([
    [
      "a merchant's number",
      () =>
        json(422, {
          error: { code: "RULE_REFUSED", fields: [{ name: "phone", reason: "notCustomer" }] },
        }),
      "réservée aux particuliers",
    ],
  ])("APP-01 %s returns to the number with a message", async (_name, answer, text) => {
    signIn = answer as () => Response;
    await renderAt("/fr/connexion");
    await typeNumberAndCode();
    await settle(() => expect(host.querySelector('[role="alert"]')?.textContent).toContain(text));
    expect(h1()).toBe("Quel est votre numéro ?");
  });

  it("APP-01 a lost answer keeps the proof: the next tap signs in with it, without a new code", async () => {
    signIn = () => Promise.reject(new TypeError("offline")) as never;
    await renderAt("/fr/connexion");
    await typeNumberAndCode();
    await settle(() =>
      expect(host.querySelector('[role="alert"]')?.textContent).toContain(
        "Le service ne répond pas",
      ),
    );
    const checks = () => calls.filter((c) => c.path === "/v1/phone-checks").length;
    const before = checks();
    signIn = () => json(201, { session_token: "tok-1", me });
    await click(byText("button", "Réessayer"));
    await settle(() => expect(location()).toBe("/fr"));
    expect(checks()).toBe(before);
  });

  it("APP-01 the back arrow of the code step returns to the number", async () => {
    await renderAt("/fr/connexion");
    await type(host.querySelector('input[type="tel"]')!, "50 000 000");
    await acceptTerms();
    await click(byText("button", "Recevoir le code"));
    expect(h1()).toBe("Saisissez le code reçu");
    await click(host.querySelector<HTMLElement>('button[aria-label="Retour"]'));
    expect(h1()).toBe("Quel est votre numéro ?");
    expect(location()).toBe("/fr/connexion");
  });
});

describe("APP-01 account", () => {
  async function signedIn() {
    await renderAt("/fr/connexion");
    await typeNumberAndCode();
    await settle(() => expect(location()).toBe("/fr"));
    await click(byText("nav a", "Compte"));
    await settle(() => expect(h1()).toBe("Amel B."));
  }

  it("APP-01 shows the name and the masked phone, and signs out", async () => {
    await signedIn();
    expect(host.textContent).toContain("•••");
    expect(host.textContent).not.toContain("50000000");
    await click(byText("button", "Se déconnecter"));
    await settle(() => expect(byText("a", "Se connecter")).toBeTruthy());
    expect(calls.at(-1)).toMatchObject({ method: "DELETE", path: "/v1/sessions" });
  });

  it("APP-01 isolates the name, so Arabic does not move its full stop to the front", async () => {
    await signedIn();
    expect(host.querySelector("h1 bdi")?.textContent).toBe("Amel B.");
  });

  it("R902 saves the language on the account", async () => {
    await signedIn();
    await click(byText("a", "Langue"));
    await click(host.querySelector<HTMLInputElement>('input[value="en"]'));
    await click(byText("button", "Enregistrer"));
    await settle(() => expect(location()).toBe("/en/compte"));
    expect(calls.find((c) => c.method === "PATCH")?.body).toBe('{"locale":"en"}');
  });
});

describe("APP-01 other screens", () => {
  it("APP-01 the legal documents are the website's, linked inside the app", async () => {
    await renderAt("/fr/legal/confidentialite");
    expect(h1()).toBe("Politique de confidentialité");
    await click(byText("nav a", "CGV"));
    expect(location()).toBe("/fr/legal/cgv");
  });

  it.each(["/fr/nulle-part", "/de/x", "/fr/legal/none"])("APP-01 %s is not found", async (path) => {
    await renderAt(path);
    expect(h1()).toBe("Page introuvable");
  });
});

describe("R202 GH-438: the app says a lost answer", () => {
  it("shows the notice over its screens", async () => {
    await renderAt("/fr/langue");
    const body = JSON.stringify({ error: { fields: [{ name: "request", reason: "answerLost" }] } });
    await act(async () => {
      expect(() => throwIfAnswerLost(409, new TextEncoder().encode(body).buffer)).toThrow();
    });
    expect(document.querySelector("dialog[open]")?.textContent).toContain(
      "Votre première demande nous est bien parvenue",
    );
  });
});
