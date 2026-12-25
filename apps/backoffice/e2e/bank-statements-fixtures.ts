import type { components } from "@fastgo/contract";
import { readBankLines } from "@fastgo/domain";
import type { Call } from "./helpers";

// FIN-11 (YB2): a stateful fake of /v1/bank-statements and /v1/bank-lines, to be given to `fakeApi({ handlers })`. It reads an imported
// text with the shared reader, as the API does. Fake names only; every date is fixed.

type BankLine = components["schemas"]["BankLine"];
type BankPayment = components["schemas"]["BankPayment"];
type BankStatement = components["schemas"]["BankStatement"];
type ImportBody = components["schemas"]["BankStatementImportRequest"];
type Reply =
  { status: number; body?: unknown; headers?: Record<string, string> } | "abort" | undefined;

const uuid = (kind: number, n: number) =>
  `0000000${kind}-0000-4000-8000-${String(n).padStart(12, "0")}`;

export const payment = (n: number, over: Partial<BankPayment> = {}): BankPayment => ({
  id: uuid(1, n),
  invoice_id: uuid(2, n),
  invoice_number: `FAC-2026-${String(n).padStart(7, "0")}`,
  customer_name: "Boutique Yasmine",
  amount_millimes: 1_638_000,
  method: "transfer",
  reference: `VIR-${88_200 + n}`,
  paid_on: "2026-12-01",
  ...over,
});

export const PAYMENTS = {
  suggested: payment(1),
  first: payment(2, {
    customer_name: "Maison Rim",
    amount_millimes: 400_000,
    paid_on: "2026-12-03",
  }),
  second: payment(3, {
    customer_name: "Atelier Salma",
    amount_millimes: 320_000,
    method: "check",
    reference: "CH-004512",
    paid_on: "2026-12-02",
  }),
  other: payment(4, {
    customer_name: "Hedi K.",
    amount_millimes: 12_495,
    paid_on: "2026-11-30",
  }),
  taken: payment(5, {
    customer_name: "Épicerie Nour",
    amount_millimes: 250_000,
    reference: "VIR-77001",
  }),
};

let next = 0;
export function line(over: Partial<BankLine> = {}): BankLine {
  next += 1;
  return {
    id: uuid(3, next),
    statement_id: uuid(4, 1),
    account: "Compte courant",
    day: "2026-12-02",
    label: "VIREMENT RECU BOUTIQUE YASMINE FACTURE DECEMBRE",
    reference: "VIR-88201",
    amount_millimes: 1_638_000,
    state: "toMatch",
    automatic: false,
    matched_at: null,
    set_aside_reason: null,
    payments: [],
    suggested_payment: null,
    ...over,
  };
}

export const seedLines = (): BankLine[] => [
  line({ day: "2026-12-04", suggested_payment: PAYMENTS.suggested }),
  line({
    day: "2026-12-03",
    label: "VIR GROUPE MAISON RIM ET ATELIER SALMA",
    reference: null,
    amount_millimes: 720_000,
  }),
  line({ label: "INTERETS CREDITEURS", reference: null, amount_millimes: 3_250 }),
  line({
    label: "VIR EPICERIE NOUR",
    reference: "VIR-77001",
    amount_millimes: 250_000,
    state: "matched",
    automatic: true,
    matched_at: "2026-12-05T09:00:00Z",
    payments: [PAYMENTS.taken],
  }),
  line({
    label: "VERSEMENT ESPECES AGENCE",
    reference: null,
    amount_millimes: 90_000,
    state: "setAside",
    set_aside_reason: "Espèces déposées",
  }),
  line({
    label: "FRAIS DE TENUE DE COMPTE",
    reference: null,
    amount_millimes: -12_500,
    state: "outgoing",
  }),
];

export const statement = (n: number, over: Partial<BankStatement> = {}): BankStatement => ({
  id: uuid(4, n),
  account: "Compte courant",
  file_name: "releve-decembre.csv",
  columns: {
    delimiter: ";",
    first_row: 2,
    date: 0,
    date_format: "dmy",
    decimal: ",",
    label: 1,
    reference: 2,
    amount: { kind: "signed", column: 3 },
  },
  imported_at: "2026-12-06T08:30:00Z",
  imported_by_name: "Sana M.",
  first_day: "2026-12-01",
  last_day: "2026-12-04",
  line_count: 6,
  known_count: 0,
  look_alike_count: 0,
  skipped: [],
  removable: true,
  ...over,
});

export function bankApi(init: { lines?: BankLine[]; statements?: BankStatement[] } = {}) {
  const state = {
    lines: init.lines ?? seedLines(),
    statements: init.statements ?? [statement(1)],
    /** Payments nobody matched yet. */
    free: [PAYMENTS.suggested, PAYMENTS.first, PAYMENTS.second, PAYMENTS.other],
    /** The texts already imported. */
    texts: new Set<string>(),
    /** The next write is done, and its answer is lost. */
    loseNext: false,
    lookAlike: 0,
    /** File rows the next import answers as already known. */
    knownRows: [] as number[],
    done: new Map<string, unknown>(),
    writes: 0,
  };
  const error = (status: number, code: string, name: string, reason: string): Reply => ({
    status,
    body: {
      error: {
        code,
        message: "SERVER TEXT, never shown",
        fields: reason ? [{ name, reason }] : [],
        trace_id: "tr-e2e",
      },
    },
  });
  const write = (call: Call, status: number, make: () => unknown): Reply => {
    const key = call.headers["idempotency-key"]!;
    let body = state.done.get(key);
    if (!body) {
      body = make();
      if (body && typeof body === "object" && "refused" in body)
        return (body as { refused: Reply }).refused;
      state.writes += 1;
      state.done.set(key, body);
    }
    if (state.loseNext) {
      state.loseNext = false;
      return "abort";
    }
    return { status, body };
  };
  const counts = (rows: BankLine[]) => ({
    to_match: rows.filter((l) => l.state === "toMatch").length,
    matched: rows.filter((l) => l.state === "matched").length,
    set_aside: rows.filter((l) => l.state === "setAside").length,
    outgoing: rows.filter((l) => l.state === "outgoing").length,
  });

  const handler = (call: Call): Reply => {
    const { method, path } = call;
    const query = new URLSearchParams(call.search);
    if (method === "GET" && path === "/v1/bank-statements")
      return { status: 200, body: { items: state.statements, next_cursor: null } };
    if (method === "POST" && path === "/v1/bank-statements")
      return write(call, 201, () => {
        const body = call.body as ImportBody;
        if (state.texts.has(body.content))
          return { refused: error(409, "STATE_CONFLICT", "file", "alreadyImported") };
        state.texts.add(body.content);
        const read = readBankLines(body.content, body.columns, "2026-12-31");
        const id = uuid(4, state.statements.length + 1);
        state.lines.unshift(
          ...read.lines
            .filter((l) => !state.knownRows.includes(l.row))
            .map((l) =>
              line({
                statement_id: id,
                account: body.account,
                day: l.day,
                label: l.label,
                reference: l.reference,
                amount_millimes: l.amount_millimes,
                state: l.amount_millimes < 0 ? "outgoing" : "toMatch",
              }),
            ),
        );
        const days = read.lines.map((l) => l.day).sort();
        const created = statement(state.statements.length + 1, {
          account: body.account,
          file_name: body.file_name,
          columns: body.columns,
          first_day: days[0]!,
          last_day: days.at(-1)!,
          line_count: read.lines.length - state.knownRows.length,
          known_count: state.knownRows.length,
          skipped: read.skipped,
          look_alike_count: state.lookAlike,
        });
        state.statements.unshift(created);
        return { ...created, matched_count: 0, known_rows: state.knownRows };
      });
    const remove = /^\/v1\/bank-statements\/([^/]+)$/.exec(path);
    if (method === "DELETE" && remove) {
      const found = state.statements.find((s) => s.id === remove[1]);
      state.statements = state.statements.filter((s) => s.id !== remove[1]);
      state.lines = state.lines.filter((l) => l.statement_id !== remove[1]);
      if (found) state.texts.clear();
      return { status: 204 };
    }
    if (method === "GET" && path === "/v1/bank-lines") {
      const account = query.get("account")?.toLowerCase();
      const all = state.lines.filter((l) => !account || l.account.toLowerCase() === account);
      const wanted = query.get("state");
      return {
        status: 200,
        body: {
          items: all.filter((l) => !wanted || l.state === wanted),
          next_cursor: null,
          counts: counts(all),
        },
      };
    }
    const one = /^\/v1\/bank-lines\/([^/]+)\/(candidates|match|set-aside|reopen)$/.exec(path);
    if (!one) return undefined;
    const found = state.lines.find((l) => l.id === one[1]);
    if (!found) return error(404, "NOT_FOUND", "", "");
    if (one[2] === "candidates") {
      const q = query.get("q")?.toLowerCase();
      const items = state.free.filter(
        (p) =>
          !q ||
          [p.invoice_number, p.customer_name, p.reference].some((v) => v.toLowerCase().includes(q)),
      );
      return { status: 200, body: { items, truncated: false } };
    }
    return write(call, 200, () => {
      if (one[2] === "match") {
        if (found.state !== "toMatch")
          return { refused: error(409, "STATE_CONFLICT", "line", "notToMatch") };
        const ids = (call.body as { payment_ids: string[] }).payment_ids;
        const chosen = state.free.filter((p) => ids.includes(p.id));
        if (chosen.length !== ids.length)
          return { refused: error(422, "RULE_REFUSED", "payment_ids", "notMatchable") };
        state.free = state.free.filter((p) => !ids.includes(p.id));
        Object.assign(found, {
          state: "matched",
          payments: chosen,
          suggested_payment: null,
          matched_at: "2026-12-07T10:00:00Z",
        });
      } else if (one[2] === "set-aside") {
        Object.assign(found, {
          state: "setAside",
          set_aside_reason: (call.body as { reason: string }).reason,
        });
      } else {
        state.free.push(...found.payments);
        Object.assign(found, {
          state: "toMatch",
          payments: [],
          automatic: false,
          matched_at: null,
          set_aside_reason: null,
        });
      }
      return { ...found };
    });
  };
  return { state, handler };
}
