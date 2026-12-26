import type { components, paths } from "@fastgo/contract";
import {
  formatPhone,
  isTaxNumber,
  normalizePhone,
  rightOf,
  type BackofficeRole,
} from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import { failureOf, readOne, sendStep, type Failure, type OneAnswer } from "./answers";
import type { StepAnswerOf } from "./answers";
import type { ApiClient } from "./api";
import { canReadClaims } from "./claims";
import { canReadPayouts } from "./cod";
import { canSeeInvoices } from "./invoices";
import { canReadContracts } from "./merchants";
import { RECURRING_VIEWS, type RecurringViewName } from "./recurring-orders";

// BOR7 BO-10 DR12 DR13: customers, private and merchant (A10, A11).

export type CustomerRecord = components["schemas"]["CustomerRecord"];
export type CustomerRecordSummary = components["schemas"]["CustomerRecordSummary"];
export type CustomerRecordCreate = components["schemas"]["CustomerRecordCreate"];
export type CustomerRecordUpdate = components["schemas"]["CustomerRecordUpdate"];
export type CustomerRecordCounts = components["schemas"]["CustomerRecordCounts"];
export type CustomerKind = components["schemas"]["CustomerRecordKind"];
export type CustomerQuery = NonNullable<
  paths["/v1/customer-records"]["get"]["parameters"]["query"]
>;

// ---- Who sees what (the matrix only) --------------------------------------------------------------------------------------------

export const canEditCustomers = (role: BackofficeRole): boolean => rightOf(role, "DR13") !== "–";
export const canReadCustomerOrders = (role: BackofficeRole): boolean =>
  rightOf(role, "DR03") !== "–";

// ---- A10: chips, search, rows ---------------------------------------------------------------------------------------------------

export const CUSTOMER_VIEWS = [
  "all",
  "merchant",
  "individual",
  "overdue",
  "to_approve",
  "suspended",
] as const;
export type CustomerView = (typeof CUSTOMER_VIEWS)[number];
export type CustomerFilters = { view: CustomerView; q: string };
export const SEARCH_MAX = 100;

/** The money chips follow DR14: the API answers 403 to these two filters for the other roles. */
export const viewsFor = (role: BackofficeRole): readonly CustomerView[] =>
  canReadContracts(role)
    ? CUSTOMER_VIEWS
    : CUSTOMER_VIEWS.filter((v) => v !== "overdue" && v !== "to_approve");

export function parseCustomerFilters(
  params: URLSearchParams,
  role: BackofficeRole,
): CustomerFilters {
  const view = params.get("vue");
  return {
    view: viewsFor(role).find((v) => v === view) ?? "all",
    q: (params.get("q") ?? "").trim().slice(0, SEARCH_MAX),
  };
}

export function customerFiltersToSearch(f: CustomerFilters): string {
  const search = new URLSearchParams();
  if (f.view !== "all") search.set("vue", f.view);
  if (f.q) search.set("q", f.q);
  return search.toString();
}

export function customerQuery(f: CustomerFilters): CustomerQuery {
  const query: CustomerQuery = {};
  if (f.view !== "all") query.view = f.view;
  // As typed: the API reads it as a name, a tax number and a phone at once.
  if (f.q) query.q = f.q;
  return query;
}

/** "Retours": a whole share of the orders of the last 30 days, none without an order. */
export const returnShare = (orders: number, returned: number): number | null =>
  orders > 0 ? Math.round((returned * 100) / orders) : null;

export const customerType = (
  r: Pick<CustomerRecordSummary, "kind" | "finance">,
): "individual" | "merchant" | "merchantContract" =>
  r.kind === "individual"
    ? "individual"
    : r.finance?.has_contract
      ? "merchantContract"
      : "merchant";

export type CustomerBadge =
  | "active"
  | "nearLimit"
  | "limitReached"
  | "invoiceOverdue"
  | "balanceDue"
  | "toApprove"
  | "suspended"
  | "closed";

/** One badge: closed, then suspended, then the money that is late or blocking, then a contract to approve. */
export function customerBadge(
  r: Pick<CustomerRecordSummary, "kind" | "status" | "suspended" | "finance">,
): CustomerBadge {
  if (r.status === "closed") return "closed";
  if (r.suspended) return "suspended";
  const state = r.finance?.credit_state;
  if (state === "overdue") return r.kind === "merchant" ? "invoiceOverdue" : "balanceDue";
  if (state === "limit_reached") return "limitReached";
  if (r.finance?.contract_to_approve) return "toApprove";
  return state === "near_limit" ? "nearLimit" : "active";
}

// ---- A11: suspend and reopen (BOR8) ---------------------------------------------------------------------------------------------

export type SuspensionStep = "suspend" | "reopen";

/** The button of the head: for the roles of "Modifier", and none on a closed record. */
export const suspensionStepOf = (
  r: Pick<CustomerRecord, "status" | "suspension">,
  role: BackofficeRole,
): SuspensionStep | null =>
  !canEditCustomers(role) || r.status === "closed" ? null : r.suspension ? "reopen" : "suspend";

// ---- A11: tabs ------------------------------------------------------------------------------------------------------------------

export type CustomerTab =
  | "commandes"
  | "recurrentes"
  | "factures"
  | "reclamations"
  | "adresses"
  | "conditions"
  | "reversements";

export function customerTabs(role: BackofficeRole, kind: CustomerKind): CustomerTab[] {
  const company = kind === "merchant";
  const tabs: CustomerTab[] = [];
  // CMD-11: the recurring orders follow the orders, under the same right.
  if (canReadCustomerOrders(role)) tabs.push("commandes", "recurrentes");
  if (canSeeInvoices(role)) tabs.push("factures");
  if (canReadClaims(role)) tabs.push("reclamations");
  tabs.push("adresses");
  if (company && canReadContracts(role)) tabs.push("conditions");
  if (company && canReadPayouts(role)) tabs.push("reversements");
  return tabs;
}

export function parseCustomerTab(
  value: string | null,
  role: BackofficeRole,
  kind: CustomerKind,
): CustomerTab {
  const tabs = customerTabs(role, kind);
  return tabs.find((t) => t === value) ?? tabs[0]!;
}

/** The queue views of the claims tab: "mine" and "due soon" belong to the queue screen. */
export const CUSTOMER_CLAIM_VIEWS = ["open", "resolved", "archived"] as const;
export type CustomerClaimView = (typeof CUSTOMER_CLAIM_VIEWS)[number];
/** What the address of A11 holds: the tab (`onglet`) and, on the claims and recurring tabs, its view (`vue`). */
export type CustomerAddress = { tab: CustomerTab; view: CustomerClaimView | RecurringViewName };

export function parseCustomerAddress(
  params: URLSearchParams,
  role: BackofficeRole,
  kind: CustomerKind,
): CustomerAddress {
  const tab = parseCustomerTab(params.get("onglet"), role, kind);
  const asked = params.get("vue");
  if (tab === "recurrentes")
    return { tab, view: RECURRING_VIEWS.find((v) => v === asked) ?? "all" };
  const view = tab === "reclamations" ? asked : null;
  return { tab, view: CUSTOMER_CLAIM_VIEWS.find((v) => v === view) ?? "open" };
}

export function customerAddressToSearch({ tab, view }: CustomerAddress): string {
  const params = new URLSearchParams({ onglet: tab });
  if (tab === "reclamations" && view !== "open") params.set("vue", view);
  if (tab === "recurrentes" && view !== "all" && view !== "open") params.set("vue", view);
  return params.toString();
}

// ---- The forms ------------------------------------------------------------------------------------------------------------------

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type NewCustomerForm = {
  kind: CustomerKind;
  name: string;
  contactName: string;
  phone: string;
  email: string;
  taxNumber: string;
  billingAddress: string;
  locale: Locale;
};
export type CustomerProblems = {
  name: boolean;
  contactName: boolean;
  phone: boolean;
  email: boolean;
  taxNumber: boolean;
};

export function createBodyOf(
  form: NewCustomerForm,
): { ok: true; body: CustomerRecordCreate } | { ok: false; problems: CustomerProblems } {
  const merchant = form.kind === "merchant";
  const name = form.name.trim();
  const contactName = form.contactName.trim();
  const email = form.email.trim();
  const phone = normalizePhone(form.phone);
  const taxNumber = form.taxNumber.trim();
  const problems = {
    name: name === "",
    contactName: merchant && contactName === "",
    phone: phone === null,
    email: email !== "" && !EMAIL.test(email),
    taxNumber: merchant && taxNumber !== "" && !isTaxNumber(taxNumber),
  };
  if (Object.values(problems).some(Boolean) || phone === null) return { ok: false, problems };
  const person = {
    kind: form.kind,
    name,
    phone,
    email: email || null,
    locale: form.locale,
  };
  // The tax number, the billing address and the contact are refused for a private customer: not even null. The generated type asks for the defaults.
  const body = (
    merchant
      ? {
          ...person,
          contact_name: contactName,
          tax_number: taxNumber || null,
          billing_address: form.billingAddress.trim() || null,
        }
      : person
  ) as CustomerRecordCreate;
  return { ok: true, body };
}

export type EditCustomerForm = Omit<NewCustomerForm, "kind" | "locale">;

/** The contact of a company is the `admin` whose phone the record gives. */
export const contactNameOf = (r: Pick<CustomerRecord, "contacts" | "phone">): string | null =>
  r.contacts.find((c) => c.role === "admin" && c.phone === r.phone)?.name ?? null;

export const editFormOf = (r: CustomerRecord): EditCustomerForm => ({
  name: r.name ?? "",
  contactName: contactNameOf(r) ?? "",
  phone: r.phone ? formatPhone(r.phone) || r.phone : "",
  email: r.email ?? "",
  taxNumber: r.tax_number ?? "",
  billingAddress: r.billing_address ?? "",
});

/** Only what changed; `patch` null is no call. A locked field is never sent, and a value the person never had may stay empty. */
export function patchOfRecord(
  record: CustomerRecord,
  form: EditCustomerForm,
): { ok: true; patch: CustomerRecordUpdate | null } | { ok: false; problems: CustomerProblems } {
  const was = editFormOf(record);
  const next = {
    name: form.name.trim(),
    contactName: form.contactName.trim(),
    phone: form.phone.trim(),
    email: form.email.trim(),
    taxNumber: form.taxNumber.trim(),
    billingAddress: form.billingAddress.trim(),
  };
  const merchant = record.kind === "merchant";
  const problems: CustomerProblems = {
    name: false,
    contactName: false,
    phone: false,
    email: false,
    taxNumber: false,
  };
  const patch: CustomerRecordUpdate = {};
  if (next.name !== was.name) {
    if (next.name === "") problems.name = true;
    else patch.name = next.name;
  }
  if (!record.contact_locked) {
    if (merchant && next.contactName !== was.contactName) {
      if (next.contactName === "") problems.contactName = true;
      else patch.contact_name = next.contactName;
    }
    if (next.phone !== was.phone) {
      const phone = normalizePhone(next.phone);
      if (phone === null) problems.phone = true;
      else if (phone !== record.phone) patch.phone = phone;
    }
  }
  if (!record.email_locked && next.email !== was.email) {
    if (next.email !== "" && !EMAIL.test(next.email)) problems.email = true;
    else patch.email = next.email || null;
  }
  // An older tax number stays valid: only a changed one is judged.
  if (merchant && next.taxNumber !== was.taxNumber.trim()) {
    if (next.taxNumber !== "" && !isTaxNumber(next.taxNumber)) problems.taxNumber = true;
    else patch.tax_number = next.taxNumber || null;
  }
  if (merchant && next.billingAddress !== was.billingAddress.trim())
    patch.billing_address = next.billingAddress || null;
  if (Object.values(problems).some(Boolean)) return { ok: false, problems };
  return { ok: true, patch: Object.keys(patch).length > 0 ? patch : null };
}

// ---- Refusals -------------------------------------------------------------------------------------------------------------------

const REASONS = [
  "phoneTaken",
  "emailTaken",
  "accountActive",
  "closed",
  "noContact",
  "alreadySuspended",
  "notSuspended",
  "activeOrder",
  "amountDue",
  "openClaim",
  "stillMember",
] as const;
/** A key of `backoffice.customers.errors`. */
export type CustomerRefusal =
  (typeof REASONS)[number] | "forbidden" | "notFound" | "busy" | "invalid";
export type CustomerStep<T> = StepAnswerOf<T, CustomerRefusal>;

export function customerRefusalOf(status: number, body: unknown): CustomerRefusal | null {
  const error = (body as { error?: { fields?: { reason?: string }[] } } | undefined)?.error;
  const reasons = (error?.fields ?? []).map((f) => f.reason);
  if (status >= 500) return null;
  const named = REASONS.find((r) => reasons.includes(r));
  if (named) return named;
  if (status === 403) return "forbidden";
  if (status === 404) return "notFound";
  if (status === 409) return "busy";
  return status === 400 || status === 422 ? "invalid" : null;
}

/** The record changed under the dialog of BOR8: it is read again. */
export const suspensionMoved = (refusal: CustomerRefusal): boolean =>
  refusal === "alreadySuspended" || refusal === "notSuspended" || refusal === "closed";

/** QH2: closed meanwhile, or a member again: the dialog of the former member has nothing left to do. */
export const formerMemberMoved = (refusal: CustomerRefusal): boolean =>
  refusal === "closed" || refusal === "stillMember";

// ---- Reads and steps --------------------------------------------------------------------------------------------------------------

export type CustomerListAnswer =
  | {
      status: "ok";
      items: CustomerRecordSummary[];
      nextCursor: string | null;
      /** On the first page only, for the roles that see money. */
      counts: CustomerRecordCounts | null;
    }
  | { status: "rejected" }
  | Failure;

export async function fetchCustomerRecords(
  client: ApiClient,
  query: CustomerQuery,
  cursor?: string,
): Promise<CustomerListAnswer> {
  try {
    const { data, response } = await client.GET("/v1/customer-records", {
      params: { query: cursor ? { ...query, cursor } : query },
    });
    if (response.ok && data)
      return { status: "ok", items: data.items, nextCursor: data.next_cursor, counts: data.counts };
    if (response.status === 400) return { status: "rejected" };
    return { status: failureOf(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

export const fetchCustomerRecord = (
  client: ApiClient,
  id: string,
): Promise<OneAnswer<CustomerRecord>> =>
  readOne(() => client.GET("/v1/customer-records/{id}", { params: { path: { id } } }));

export const createCustomerRecord = (
  client: ApiClient,
  body: CustomerRecordCreate,
): Promise<CustomerStep<CustomerRecord>> =>
  sendStep(() => client.POST("/v1/customer-records", { body }), customerRefusalOf);

export const updateCustomerRecord = (
  client: ApiClient,
  id: string,
  body: CustomerRecordUpdate,
): Promise<CustomerStep<CustomerRecord>> =>
  sendStep(
    () => client.PATCH("/v1/customer-records/{id}", { params: { path: { id } }, body }),
    customerRefusalOf,
  );

export const suspendCustomer = (
  client: ApiClient,
  id: string,
  reason: string,
): Promise<CustomerStep<CustomerRecord>> =>
  sendStep(
    () =>
      client.POST("/v1/customer-records/{id}/suspend", {
        params: { path: { id } },
        body: { reason },
      }),
    customerRefusalOf,
  );

export const reopenCustomer = (
  client: ApiClient,
  id: string,
  reason: string,
): Promise<CustomerStep<CustomerRecord>> =>
  sendStep(
    () =>
      client.POST("/v1/customer-records/{id}/reopen", {
        params: { path: { id } },
        body: { reason },
      }),
    customerRefusalOf,
  );

/** QH2 (R105), Admin only: erases the identity of a person removed from the company, for good. No Idempotency-Key: a second send answers `closed`. */
export const closeFormerMember = (
  client: ApiClient,
  id: string,
  accountId: string,
): Promise<CustomerStep<CustomerRecord>> =>
  sendStep(
    () =>
      client.POST("/v1/customer-records/{id}/former-members/{account_id}/close", {
        params: { path: { id, account_id: accountId } },
      }),
    customerRefusalOf,
  );
