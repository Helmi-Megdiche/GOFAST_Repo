import type { components, paths } from "@fastgo/contract";
import { millimesInputText, rightOf, type BackofficeRole } from "@fastgo/domain";
import { DISPLAY_TIME_ZONE, type Locale } from "@fastgo/i18n";
import { listAnswer, readOne, sendStep, type ListAnswer, type OneAnswer } from "./answers";
import type { ApiClient } from "./api";
import { merchantRefusalOf, type MerchantRefusal, type MerchantStep } from "./merchants";
import { csvCell } from "./orders-csv";

// MER9 FIN-08 R707 D10 (A23): the weekly COD payouts, on Tuesdays in Africa/Tunis.

export type CodBalance = components["schemas"]["CodBalance"];
export type CodBalanceItem = components["schemas"]["CodBalanceItem"];
export type CodPayout = components["schemas"]["CodPayoutSummary"];
export type CodPayoutDetail = components["schemas"]["CodPayoutDetail"];
export type CodPayoutStatus = components["schemas"]["CodPayoutStatus"];
export type CodPayoutQuery = NonNullable<paths["/v1/cod-payouts"]["get"]["parameters"]["query"]>;

export const canReadPayouts = (role: BackofficeRole): boolean => rightOf(role, "DR30") !== "–";
/** DR30 "G": prepare and transfer. */
export const canPayOut = (role: BackofficeRole): boolean => rightOf(role, "DR30") === "G";

// ---- D10: Tuesdays ----------------------------------------------------------------------------------------------------------------

const TUESDAY = 2;
const shift = (date: string, days: number): string => {
  const at = new Date(`${date}T00:00:00Z`);
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString().slice(0, 10);
};
const weekday = (date: string): number => new Date(`${date}T00:00:00Z`).getUTCDay();

/** The latest Tuesday that is `today` or before: the only one a payout can be prepared for (createCodPayout refuses a future one). */
export const latestTuesday = (today: string): string =>
  shift(today, -((weekday(today) - TUESDAY + 7) % 7));
/** The first Tuesday that is `today` or after. */
export const nextTuesday = (today: string): string =>
  shift(today, (TUESDAY - weekday(today) + 7) % 7);

// ---- Filters ----------------------------------------------------------------------------------------------------------------------

const STATUS_RECORD: Record<CodPayoutStatus, true> = {
  prepared: true,
  transferred: true,
  offset: true,
};
export const PAYOUT_VIEWS = ["all", ...(Object.keys(STATUS_RECORD) as CodPayoutStatus[])] as const;
export type PayoutFilters = { view: "all" | CodPayoutStatus };

export function parsePayoutFilters(params: URLSearchParams): PayoutFilters {
  const view = params.get("vue");
  return { view: PAYOUT_VIEWS.find((v) => v === view) ?? "all" };
}
export const payoutFiltersToSearch = (f: PayoutFilters): string =>
  f.view === "all" ? "" : `vue=${f.view}`;
export function payoutQuery(f: PayoutFilters, companyId?: string): CodPayoutQuery {
  const query: CodPayoutQuery = {};
  if (f.view !== "all") query.status = f.view;
  if (companyId) query.company_id = companyId;
  return query;
}

// ---- Reads and steps --------------------------------------------------------------------------------------------------------------

/** GET /v1/cod-balance for one Tuesday: the totals and one page of companies. */
export function fetchCodBalance(
  client: ApiClient,
  query: { payout_on: string; company_id?: string; cursor?: string; limit?: number },
): Promise<OneAnswer<CodBalance>> {
  return readOne(() => client.GET("/v1/cod-balance", { params: { query } }));
}

/** Every company to prepare for this Tuesday, all pages. `null` when a page cannot be read. */
export async function fetchCompaniesToPay(
  client: ApiClient,
  payoutOn: string,
): Promise<CodBalanceItem[] | "unauthorized" | null> {
  const items: CodBalanceItem[] = [];
  let cursor: string | null = null;
  do {
    const answer: OneAnswer<CodBalance> = await fetchCodBalance(client, {
      payout_on: payoutOn,
      limit: 100,
      ...(cursor ? { cursor } : {}),
    });
    if (answer.status === "unauthorized") return "unauthorized";
    if (answer.status !== "ok") return null;
    items.push(...answer.item.items);
    cursor = answer.item.next_cursor;
  } while (cursor);
  return items;
}

/** GET /v1/cod-payouts. */
export async function fetchPayouts(
  client: ApiClient,
  query: CodPayoutQuery,
  cursor?: string,
): Promise<ListAnswer<CodPayout>> {
  try {
    const { data, response } = await client.GET("/v1/cod-payouts", {
      params: { query: cursor ? { ...query, cursor } : query },
    });
    return listAnswer(response, data);
  } catch {
    return { status: "unavailable" };
  }
}

/** GET /v1/cod-payouts/{id}: the statement. */
export const fetchPayout = (client: ApiClient, id: string): Promise<OneAnswer<CodPayoutDetail>> =>
  readOne(() => client.GET("/v1/cod-payouts/{id}", { params: { path: { id } } }));

/** POST /v1/cod-payouts: one company. */
export const createPayout = (
  client: ApiClient,
  body: { company_id: string; payout_on: string },
  key: string,
): Promise<MerchantStep<CodPayoutDetail>> =>
  sendStep(
    () => client.POST("/v1/cod-payouts", { params: { header: { "Idempotency-Key": key } }, body }),
    merchantRefusalOf,
  );

/** POST /v1/cod-payouts/{id}/transfer. */
export const transferPayout = (
  client: ApiClient,
  id: string,
  body: { reference: string; transferred_on: string },
  key: string,
): Promise<MerchantStep<CodPayoutDetail>> =>
  sendStep(
    () =>
      client.POST("/v1/cod-payouts/{id}/transfer", {
        params: { path: { id }, header: { "Idempotency-Key": key } },
        body,
      }),
    merchantRefusalOf,
  );

// ---- Preparing a Tuesday -----------------------------------------------------------------------------------------------------------

export type PrepareResult = {
  prepared: CodBalanceItem[];
  /** Already prepared, or nothing left to pay: not an error. */
  skipped: CodBalanceItem[];
  failed: { item: CodBalanceItem; refusal: MerchantRefusal | "unavailable" }[];
  unauthorized: boolean;
};

/**
 * One call per company, in order. `keys` holds one Idempotency-Key per company and Tuesday and is kept across runs: a call that was cut, or
 * that the server still runs, is retried with the same key (R202 replays it). Any definitive answer drops the key. A 401 stops the loop.
 */
export async function preparePayouts({
  items,
  payoutOn,
  keys,
  send,
  onProgress,
  stopped = () => false,
}: {
  items: CodBalanceItem[];
  payoutOn: string;
  keys: Map<string, string>;
  send: (item: CodBalanceItem, key: string) => Promise<MerchantStep<CodPayoutDetail>>;
  onProgress: (done: number) => void;
  stopped?: () => boolean;
}): Promise<PrepareResult> {
  const result: PrepareResult = { prepared: [], skipped: [], failed: [], unauthorized: false };
  for (const [index, item] of items.entries()) {
    if (stopped()) break;
    const slot = `${item.company_id}|${payoutOn}`;
    const key = keys.get(slot) ?? crypto.randomUUID();
    keys.set(slot, key);
    const answer = await send(item, key);
    if (answer.status === "unauthorized") {
      result.unauthorized = true;
      break;
    }
    if (answer.status === "ok") {
      keys.delete(slot);
      result.prepared.push(item);
    } else if (answer.status === "refused") {
      if (answer.refusal !== "busy") keys.delete(slot);
      if (answer.refusal === "alreadyPrepared" || answer.refusal === "nothingToPay")
        result.skipped.push(item);
      else result.failed.push({ item, refusal: answer.refusal });
    } else result.failed.push({ item, refusal: "unavailable" });
    onProgress(index + 1);
  }
  return result;
}

// ---- The statement -----------------------------------------------------------------------------------------------------------------

const sum = <T>(rows: readonly T[], of: (row: T) => number): number =>
  rows.reduce((total, row) => total + of(row), 0);

/** The totals of the lines and deductions, in millimes, and whether they match the payout's own figures to the millime (R707). */
export function statementSums(p: CodPayoutDetail) {
  const cod = sum(p.lines, (l) => l.cod_millimes);
  const collected = sum(p.lines, (l) => l.collected_millimes);
  const fees = sum(p.lines, (l) => l.fee_millimes);
  const deducted = sum(p.deductions, (d) => d.amount_millimes);
  const net = collected - fees - deducted;
  const consistent =
    collected === p.collected_millimes &&
    fees === p.fees_millimes &&
    deducted === p.deducted_millimes &&
    net === p.net_millimes;
  return { cod, collected, fees, deducted, net, consistent };
}

export type StatementLabels = {
  locale: Locale;
  head: { company: string; date: string };
  parcels: [string, string, string, string, string, string];
  deductions: [string, string, string];
  totals: { collected: string; fees: string; deducted: string; net: string };
};

/** YYYY-MM-DD HH:mm in Africa/Tunis. */
const stamp = (iso: string): string =>
  new Intl.DateTimeFormat("sv-SE", {
    timeZone: DISPLAY_TIME_ZONE,
    dateStyle: "short",
    timeStyle: "short",
  }).format(new Date(iso));

/** PRO-04 "relevé téléchargeable": the merchant and its Tuesday, the parcels, the invoices deducted and the totals. Amounts are in TND without
 * the unit and without grouping spaces, so a spreadsheet reads them as numbers. */
export function statementCsv(p: CodPayoutDetail, labels: StatementLabels): string {
  const money = (millimes: number) => millimesInputText(millimes, labels.locale).replace(/\s/g, "");
  const rows: string[][] = [
    [labels.head.company, p.company_name],
    [labels.head.date, p.payout_on],
    [""],
    labels.parcels,
    ...p.lines.map((l) => [
      l.tracking_number,
      l.barcode,
      stamp(l.delivered_at),
      money(l.cod_millimes),
      money(l.collected_millimes),
      money(l.fee_millimes),
    ]),
  ];
  if (p.deductions.length > 0)
    rows.push(
      [""],
      labels.deductions,
      ...p.deductions.map((d) => [d.invoice_number, d.due_on, money(d.amount_millimes)]),
    );
  rows.push(
    [""],
    [labels.totals.collected, money(p.collected_millimes)],
    [labels.totals.fees, money(p.fees_millimes)],
    [labels.totals.deducted, money(p.deducted_millimes)],
    [labels.totals.net, money(p.net_millimes)],
  );
  return "\uFEFF" + rows.map((r) => r.map(csvCell).join(",")).join("\r\n");
}

/** The date is the payout's; the id's start tells two files apart. No company name in the file name. */
export const statementFileName = (p: Pick<CodPayoutDetail, "id" | "payout_on">): string =>
  `gofast-releve-cod-${p.payout_on}-${p.id.slice(0, 8)}.csv`;
