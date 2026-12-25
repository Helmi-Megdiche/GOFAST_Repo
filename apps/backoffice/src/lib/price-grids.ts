import type { components, paths } from "@fastgo/contract";
import {
  millimesInputText,
  parseMillimes,
  rightOf,
  toLatinDigits,
  type BackofficeRole,
  type ServiceCode,
} from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import { listAnswer, sendStep, type ListAnswer, type StepAnswerOf } from "./answers";
import type { ApiClient } from "./api";
import { fetchContracts, type Contract } from "./merchants";

// ADM2 GES-01 R206 (A25 "Grilles tarifaires", DR14 DR15 DR17, CC4): the price grids.

export type PriceList = components["schemas"]["PriceList"];
export type PriceListLine = components["schemas"]["PriceListLine"];
export type PriceListFees = components["schemas"]["PriceListFees"];
export type PriceListCreate = components["schemas"]["PriceListCreate"];
export type PriceListQuery = NonNullable<paths["/v1/price-lists"]["get"]["parameters"]["query"]>;

export const canReadGrids = (role: BackofficeRole): boolean => rightOf(role, "DR14") !== "–";
export const canPrepareGrid = (role: BackofficeRole): boolean => rightOf(role, "DR15") !== "–";
export const canApproveGrid = (role: BackofficeRole): boolean => rightOf(role, "DR17") === "D";

export type GridState = "pending" | "inForce" | "upcoming" | "waitingContract" | "past";
/** The contracts that are not approved, and why: their grids price nothing, and the API says only that such a grid is not in force. */
export type IdleContracts = ReadonlyMap<string, "draft" | "ended">;
export function gridState(
  grid: Pick<PriceList, "status" | "in_force" | "valid_from" | "contract_id">,
  now: Date,
  idleContracts: IdleContracts,
): GridState {
  if (grid.status === "draft") return "pending";
  if (grid.in_force) return "inForce";
  const idle = grid.contract_id ? idleContracts.get(grid.contract_id) : undefined;
  if (idle) return idle === "draft" ? "waitingContract" : "past";
  return grid.valid_from && Date.parse(grid.valid_from) > now.getTime() ? "upcoming" : "past";
}

/** A grid starts at 00:00 of `effective_on`: once that day has begun, it starts at the approval (R206). Both are Tunis days. */
export const startsAtApproval = (effectiveOn: string, today: string): boolean =>
  effectiveOn <= today;

// ---- The address ----------------------------------------------------------------------------------------------------------------

export type GridScope = "general" | "contract";
export const GRID_SCOPES: readonly GridScope[] = ["general", "contract"];
export const GRID_VIEWS = ["all", "draft", "approved"] as const;
export type GridView = (typeof GRID_VIEWS)[number];
export type GridsFilters = { scope: GridScope; view: GridView };

const VIEW_SLUGS: Record<Exclude<GridView, "all">, string> = {
  draft: "a-valider",
  approved: "validees",
};

export function parseGridsFilters(params: URLSearchParams): GridsFilters {
  const etat = params.get("etat");
  return {
    scope: params.get("portee") === "contrat" ? "contract" : "general",
    view: etat === VIEW_SLUGS.draft ? "draft" : etat === VIEW_SLUGS.approved ? "approved" : "all",
  };
}
export function gridsSearch(f: GridsFilters): string {
  const search = new URLSearchParams({ onglet: "grilles" });
  if (f.scope === "contract") search.set("portee", "contrat");
  if (f.view !== "all") search.set("etat", VIEW_SLUGS[f.view]);
  return search.toString();
}
export function gridListQuery(f: GridsFilters): PriceListQuery {
  return f.view === "all" ? { scope: f.scope } : { scope: f.scope, status: [f.view] };
}

// ---- Comparison with the grid in force ------------------------------------------------------------------------------------------

type LineKey = Pick<PriceListLine, "service" | "zone_id">;
const keyOf = (line: LineKey): string => `${line.service}|${line.zone_id ?? ""}`;
export const FEE_KEYS = [
  "distance_millimes",
  "weight_included_g",
  "weight_per_kg_millimes",
  "fragile_millimes",
] as const;
export type FeeKey = (typeof FEE_KEYS)[number];

/** `base` and `packaging` are the value before, present only when it changed. */
export type LineDiff = { isNew: true } | { isNew: false; base?: number; packaging?: number | null };

export function compareGrids(
  grid: Pick<PriceList, "prices" | "fees">,
  before: Pick<PriceList, "prices" | "fees">,
): { lines: LineDiff[]; removed: LineKey[]; fees: Partial<Record<FeeKey, number | null>> } {
  const old = new Map(before.prices.map((line) => [keyOf(line), line]));
  const lines = grid.prices.map((line): LineDiff => {
    const was = old.get(keyOf(line));
    if (!was) return { isNew: true };
    const diff: LineDiff = { isNew: false };
    if (was.base_millimes !== line.base_millimes) diff.base = was.base_millimes;
    if (was.packaging_millimes !== line.packaging_millimes) diff.packaging = was.packaging_millimes;
    return diff;
  });
  const kept = new Set(grid.prices.map(keyOf));
  const fees: Partial<Record<FeeKey, number | null>> = {};
  for (const key of FEE_KEYS) if (before.fees[key] !== grid.fees[key]) fees[key] = before.fees[key];
  return {
    lines,
    removed: before.prices
      .filter((line) => !kept.has(keyOf(line)))
      .map(({ service, zone_id }) => ({ service, zone_id })),
    fees,
  };
}

/** The services of the grid in force that no line offers any more. */
export function removedServices(
  lines: readonly { service: ServiceCode }[],
  before: readonly { service: ServiceCode }[],
): ServiceCode[] {
  const kept = new Set(lines.map((l) => l.service));
  return [...new Set(before.map((l) => l.service))].filter((service) => !kept.has(service));
}

// ---- The new grid form ----------------------------------------------------------------------------------------------------------

const SERVICE_RECORD: Record<ServiceCode, true> = {
  express: true,
  standard: true,
  scheduled: true,
};
/** Every service, not the offers of GET /v1/services: those are what the grid in force already has, so a new one could never be added. */
export const SERVICE_CODES = Object.keys(SERVICE_RECORD) as ServiceCode[];

/** `zoneId` "" is every zone. The texts are what the person typed. */
export type LineForm = { service: ServiceCode; zoneId: string; base: string; packaging: string };
export type FeesForm = { distance: string; weightKg: string; perKg: string; fragile: string };
export type GridForm = { effectiveOn: string; lines: LineForm[]; fees: FeesForm };

export const emptyLine = (): LineForm => ({
  service: "express",
  zoneId: "",
  base: "",
  packaging: "",
});

/** A new grid replaces the whole grid, so the form starts from the one that prices now. */
export function formFromGrid(
  grid: Pick<PriceList, "prices" | "fees"> | null,
  locale: Locale,
): GridForm {
  const money = (v: number | null | undefined) => millimesInputText(v ?? null, locale);
  const grams = grid?.fees.weight_included_g;
  return {
    effectiveOn: "",
    lines: grid
      ? grid.prices.map((line) => ({
          service: line.service,
          zoneId: line.zone_id ?? "",
          base: money(line.base_millimes),
          packaging: money(line.packaging_millimes),
        }))
      : [emptyLine()],
    fees: {
      distance: money(grid?.fees.distance_millimes),
      weightKg: grams ? String(grams / 1000) : "",
      perKg: money(grid?.fees.weight_per_kg_millimes),
      fragile: money(grid?.fees.fragile_millimes),
    },
  };
}

export type LineErrors = {
  service?: "duplicate";
  base?: "required" | "amount";
  packaging?: "amount";
};
export type FeeErrors = Partial<Record<keyof FeesForm, "amount" | "weight">>;
export type GridErrors = {
  effectiveOn?: "required" | "past";
  noLines?: true;
  lines: LineErrors[];
  fees: FeeErrors;
};
export type GridParse = { ok: true; body: PriceListCreate } | { ok: false; errors: GridErrors };

export type PriceErrors = Pick<GridErrors, "noLines" | "lines" | "fees">;

/** The price lines and fees of a form, as a grid or a merchant quote (GES-10) sends them, with what is wrong in them. */
export function parsePrices(
  form: Pick<GridForm, "lines" | "fees">,
  locale: Locale,
): { prices: PriceListLine[]; fees: PriceListFees; errors: PriceErrors; bad: boolean } {
  const errors: PriceErrors = { lines: [], fees: {} };
  let bad = false;
  if (form.lines.length === 0) bad = errors.noLines = true;
  const seen = new Set<string>();
  const prices = form.lines.map((line): PriceListLine => {
    const error: LineErrors = {};
    const zone_id = line.zoneId || null;
    const key = keyOf({ service: line.service, zone_id });
    if (seen.has(key)) error.service = "duplicate";
    seen.add(key);
    const base = parseMillimes(line.base, locale);
    if (!base.ok) error.base = "amount";
    else if (base.millimes === null) error.base = "required";
    const packaging = parseMillimes(line.packaging, locale);
    if (!packaging.ok) error.packaging = "amount";
    errors.lines.push(error);
    if (Object.keys(error).length) bad = true;
    return {
      service: line.service,
      zone_id,
      base_millimes: base.ok ? (base.millimes ?? 0) : 0,
      packaging_millimes: packaging.ok ? packaging.millimes : null,
    };
  });
  const amount = (field: "distance" | "perKg" | "fragile"): number | null => {
    const parsed = parseMillimes(form.fees[field], locale);
    if (parsed.ok) return parsed.millimes;
    errors.fees[field] = "amount";
    bad = true;
    return null;
  };
  const distance = amount("distance");
  const kg = toLatinDigits(form.fees.weightKg).trim();
  let grams: number | null = null;
  if (kg !== "") {
    if (/^[1-9]\d{0,2}$/.test(kg)) grams = Number(kg) * 1000;
    else {
      errors.fees.weightKg = "weight";
      bad = true;
    }
  }
  const fees: PriceListFees = {
    distance_millimes: distance,
    weight_included_g: grams,
    weight_per_kg_millimes: amount("perKg"),
    fragile_millimes: amount("fragile"),
  };
  return { prices, fees, errors, bad };
}

export function parseGridForm(
  form: GridForm,
  contractId: string | null,
  locale: Locale,
  today: string,
): GridParse {
  const { prices, fees, errors: priced, bad } = parsePrices(form, locale);
  const errors: GridErrors = { ...priced };
  if (!form.effectiveOn) errors.effectiveOn = "required";
  else if (form.effectiveOn < today) errors.effectiveOn = "past";
  if (bad || errors.effectiveOn) return { ok: false, errors };
  const body: PriceListCreate = { effective_on: form.effectiveOn, prices };
  if (contractId) body.contract_id = contractId;
  // A grid that sets no fee sends none: each one then follows the platform.
  if (FEE_KEYS.some((key) => fees[key] !== null)) body.fees = fees;
  return { ok: true, body };
}

// ---- Refusals -------------------------------------------------------------------------------------------------------------------

const REASONS = ["notDraft", "contractEnded", "pastDate", "unknownZone", "duplicate"] as const;
/** A key of `backoffice.pricing.errors`. */
export type PriceListRefusal =
  | (typeof REASONS)[number]
  | "sameActor"
  | "forbidden"
  | "notFound"
  | "keyReused"
  | "busy"
  | "invalid";

export function priceListRefusalOf(status: number, body: unknown): PriceListRefusal | null {
  const error = (body as { error?: { code?: string; fields?: { reason?: string }[] } } | undefined)
    ?.error;
  const reasons = (error?.fields ?? []).map((f) => f.reason);
  if (status >= 500) return null;
  // CC4: "another person must do it" is not "you may not".
  if (status === 403)
    return error?.code === "SAME_ACTOR" || reasons.includes("preparedBySelf")
      ? "sameActor"
      : "forbidden";
  if (status === 404) return "notFound";
  if (status === 409 && error?.code === "KEY_REUSED") return "keyReused";
  const named = REASONS.find((r) => reasons.includes(r));
  if (named) return named;
  if (status === 409) return "busy";
  return status === 400 || status === 422 ? "invalid" : null;
}

// ---- Reads and steps ------------------------------------------------------------------------------------------------------------

export async function fetchPriceLists(
  client: ApiClient,
  query: PriceListQuery,
  cursor?: string,
): Promise<ListAnswer<PriceList>> {
  try {
    const { data, response } = await client.GET("/v1/price-lists", {
      params: { query: cursor ? { ...query, cursor } : query },
      querySerializer: { array: { style: "form", explode: true } },
    });
    return listAnswer(response, data);
  } catch {
    return { status: "unavailable" };
  }
}

/** One grid read again: there is no GET by id, so its scope or contract is walked until it is found. */
export async function refetchGrid(
  client: ApiClient,
  grid: Pick<PriceList, "id" | "contract_id">,
): Promise<ListAnswer<PriceList>> {
  const query: PriceListQuery = grid.contract_id
    ? { contract_id: grid.contract_id }
    : { scope: "general" };
  let cursor: string | undefined;
  for (;;) {
    const page = await fetchPriceLists(client, query, cursor);
    if (page.status !== "ok") return page;
    const found = page.items.find((g) => g.id === grid.id);
    if (found || page.nextCursor === null)
      return { status: "ok", items: found ? [found] : [], nextCursor: null };
    cursor = page.nextCursor;
  }
}

/** Every contract that is a draft or has ended. */
export async function fetchIdleContracts(
  client: ApiClient,
): Promise<
  { status: "ok"; idle: IdleContracts } | Exclude<ListAnswer<Contract>, { status: "ok" }>
> {
  const idle = new Map<string, "draft" | "ended">();
  let cursor: string | undefined;
  for (;;) {
    const page = await fetchContracts(client, { status: ["draft", "ended"], limit: 100 }, cursor);
    if (page.status !== "ok") return page;
    for (const c of page.items) if (c.status !== "approved") idle.set(c.id, c.status);
    if (page.nextCursor === null) return { status: "ok", idle };
    cursor = page.nextCursor;
  }
}

export const createPriceList = (
  client: ApiClient,
  body: PriceListCreate,
  key: string,
): Promise<StepAnswerOf<PriceList, PriceListRefusal>> =>
  sendStep(
    () => client.POST("/v1/price-lists", { params: { header: { "Idempotency-Key": key } }, body }),
    priceListRefusalOf,
  );

export const approvePriceList = (
  client: ApiClient,
  id: string,
  key: string,
): Promise<StepAnswerOf<PriceList, PriceListRefusal>> =>
  sendStep(
    () =>
      client.POST("/v1/price-lists/{id}/approve", {
        params: { path: { id }, header: { "Idempotency-Key": key } },
      }),
    priceListRefusalOf,
  );
