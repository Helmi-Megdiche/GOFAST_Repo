import type { components } from "@fastgo/contract";
import type { Page } from "@playwright/test";
import { errorReply } from "./drivers-fixtures";
import type { Call } from "./helpers";

// GES-10: a small stateful fake of the supplier purchases and of the fleet expenses they cover, typed on the contract. Fake names only.

type Schemas = components["schemas"];
type Purchase = Schemas["SupplierPurchase"];
type Expense = Schemas["FleetExpense"];
type Change = Schemas["SupplierPurchaseChange"] & { expense_ids?: string[] };
type Reply = { status: number; body?: unknown } | "abort";

/** The fixed clock of the GES-10 specs: 23 December 2026 in Tunis. */
export const NOW = "2026-12-23T10:00:00Z";

const id = (kind: string, n: number) =>
  `${kind}d7c1e-0a52-4c0e-9b6a-1c1a1f5b${String(n).padStart(4, "0")}`;
const MOTO = { id: id("7eaa", 1), name: "Moto Sym", plate: "123 TU 4567" };
const VAN = { id: id("7eaa", 2), name: "Kangoo livraison", plate: "215 TU 8730" };

export const E_TYRES = id("e1aa", 1);
export const E_OIL = id("e1aa", 2);
export const E_FUEL = id("e1aa", 3);
export const P_GARAGE = id("5bbb", 1);
export const P_CLOSED = id("5bbb", 2);
export const D_INVOICE = id("d0cc", 1);

const expense = (
  over: Partial<Expense> & Pick<Expense, "id" | "amount_millimes" | "spent_on">,
): Expense => ({
  category: "maintenance",
  vehicle: MOTO,
  payment_method: "transfer",
  fuel_ml: null,
  mileage_km: null,
  supplier: null,
  note: null,
  receipts: [],
  purchase: null,
  editable: true,
  entered_by: { id: "u1", name: "Nadia B." },
  entered_at: NOW,
  ...over,
});

const EXPENSES = (): Expense[] => [
  expense({ id: E_TYRES, amount_millimes: 320_000, spent_on: "2026-12-19", vehicle: VAN }),
  expense({
    id: E_OIL,
    amount_millimes: 85_500,
    spent_on: "2026-12-17",
    supplier: "Garage Ben Salah",
  }),
  expense({
    id: E_FUEL,
    category: "fuel",
    amount_millimes: 60_000,
    spent_on: "2026-12-12",
    supplier: "Station Agil",
  }),
];

const covering = (e: Expense): Schemas["SupplierPurchaseExpense"] => ({
  id: e.id,
  category: e.category,
  amount_millimes: e.amount_millimes,
  spent_on: e.spent_on,
  vehicle: e.vehicle,
  supplier: e.supplier,
});

const purchase = (
  over: Partial<Purchase> & Pick<Purchase, "id" | "supplier" | "bought_on" | "amount_millimes">,
): Purchase => ({
  reference: null,
  note: null,
  expenses: [],
  expenses_total_millimes: 0,
  documents: [],
  editable: true,
  entered_by: { id: "u1", name: "Nadia B." },
  entered_at: NOW,
  ...over,
});

const PURCHASES = (): Purchase[] => [
  purchase({
    id: P_GARAGE,
    supplier: "Papeterie El Amen",
    reference: "FA-2026-0412",
    bought_on: "2026-12-15",
    amount_millimes: 214_750,
    note: "Rouleaux d'étiquettes et cartons",
    documents: [{ id: D_INVOICE, name: "facture-el-amen.pdf", content_type: "application/pdf" }],
  }),
  purchase({
    id: P_CLOSED,
    supplier: "Emballages du Sahel",
    reference: "778/26",
    bought_on: "2026-10-04",
    amount_millimes: 1_480_000,
    note: "Sacs d'expédition",
    editable: false,
  }),
];

export function purchasesFake() {
  const state = {
    purchases: PURCHASES(),
    expenses: EXPENSES(),
    /** How many of each list a page holds. */
    purchasePage: 50,
    expensePage: 50,
    expensesDown: false,
    writes: [] as { method: string; path: string; body: unknown; key?: string }[],
    reads: [] as { path: string; query: URLSearchParams }[],
    /** Replies given in turn instead of doing a write. "abort": the write is done, its answer is lost. */
    answers: [] as Reply[],
    served: new Map<string, unknown>(),
  };
  let n = 100;
  const page = <T>(all: T[], query: URLSearchParams, size: number) => {
    const from = Number(query.get("cursor") ?? 0);
    const to = from + size;
    return { items: all.slice(from, to), next_cursor: to < all.length ? String(to) : null };
  };
  /** The purchase as it is once `change` is applied, its expenses taken from the fleet's. */
  const apply = (before: Purchase, change: Change): Purchase => {
    const { expense_ids, add_expense_ids, remove_expense_ids, ...rest } = change;
    const next = { ...before, ...rest } as Purchase;
    if (expense_ids ?? add_expense_ids ?? remove_expense_ids) {
      const ids = new Set(next.expenses.map((e) => e.id));
      for (const id of remove_expense_ids ?? []) ids.delete(id);
      for (const id of expense_ids ?? add_expense_ids ?? []) ids.add(id);
      for (const e of state.expenses) if (e.purchase?.id === next.id) e.purchase = null;
      const taken = state.expenses.filter((e) => ids.has(e.id));
      next.expenses = taken.map(covering).reverse();
      next.expenses_total_millimes = taken.reduce((sum, e) => sum + e.amount_millimes, 0);
    }
    for (const e of state.expenses)
      if (next.expenses.some((c) => c.id === e.id))
        e.purchase = { id: next.id, supplier: next.supplier, reference: next.reference };
    return next;
  };

  const handler = (call: Call): Reply | undefined => {
    const { method, path } = call;
    const query = new URLSearchParams(call.search);
    if (method === "GET" && path === "/v1/fleet-expenses") {
      state.reads.push({ path, query });
      if (state.expensesDown) return errorReply(503, "INTERNAL_ERROR");
      const all = state.expenses.filter(
        (e) => query.get("purchase") !== "missing" || e.purchase === null,
      );
      return {
        status: 200,
        body: {
          ...page(all, query, state.expensePage),
          total_millimes: all.reduce((sum, e) => sum + e.amount_millimes, 0),
          count: all.length,
        },
      };
    }
    const one = /^\/v1\/fleet-expenses\/([^/]+)$/.exec(path)?.[1];
    if (method === "GET" && one) {
      state.reads.push({ path, query });
      const found = state.expenses.find((e) => e.id === one);
      return found ? { status: 200, body: found } : errorReply(404, "NOT_FOUND");
    }
    const match = /^\/v1\/supplier-purchases(?:\/([^/]+))?$/.exec(path);
    if (!match) return undefined;
    const itemId = match[1];
    if (method === "GET") {
      state.reads.push({ path, query });
      if (itemId) {
        const found = state.purchases.find((p) => p.id === itemId);
        return found ? { status: 200, body: found } : errorReply(404, "NOT_FOUND");
      }
      const q = query.get("q")?.toLowerCase();
      const all = state.purchases
        .filter(
          (p) =>
            (!q || `${p.supplier} ${p.reference ?? ""}`.toLowerCase().includes(q)) &&
            (!query.get("from") || p.bought_on >= query.get("from")!) &&
            (!query.get("to") || p.bought_on <= query.get("to")!),
        )
        .sort((a, b) => b.bought_on.localeCompare(a.bought_on));
      return {
        status: 200,
        body: {
          ...page(all, query, state.purchasePage),
          total_millimes: all.reduce((sum, p) => sum + p.amount_millimes, 0),
          count: all.length,
        },
      };
    }
    const key = call.headers["idempotency-key"];
    state.writes.push({ method, path, body: call.body, key });
    const answer = state.answers.shift();
    if (answer && answer !== "abort") return answer;
    if (method === "POST") {
      let made = state.served.get(key!) as Purchase | undefined;
      if (!made) {
        const body = call.body as Schemas["SupplierPurchaseCreate"];
        made = apply(
          purchase({
            id: id("5bbb", n++),
            supplier: body.supplier,
            bought_on: body.bought_on,
            amount_millimes: body.amount_millimes,
          }),
          body,
        );
        state.purchases.push(made);
        state.served.set(key!, made);
      }
      return answer ?? { status: 201, body: made };
    }
    const at = state.purchases.findIndex((p) => p.id === itemId);
    if (at < 0) return errorReply(404, "NOT_FOUND");
    if (method === "DELETE") {
      for (const e of state.expenses) if (e.purchase?.id === itemId) e.purchase = null;
      state.purchases.splice(at, 1);
      return answer ?? { status: 204 };
    }
    state.purchases[at] = apply(
      state.purchases[at]!,
      call.body as Schemas["SupplierPurchaseChange"],
    );
    return answer ?? { status: 200, body: state.purchases[at] };
  };
  return { handler, state };
}

export type Upload = { key: string; body: string };

/**
 * POST /v1/documents and the file of a purchase. A multipart body is not JSON: it is routed apart. `answers`: given in turn, in place of
 * the store.
 */
export async function purchaseFiles(page: Page, fake: ReturnType<typeof purchasesFake>) {
  const state = {
    uploads: [] as Upload[],
    answers: [] as Reply[],
    opened: [] as string[],
    /** An upload is answered once this is settled. */
    held: Promise.resolve(),
  };
  await page.route(/\/v1\/documents(\/|\?|$)/, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const json = (status: number, body: unknown) =>
      route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (request.method() === "GET") {
      state.opened.push(url.pathname + url.search);
      return route.fulfill({
        status: 200,
        contentType: "application/pdf",
        body: "%PDF-1.4\n%%EOF",
      });
    }
    const body = request.postDataBuffer()?.toString("latin1") ?? "";
    state.uploads.push({ key: request.headers()["idempotency-key"]!, body });
    await state.held;
    const answer = state.answers.shift();
    if (answer === "abort") return route.abort("connectionfailed");
    if (answer) return json(answer.status, answer.body);
    const linkId = /name="link_id"\r\n\r\n([^\r]+)/.exec(body)![1]!;
    const name = /filename="([^"]+)"/.exec(body)![1]!;
    const item = fake.state.purchases.find((p) => p.id === linkId)!;
    const file = {
      id: id("d0cc", state.uploads.length + 1),
      name,
      content_type: "image/png" as const,
    };
    item.documents.push(file);
    return json(201, {
      ...file,
      source: "upload",
      kind: "purchase_document",
      link: { type: "purchase", id: linkId, label: item.supplier },
      added_at: NOW,
      keep_months: 120,
      expires_on: null,
      can_remove: false,
    } satisfies Schemas["Document"]);
  });
  return state;
}
