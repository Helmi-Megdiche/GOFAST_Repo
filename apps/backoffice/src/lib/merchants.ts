import type { components, paths } from "@fastgo/contract";
import { parseMillimes, rightOf, toLatinDigits, type BackofficeRole } from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import { listAnswer, readOne, sendStep, type ListAnswer, type OneAnswer } from "./answers";
import type { StepAnswerOf } from "./answers";
import type { ApiClient } from "./api";

// MER9 BO-10 R104 R211: merchant companies and contracts (A11, A25), and the refusals shared with the COD payouts (A23).

export type Company = components["schemas"]["Company"];
export type Contract = components["schemas"]["Contract"];
export type ContractStatus = components["schemas"]["ContractStatus"];
export type ContractCreate = components["schemas"]["ContractCreate"];
export type CreditBalance = components["schemas"]["CreditBalance"];
export type ContractQuery = NonNullable<paths["/v1/contracts"]["get"]["parameters"]["query"]>;

// ---- Who sees what (the matrix only) --------------------------------------------------------------------------------------------

export const canReadCompany = (role: BackofficeRole): boolean => rightOf(role, "DR12") !== "–";
export const canReadContracts = (role: BackofficeRole): boolean => rightOf(role, "DR14") !== "–";
export const canPrepareContract = (role: BackofficeRole): boolean => rightOf(role, "DR15") !== "–";
export const canApproveContract = (role: BackofficeRole): boolean => rightOf(role, "DR16") === "D";

// ---- Refusals -------------------------------------------------------------------------------------------------------------------

const CONFLICTS = [
  "busy",
  "notDraft",
  "companyClosed",
  "alreadyPrepared",
  "nothingToPay",
  "tooEarly",
  "notPrepared",
] as const;

/** Why a step was refused: a key of `backoffice.merchantErrors`. */
export type MerchantRefusal =
  | (typeof CONFLICTS)[number]
  | "forbidden"
  | "notFound"
  | "keyReused"
  | "stale"
  | "futureDate"
  | "monthClosed"
  | "tuesdayMonthClosed"
  | "required"
  | "invalid";
export type MerchantStep<T> = StepAnswerOf<T, MerchantRefusal>;

export function merchantRefusalOf(status: number, body: unknown): MerchantRefusal | null {
  const error = (body as { error?: { code?: string; fields?: { reason?: string }[] } } | undefined)
    ?.error;
  const reasons = (error?.fields ?? []).map((f) => f.reason);
  if (status === 403) return "forbidden";
  if (status === 404) return "notFound";
  if (status === 409) {
    if (error?.code === "KEY_REUSED") return "keyReused";
    // `createCodPayout`: the month of the payout's Tuesday. A transfer date in a closed month is a 422.
    if (reasons.includes("monthClosed")) return "tuesdayMonthClosed";
    return CONFLICTS.find((r) => reasons.includes(r)) ?? "stale";
  }
  if (status === 400 || status === 422) {
    if (reasons.includes("futureDate")) return "futureDate";
    if (reasons.includes("monthClosed")) return "monthClosed";
    return reasons.includes("required") ? "required" : "invalid";
  }
  return null;
}

// ---- Filters ----------------------------------------------------------------------------------------------------------------------

const STATUS_RECORD: Record<ContractStatus, true> = { draft: true, approved: true, ended: true };
export const CONTRACT_VIEWS = ["all", ...(Object.keys(STATUS_RECORD) as ContractStatus[])] as const;
export type ContractFilters = { view: "all" | ContractStatus };

export function parseContractFilters(params: URLSearchParams): ContractFilters {
  const view = params.get("vue");
  return { view: CONTRACT_VIEWS.find((v) => v === view) ?? "all" };
}
export const contractFiltersToSearch = (f: ContractFilters): string =>
  f.view === "all" ? "" : `vue=${f.view}`;
export function contractQuery(f: ContractFilters, companyId?: string): ContractQuery {
  const query: ContractQuery = {};
  if (f.view !== "all") query.status = [f.view];
  if (companyId) query.company_id = companyId;
  return query;
}

// ---- The new contract form ------------------------------------------------------------------------------------------------------

export type ContractForm =
  { ok: true; creditLimit: number; terms: number } | { ok: false; limit: boolean; terms: boolean };

/** The limit in TND with the shared parser (0 is allowed, R211), the payment terms in whole days from 0 to 365. */
export function parseContractForm(
  limitText: string,
  termsText: string,
  locale: Locale,
): ContractForm {
  const parsed = parseMillimes(limitText, locale);
  const limit = parsed.ok ? parsed.millimes : null;
  const digits = toLatinDigits(termsText).trim();
  const terms = /^\d{1,3}$/.test(digits) && Number(digits) <= 365 ? Number(digits) : null;
  return limit !== null && terms !== null
    ? { ok: true, creditLimit: limit, terms }
    : { ok: false, limit: limit === null, terms: terms === null };
}

// ---- Reads and steps --------------------------------------------------------------------------------------------------------------

/** GET /v1/companies?q=&status=active: the companies a new contract can be for. */
export async function searchCompanies(client: ApiClient, q: string): Promise<ListAnswer<Company>> {
  try {
    const { data, response } = await client.GET("/v1/companies", {
      params: { query: { q, status: "active", limit: 8 } },
    });
    return listAnswer(response, data);
  } catch {
    return { status: "unavailable" };
  }
}

/** GET /v1/contracts. */
export async function fetchContracts(
  client: ApiClient,
  query: ContractQuery,
  cursor?: string,
): Promise<ListAnswer<Contract>> {
  try {
    const { data, response } = await client.GET("/v1/contracts", {
      params: { query: cursor ? { ...query, cursor } : query },
      querySerializer: { array: { style: "form", explode: true } },
    });
    return listAnswer(response, data);
  } catch {
    return { status: "unavailable" };
  }
}

/** GET /v1/credit-balance?company_id= (R211): active companies only. */
export const fetchCreditBalance = (
  client: ApiClient,
  companyId: string,
): Promise<OneAnswer<CreditBalance>> =>
  readOne(() => client.GET("/v1/credit-balance", { params: { query: { company_id: companyId } } }));

/** POST /v1/contracts (DR15): a draft. */
export const createContract = (
  client: ApiClient,
  body: ContractCreate,
  key: string,
): Promise<MerchantStep<Contract>> =>
  sendStep(
    () => client.POST("/v1/contracts", { params: { header: { "Idempotency-Key": key } }, body }),
    merchantRefusalOf,
  );

/** POST /v1/contracts/{id}/approve (DR16, R104). */
export const approveContract = (
  client: ApiClient,
  id: string,
  key: string,
): Promise<MerchantStep<Contract>> =>
  sendStep(
    () =>
      client.POST("/v1/contracts/{id}/approve", {
        params: { path: { id }, header: { "Idempotency-Key": key } },
      }),
    merchantRefusalOf,
  );
