import { describe, expect, it, vi } from "vitest";
import { createApiClient } from "./api";
import {
  viewsFor,
  canEditCustomers,
  contactNameOf,
  createBodyOf,
  customerBadge,
  customerAddressToSearch,
  customerFiltersToSearch,
  customerQuery,
  customerRefusalOf,
  customerTabs,
  customerType,
  editFormOf,
  fetchCustomerRecords,
  parseCustomerAddress,
  parseCustomerFilters,
  parseCustomerTab,
  patchOfRecord,
  reopenCustomer,
  returnShare,
  suspendCustomer,
  suspensionMoved,
  suspensionStepOf,
  type CustomerRecord,
  closeFormerMember,
  formerMemberMoved,
  type CustomerRecordSummary,
} from "./customers";

const filters = (search: string, role: "operations" | "agent" = "operations") =>
  parseCustomerFilters(new URLSearchParams(search), role);

describe("DR12 filters of A10", () => {
  it("reads the chip and the search from the address", () => {
    expect(filters("vue=overdue&q=%20Rim%20")).toEqual({ view: "overdue", q: "Rim" });
    expect(filters("vue=nothing")).toEqual({ view: "all", q: "" });
    expect(filters(`q=${"a".repeat(120)}`).q).toHaveLength(100);
  });
  it("falls back to all for a money chip the role does not have", () => {
    expect(filters("vue=overdue", "agent").view).toBe("all");
    expect(filters("vue=to_approve", "agent").view).toBe("all");
    expect(filters("vue=individual", "agent").view).toBe("individual");
  });
  it.each(["operations", "agent", "customer_service", "accountant"] as const)(
    "has the chip `suspended`, last, for %s",
    (role) => {
      expect(viewsFor(role).at(-1)).toBe("suspended");
      expect(parseCustomerFilters(new URLSearchParams("vue=suspended"), role).view).toBe(
        "suspended",
      );
      expect(customerQuery({ view: "suspended", q: "" })).toEqual({ view: "suspended" });
    },
  );
  it("writes the address and the API query", () => {
    expect(customerFiltersToSearch({ view: "all", q: "" })).toBe("");
    expect(customerFiltersToSearch({ view: "merchant", q: "Rim B" })).toBe("vue=merchant&q=Rim+B");
    expect(customerQuery({ view: "all", q: "" })).toEqual({});
    expect(customerQuery({ view: "individual", q: "Amel" })).toEqual({
      view: "individual",
      q: "Amel",
    });
  });
  it("sends the text as typed: 8 digits can be a phone or the start of a tax number", () => {
    expect(customerQuery({ view: "all", q: "20 123 456" }).q).toBe("20 123 456");
    expect(customerQuery({ view: "all", q: "1234567/A" }).q).toBe("1234567/A");
  });
});

const summary = (
  over: Partial<CustomerRecordSummary> = {},
  finance: Partial<NonNullable<CustomerRecordSummary["finance"]>> | null = {},
): CustomerRecordSummary => ({
  id: "c1",
  kind: "merchant",
  name: "Maison Rim",
  status: "active",
  suspended: false,
  orders_30d: 0,
  returned_30d: 0,
  finance: finance && {
    has_contract: false,
    contract_to_approve: false,
    outstanding_millimes: 0,
    credit_limit_millimes: null,
    credit_state: "ok",
    ...finance,
  },
  ...over,
});

describe("DR12 rows of A10", () => {
  it("gives the returns as a whole share, none without orders", () => {
    expect(returnShare(0, 0)).toBeNull();
    expect(returnShare(96, 17)).toBe(18);
  });
  it("names the type", () => {
    expect(customerType(summary({}, { has_contract: true }))).toBe("merchantContract");
    expect(customerType(summary({}, null))).toBe("merchant");
    expect(customerType(summary({ kind: "individual" }))).toBe("individual");
  });
  it("picks one status badge", () => {
    expect(customerBadge(summary())).toBe("active");
    expect(customerBadge(summary({}, { credit_state: "near_limit" }))).toBe("nearLimit");
    expect(customerBadge(summary({}, { credit_state: "limit_reached" }))).toBe("limitReached");
    expect(customerBadge(summary({}, { credit_state: "overdue" }))).toBe("invoiceOverdue");
    expect(customerBadge(summary({ kind: "individual" }, { credit_state: "overdue" }))).toBe(
      "balanceDue",
    );
    expect(customerBadge(summary({}, { contract_to_approve: true }))).toBe("toApprove");
    expect(customerBadge(summary({}, { contract_to_approve: true, credit_state: "overdue" }))).toBe(
      "invoiceOverdue",
    );
    expect(customerBadge(summary({ status: "closed" }))).toBe("closed");
    // BOR8: suspended comes right after closed, before any money.
    expect(customerBadge(summary({ suspended: true }, { credit_state: "overdue" }))).toBe(
      "suspended",
    );
    expect(customerBadge(summary({ suspended: true, status: "closed" }))).toBe("closed");
    // Agent and Service client have no money: the record is only open or closed.
    expect(customerBadge(summary({}, null))).toBe("active");
  });
});

describe("BO-10 DR03 DR12 DR14 DR21 DR25 DR30 tabs of A11", () => {
  it("gives each role the tabs it may read, in the order of the mockup", () => {
    expect(customerTabs("operations", "merchant")).toEqual([
      "commandes",
      "recurrentes",
      "factures",
      "reclamations",
      "adresses",
      "conditions",
      "reversements",
    ]);
    expect(customerTabs("admin", "individual")).toEqual([
      "commandes",
      "recurrentes",
      "factures",
      "reclamations",
      "adresses",
    ]);
    expect(customerTabs("customer_service", "individual")).toEqual([
      "commandes",
      "recurrentes",
      "factures",
      "reclamations",
      "adresses",
    ]);
    // No DR25: an agent sees no invoice.
    expect(customerTabs("agent", "merchant")).toEqual([
      "commandes",
      "recurrentes",
      "reclamations",
      "adresses",
    ]);
    expect(customerTabs("management", "merchant")).toEqual([
      "factures",
      "reclamations",
      "adresses",
      "conditions",
      "reversements",
    ]);
    expect(customerTabs("accountant", "individual")).toEqual([
      "factures",
      "reclamations",
      "adresses",
    ]);
  });
  it("opens the asked tab, else the first one", () => {
    expect(parseCustomerTab("conditions", "operations", "merchant")).toBe("conditions");
    expect(parseCustomerTab("conditions", "agent", "merchant")).toBe("commandes");
    expect(parseCustomerTab("factures", "agent", "merchant")).toBe("commandes");
    expect(parseCustomerTab(null, "accountant", "merchant")).toBe("factures");
  });
  const address2 = (search: string) =>
    parseCustomerAddress(new URLSearchParams(search), "agent", "individual");
  it("CMD-11: reads and writes the view of the recurring orders tab", () => {
    expect(address2("onglet=recurrentes")).toEqual({ tab: "recurrentes", view: "all" });
    expect(address2("onglet=recurrentes&vue=waiting").view).toBe("waiting");
    expect(address2("onglet=recurrentes&vue=resolved").view).toBe("all");
    expect(customerAddressToSearch({ tab: "recurrentes", view: "stopped" })).toBe(
      "onglet=recurrentes&vue=stopped",
    );
    expect(customerAddressToSearch({ tab: "recurrentes", view: "all" })).toBe("onglet=recurrentes");
    expect(customerAddressToSearch({ tab: "recurrentes", view: "open" })).toBe(
      "onglet=recurrentes",
    );
  });
  const address = (search: string, role: "operations" | "agent" = "operations") =>
    parseCustomerAddress(new URLSearchParams(search), role, "merchant");
  it("reads the tab and the claims view from the address", () => {
    expect(address("")).toEqual({ tab: "commandes", view: "open" });
    expect(address("onglet=reclamations")).toEqual({ tab: "reclamations", view: "open" });
    expect(address("onglet=reclamations&vue=archived")).toEqual({
      tab: "reclamations",
      view: "archived",
    });
    // Only the views of this tab, and only on it.
    expect(address("onglet=reclamations&vue=mine").view).toBe("open");
    expect(address("onglet=factures&vue=resolved")).toEqual({ tab: "factures", view: "open" });
    expect(address("onglet=factures&vue=resolved", "agent")).toEqual({
      tab: "commandes",
      view: "open",
    });
  });
  it("writes the tab, and the view only when it is not the default of the claims", () => {
    expect(customerAddressToSearch({ tab: "factures", view: "open" })).toBe("onglet=factures");
    expect(customerAddressToSearch({ tab: "reclamations", view: "open" })).toBe(
      "onglet=reclamations",
    );
    expect(customerAddressToSearch({ tab: "reclamations", view: "resolved" })).toBe(
      "onglet=reclamations&vue=resolved",
    );
    expect(customerAddressToSearch({ tab: "adresses", view: "resolved" })).toBe("onglet=adresses");
  });
  it("DR13: Agent, Opérations and Admin edit", () => {
    expect(
      (["agent", "operations", "admin", "management", "accountant"] as const).map(canEditCustomers),
    ).toEqual([true, true, true, false, false]);
  });
});

const newForm = {
  kind: "merchant" as const,
  name: " Maison Rim ",
  contactName: " Rim A. ",
  phone: "20 123 456",
  email: "",
  taxNumber: "",
  billingAddress: "",
  locale: "ar" as const,
};

describe("DR13 the new customer form", () => {
  it("sends a merchant with E.164 and no empty field", () => {
    expect(createBodyOf(newForm)).toEqual({
      ok: true,
      body: {
        kind: "merchant",
        name: "Maison Rim",
        contact_name: "Rim A.",
        phone: "+21620123456",
        email: null,
        tax_number: null,
        billing_address: null,
        locale: "ar",
      },
    });
  });
  it("never sends the merchant fields for a private customer", () => {
    const made = createBodyOf({
      ...newForm,
      kind: "individual",
      email: " a@x.tn ",
      taxNumber: "x",
      billingAddress: "9 rue X",
    });
    expect(made).toEqual({
      ok: true,
      body: {
        kind: "individual",
        name: "Maison Rim",
        phone: "+21620123456",
        email: "a@x.tn",
        locale: "ar",
      },
    });
  });
  it("names each problem", () => {
    expect(
      createBodyOf({ ...newForm, name: " ", contactName: "", phone: "12", email: "a@" }),
    ).toEqual({
      ok: false,
      problems: {
        name: true,
        contactName: true,
        phone: true,
        email: true,
        taxNumber: false,
      },
    });
  });
  it("PRO-01 FIN-01: sends the tax number and the billing address trimmed", () => {
    const made = createBodyOf({
      ...newForm,
      taxNumber: " 1234567/A ",
      billingAddress: " 9 rue de Rome, Tunis ",
    });
    expect(made).toMatchObject({
      ok: true,
      body: { tax_number: "1234567/A", billing_address: "9 rue de Rome, Tunis" },
    });
  });
  it("PRO-01: refuses a tax number without a digit or with other characters", () => {
    for (const taxNumber of ["ABC", "12_34", "١٢٣"])
      expect(createBodyOf({ ...newForm, taxNumber })).toMatchObject({
        ok: false,
        problems: { taxNumber: true },
      });
  });
});

const record = (over: Partial<CustomerRecord> = {}): CustomerRecord => ({
  suspension: null,
  id: "c1",
  kind: "merchant",
  name: "Maison Rim",
  status: "active",
  created_at: "2026-09-03T08:00:00Z",
  phone: "+21620123456",
  phone_verified: false,
  email: "rim@example.tn",
  contact_locked: false,
  email_locked: false,
  offers: null,
  tax_number: "7654321/B",
  billing_address: "9 rue de Rome, Tunis",
  orders_30d: 0,
  returned_30d: 0,
  revenue_30d_millimes: null,
  finance: null,
  former_members: [],
  contacts: [
    {
      account_id: "a2",
      name: "Sami K.",
      phone: "+21620999999",
      email: null,
      role: "user",
      offers: { agreed: false, changed_at: null, source: null },
    },
    {
      account_id: "a1",
      name: "Rim A.",
      phone: "+21620123456",
      email: "rim@example.tn",
      role: "admin",
      offers: { agreed: true, changed_at: "2026-09-03T08:00:00Z", source: "profile" },
    },
  ],
  addresses: [],
  ...over,
});

describe("DR13 only the changed fields", () => {
  it("fills the form with the contact of the phone", () => {
    expect(contactNameOf(record())).toBe("Rim A.");
    expect(editFormOf(record())).toEqual({
      name: "Maison Rim",
      contactName: "Rim A.",
      phone: "+216 20 123 456",
      email: "rim@example.tn",
      taxNumber: "7654321/B",
      billingAddress: "9 rue de Rome, Tunis",
    });
  });
  it("is no call when nothing changed, whatever the spacing", () => {
    const form = { ...editFormOf(record()), name: " Maison Rim ", phone: "20123456" };
    expect(patchOfRecord(record(), form)).toEqual({ ok: true, patch: null });
  });
  it("sends what changed, an emptied e-mail or tax number as null", () => {
    const form = { ...editFormOf(record()), phone: "22 333 444", email: "", taxNumber: " " };
    expect(patchOfRecord(record(), form)).toEqual({
      ok: true,
      patch: { phone: "+21622333444", email: null, tax_number: null },
    });
  });
  it("refuses an emptied name or phone and a bad e-mail", () => {
    const form = { ...editFormOf(record()), name: "", contactName: "", phone: "", email: "x" };
    expect(patchOfRecord(record(), form)).toEqual({
      ok: false,
      problems: {
        name: true,
        contactName: true,
        phone: true,
        email: true,
        taxNumber: false,
      },
    });
  });
  it("FIN-01: sends the billing address alone, an emptied one as null", () => {
    const form = { ...editFormOf(record()), billingAddress: " 2 rue du Lac " };
    expect(patchOfRecord(record(), form)).toEqual({
      ok: true,
      patch: { billing_address: "2 rue du Lac" },
    });
    expect(patchOfRecord(record(), { ...form, billingAddress: " " })).toEqual({
      ok: true,
      patch: { billing_address: null },
    });
  });
  it("PRO-01: judges the tax number only when it was changed", () => {
    const old = record({ tax_number: " ancien " });
    expect(patchOfRecord(old, { ...editFormOf(old), name: "Maison Rim 2" })).toEqual({
      ok: true,
      patch: { name: "Maison Rim 2" },
    });
    expect(patchOfRecord(old, { ...editFormOf(old), taxNumber: "nouveau" })).toMatchObject({
      ok: false,
      problems: { taxNumber: true },
    });
  });
  it("FIN-01: never sends a billing address or a tax number for a private customer", () => {
    const person = record({ kind: "individual", tax_number: null, billing_address: null });
    const form = { ...editFormOf(person), taxNumber: "x", billingAddress: "9 rue X" };
    expect(patchOfRecord(person, form)).toEqual({ ok: true, patch: null });
  });
  it("leaves alone a value the person never had, and the locked fields", () => {
    const bare = record({
      kind: "individual",
      name: null,
      email: null,
      tax_number: null,
      billing_address: null,
    });
    expect(patchOfRecord(bare, editFormOf(bare))).toEqual({ ok: true, patch: null });
    const locked = record({ contact_locked: true, email_locked: true });
    const form = { ...editFormOf(locked), contactName: "X", phone: "1", email: "y" };
    expect(patchOfRecord(locked, form)).toEqual({ ok: true, patch: null });
  });
});

describe("DR13 refusals", () => {
  const body = (code: string, reason?: string) => ({
    error: { code, message: "server text", fields: reason ? [{ name: "phone", reason }] : [] },
  });
  it("names them from the status and the reason", () => {
    expect(customerRefusalOf(422, body("RULE_REFUSED", "phoneTaken"))).toBe("phoneTaken");
    expect(customerRefusalOf(422, body("RULE_REFUSED", "emailTaken"))).toBe("emailTaken");
    expect(customerRefusalOf(409, body("STATE_CONFLICT", "accountActive"))).toBe("accountActive");
    expect(customerRefusalOf(409, body("STATE_CONFLICT", "closed"))).toBe("closed");
    expect(customerRefusalOf(409, body("STATE_CONFLICT", "noContact"))).toBe("noContact");
    expect(customerRefusalOf(409, body("STATE_CONFLICT"))).toBe("busy");
    expect(customerRefusalOf(403, body("ACCESS_DENIED"))).toBe("forbidden");
    expect(customerRefusalOf(404, body("NOT_FOUND"))).toBe("notFound");
    expect(customerRefusalOf(400, body("VALIDATION_FAILED"))).toBe("invalid");
    expect(customerRefusalOf(500, body("INTERNAL_ERROR"))).toBeNull();
  });
});

describe("QH2 R105 closing a former member's account", () => {
  const call = async (status: number, body: unknown) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(body, { status }));
    const client = createApiClient({ baseUrl: "http://api.test", fetch });
    return { answer: await closeFormerMember(client, "c1", "a9"), fetch };
  };
  const refusal = (reason: string) => ({
    error: { code: "STATE_CONFLICT", message: "x", fields: [{ name: "f", reason }] },
  });
  it("posts to the path of the person, with no body", async () => {
    const { answer, fetch } = await call(200, record());
    expect(answer.status).toBe("ok");
    const request = fetch.mock.calls[0]![0] as Request;
    expect(request.method).toBe("POST");
    expect(new URL(request.url).pathname).toBe("/v1/customer-records/c1/former-members/a9/close");
    expect(await request.text()).toBe("");
  });
  it("names what blocks and what has moved", async () => {
    for (const reason of ["activeOrder", "amountDue", "openClaim", "closed", "stillMember"])
      expect((await call(409, refusal(reason))).answer).toEqual({
        status: "refused",
        refusal: reason,
      });
  });
  it("rereads only when the account is closed or a member again", () => {
    expect(["closed", "stillMember"].map((r) => formerMemberMoved(r as never))).toEqual([
      true,
      true,
    ]);
    expect(
      ["activeOrder", "amountDue", "openClaim", "busy"].map((r) => formerMemberMoved(r as never)),
    ).toEqual([false, false, false, false]);
  });
});

describe("DR12 the list read", () => {
  it("keeps the counts of the first page", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ items: [], counts: { overdue: 3, to_approve: 2 }, next_cursor: null }),
    );
    const client = createApiClient({ baseUrl: "http://api.test", fetch });
    expect(await fetchCustomerRecords(client, { view: "merchant" })).toEqual({
      status: "ok",
      items: [],
      nextCursor: null,
      counts: { overdue: 3, to_approve: 2 },
    });
  });
});

describe("BO-10 DR13 suspend and reopen (BOR8)", () => {
  const record = (over: Partial<CustomerRecord>) =>
    ({ status: "active", suspension: null, ...over }) as CustomerRecord;
  const suspended = record({
    suspension: { reason: "Impayés", suspended_at: "2026-12-20T09:00:00Z" },
  });

  it("offers the step to Agent, Opérations and Admin, never on a closed record", () => {
    for (const role of ["agent", "operations", "admin"] as const) {
      expect(suspensionStepOf(record({}), role)).toBe("suspend");
      expect(suspensionStepOf(suspended, role)).toBe("reopen");
      expect(suspensionStepOf(record({ status: "closed" }), role)).toBeNull();
    }
    for (const role of ["management", "customer_service", "accountant", "cashier"] as const) {
      expect(suspensionStepOf(record({}), role)).toBeNull();
      expect(suspensionStepOf(suspended, role)).toBeNull();
    }
  });

  it("sends the reason to each route", async () => {
    const seen: [string, unknown][] = [];
    const client = createApiClient({
      baseUrl: "http://api.test",
      fetch: async (request: Request) => {
        seen.push([new URL(request.url).pathname, await request.json()]);
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    await suspendCustomer(client, "c1", "Impayés");
    await reopenCustomer(client, "c1", "Réglé");
    expect(seen).toEqual([
      ["/v1/customer-records/c1/suspend", { reason: "Impayés" }],
      ["/v1/customer-records/c1/reopen", { reason: "Réglé" }],
    ]);
  });

  it("knows the refusals that mean the record moved under the dialog", () => {
    const refusal = (reason: string) =>
      customerRefusalOf(409, { error: { fields: [{ name: "id", reason }] } });
    for (const reason of ["alreadySuspended", "notSuspended", "closed"] as const) {
      expect(refusal(reason)).toBe(reason);
      expect(suspensionMoved(reason)).toBe(true);
    }
    expect(suspensionMoved("busy")).toBe(false);
    expect(suspensionMoved("forbidden")).toBe(false);
  });
});
