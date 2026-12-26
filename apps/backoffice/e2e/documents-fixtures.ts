import type { components } from "@fastgo/contract";
import type { Page, Route } from "@playwright/test";
import { apiError, fakeApi, me } from "./helpers";

// GES-02 A28 XA5: a small stateful /v1/documents, typed on the contract. Fake names only; every file is a generated blank image or pdf.

export type Document = components["schemas"]["Document"];

const id = (n: number) => `d0c00000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`;
export const ORDER_ID = id(91);
export const CUSTOMER_ID = id(92);
export const DRIVER_ID = id(93);
export const PURCHASE_ID = id(96);
export const VEHICLE_ID = "8b1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0c04";

export const BLANK_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
export const BLANK_PDF = Buffer.from(
  "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 0/Kids[]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n",
);

export const doc = (over: Partial<Document> & { id: string; name: string }): Document => ({
  source: "upload",
  kind: "customer_document",
  content_type: "application/pdf",
  link: { type: "customer", id: CUSTOMER_ID, label: "Boutique Yasmine" },
  added_at: "2026-11-01T09:00:00Z",
  keep_months: null,
  expires_on: null,
  can_remove: false,
  ...over,
});

export const documents = (): Document[] => [
  doc({
    id: id(1),
    source: "invoice",
    kind: "invoice",
    name: "FAC-2026-0001290.pdf",
    keep_months: 120,
  }),
  doc({
    id: id(2),
    source: "proof",
    kind: "delivery_proof",
    name: "FG-3WNA-9TZD-photo.png",
    content_type: "image/png",
    link: { type: "order", id: ORDER_ID, label: "FG-3WNA-9TZD" },
    added_at: "2026-10-28T09:00:00Z",
    keep_months: 12,
  }),
  doc({
    id: id(3),
    kind: "contract",
    name: "Contrat Maison Rim v2.pdf",
    link: { type: "customer", id: CUSTOMER_ID, label: "Maison Rim" },
    added_at: "2026-09-15T09:00:00Z",
    can_remove: true,
  }),
  doc({
    id: id(4),
    kind: "vehicle_document",
    name: "Assurance 118 TU 9921.pdf",
    link: { type: "vehicle", id: VEHICLE_ID, label: "118 TU 9921 · Moto Sym · Youssef K." },
    added_at: "2025-11-08T09:00:00Z",
    expires_on: "2026-12-30",
    can_remove: true,
  }),
];

/** GES-10, GES-02: a document of each kind of the purchases, the claims, the payments and the COD payouts. */
export const otherSources = (): Document[] => [
  doc({
    id: id(21),
    kind: "purchase_document",
    name: "facture-el-amen.pdf",
    link: {
      type: "purchase",
      id: PURCHASE_ID,
      label: "2026-12-15 · Papeterie El Amen · FA-2026-0412",
    },
    keep_months: 120,
  }),
  doc({
    id: id(22),
    source: "claim_file",
    kind: "claim_file",
    name: "colis-abime.png",
    content_type: "image/png",
    link: { type: "claim", id: id(97), label: "REC-000042" },
  }),
  doc({
    id: id(23),
    source: "payment_proof",
    kind: "payment_proof",
    name: "FAC-2026-0001290-payment.pdf",
    keep_months: 120,
  }),
  doc({
    id: id(24),
    source: "cod_statement",
    kind: "cod_statement",
    name: "cod-2026-12-22.pdf",
    keep_months: 120,
  }),
];

/** The fixed clock of the specs: 23 December 2026 in Tunis. */
export const NOW = "2026-12-23T10:00:00Z";

export type Upload = { key: string; body: string };
type Refusal = { status: number; name?: string; reason?: string; code?: string };

export async function library(
  page: Page,
  role: string | null,
  options: { items?: Document[] } = {},
) {
  const api = await fakeApi(page, { me: me(role) });
  const state = {
    api,
    items: options.items ?? documents(),
    /** The query string of each GET /v1/documents. */
    lists: [] as URLSearchParams[],
    /** The path and query of each file opened. */
    opened: [] as string[],
    links: [] as URLSearchParams[],
    uploads: [] as Upload[],
    /** What each key was answered. */
    served: new Map<string, Document>(),
    removed: [] as string[],
    /** The next answers of POST /v1/documents: a refusal, a cut before ("abort") or after ("lost") the store, or (none left) a 201. */
    uploadAnswers: [] as (Refusal | "abort" | "lost")[],
    openAnswer: null as number | null,
    removeAnswer: null as number | "abort" | null,
    /** Replaces what GET /v1/document-links finds. */
    linkOptions: null as { id: string; label: string }[] | null,
    pageSize: 50,
  };
  const json = (route: Route, status: number, body: unknown) =>
    route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  const refuse = (route: Route, r: Refusal) =>
    json(route, r.status, {
      error: {
        code: r.code ?? "VALIDATION_FAILED",
        message: "SERVER TEXT, never shown",
        fields: r.name ? [{ name: r.name, reason: r.reason }] : [],
        trace_id: "tr-e2e",
      },
    });
  await page.clock.setFixedTime(new Date(NOW));
  await page.route(/\/v1\/document(s|-links)([/?]|$)/, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    if (path === "/v1/document-links") {
      state.links.push(url.searchParams);
      const kind = url.searchParams.get("kind");
      const q = url.searchParams.get("q")!.toLowerCase();
      const options =
        state.linkOptions ??
        (kind === "order_document"
          ? [{ id: ORDER_ID, label: "FG-3WNA-9TZD" }]
          : kind === "purchase_document"
            ? [{ id: PURCHASE_ID, label: "2026-12-15 · Papeterie El Amen · FA-2026-0412" }]
            : kind === "contract"
              ? [{ id: CUSTOMER_ID, label: "Maison Rim" }]
              : kind === "customer_document"
                ? [
                    { id: CUSTOMER_ID, label: "Maison Rim" },
                    { id: id(94), label: "Rim Ben Salah" },
                  ]
                : kind === "vehicle_document"
                  ? [{ id: VEHICLE_ID, label: "118 TU 9921 · Moto Sym · Youssef K." }]
                  : [
                      { id: DRIVER_ID, label: "Youssef K." },
                      { id: id(95), label: "Youssra M." },
                    ]);
      return json(route, 200, { items: options.filter((o) => o.label.toLowerCase().includes(q)) });
    }
    if (path === "/v1/documents" && method === "GET") {
      state.lists.push(url.searchParams);
      const kinds = url.searchParams.getAll("kind");
      const linked = url.searchParams.get("link_id");
      const found = state.items.filter(
        (d) => (!kinds.length || kinds.includes(d.kind)) && (!linked || d.link.id === linked),
      );
      const from = Number(url.searchParams.get("cursor") ?? 0);
      const to = from + state.pageSize;
      return json(route, 200, {
        items: found.slice(from, to),
        next_cursor: to < found.length ? String(to) : null,
      });
    }
    if (path === "/v1/documents" && method === "POST") {
      const body = request.postDataBuffer()?.toString("latin1") ?? "";
      state.uploads.push({ key: request.headers()["idempotency-key"]!, body });
      const answer = state.uploadAnswers.shift();
      if (answer === "abort") return route.abort("connectionfailed");
      if (answer && answer !== "lost") return refuse(route, answer);
      // As the server does: a key it has already served gets the first answer again, and nothing is stored.
      const key = state.uploads.at(-1)!.key;
      const served = state.served.get(key);
      if (served) return json(route, 201, served);
      const added = doc({
        id: id(50 + state.served.size),
        kind: "driver_document",
        name: "scan.png",
        content_type: "image/png",
        link: { type: "driver", id: DRIVER_ID, label: "Youssef K." },
        added_at: NOW,
        can_remove: true,
      });
      state.served.set(key, added);
      state.items = [added, ...state.items];
      return answer === "lost" ? route.abort("connectionfailed") : json(route, 201, added);
    }
    const file = /^\/v1\/documents\/[^/]+\/([^/]+)\/file$/.exec(path);
    if (file && method === "GET") {
      state.opened.push(path + url.search);
      if (state.openAnswer) return json(route, state.openAnswer, apiError(state.openAnswer, "X"));
      const found = state.items.find((d) => d.id === file[1])!;
      return route.fulfill({
        status: 200,
        contentType: found.content_type,
        body: found.content_type === "image/png" ? BLANK_PNG : BLANK_PDF,
      });
    }
    const one = /^\/v1\/documents\/([^/]+)$/.exec(path);
    if (one && method === "DELETE") {
      state.removed.push(one[1]!);
      if (state.removeAnswer === "abort") return route.abort("connectionfailed");
      if (state.removeAnswer)
        return refuse(route, { status: state.removeAnswer, code: "ACCESS_DENIED" });
      state.items = state.items.filter((d) => d.id !== one[1]);
      return route.fulfill({ status: 204 });
    }
    return json(route, 500, {});
  });
  return state;
}
