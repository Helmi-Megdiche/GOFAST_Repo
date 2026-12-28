import { describe, expect, it } from "vitest";
import {
  documentFiltersToSearch,
  documentQuery,
  iconOfDocument,
  chipsFor,
  linkPath,
  linkSetOf,
  matchKinds,
  parseDocumentFilters,
  removeRefusalOf,
  uploadTextKeyOf,
  retentionOf,
  uploadDocumentRefusalOf,
  uploadFieldOf,
  keepsDocumentKey,
  badExpiry,
  createDocumentKeys,
  openLibraryDocument,
} from "./documents";
import type { ShellRole } from "./nav";

// GES-02 A28 XA5 (DR31): the pure rules of the documents screen. Today is always passed in.

describe("chips: only those that hold a kind the role reads", () => {
  it("admin reads every kind, so every chip", () => {
    expect(chipsFor("admin")).toEqual([
      "all",
      "factures",
      "preuves",
      "contrats",
      "vehicules",
      "justificatifs",
      "reclamations",
      "reversements",
      "autres",
    ]);
  });
  it("DR36 hr reads HR and driver documents only", () => {
    expect(chipsFor("hr")).toEqual(["all", "rh", "autres"]);
  });
  it("agent reads proofs, order and customer documents", () => {
    expect(chipsFor("agent")).toEqual(["all", "preuves", "reclamations", "autres"]);
  });
  it("the accountant reads invoices and contracts, not proofs or vehicles", () => {
    expect(chipsFor("accountant")).toEqual([
      "all",
      "factures",
      "contrats",
      "justificatifs",
      "reclamations",
      "reversements",
      "autres",
    ]);
  });
});

describe("the address", () => {
  it("keeps the chip and the trimmed text, and drops a chip the role does not have", () => {
    const read = (s: string) => parseDocumentFilters(new URLSearchParams(s), "hr");
    expect(read("vue=autres&q=%20rim%20")).toEqual({ view: "autres", q: "rim" });
    expect(read("vue=factures")).toEqual({ view: "all", q: "" });
    expect(
      parseDocumentFilters(new URLSearchParams(`q=${"a".repeat(120)}`), "admin").q,
    ).toHaveLength(100);
    expect(documentFiltersToSearch({ view: "all", q: "" })).toBe("");
    expect(documentFiltersToSearch({ view: "contrats", q: "rim" })).toBe("vue=contrats&q=rim");
  });
});

const LABELS = {
  invoice: "Facture",
  credit_note: "Avoir",
  delivery_proof: "Preuve de livraison",
  order_document: "Document de commande",
  customer_document: "Document client",
  contract: "Contrat client",
  driver_document: "Document livreur",
  vehicle_document: "Document véhicule",
  expense_receipt: "Justificatif de dépense",
  staff_document: "Document RH",
  purchase_document: "Pièce d'achat",
  claim_file: "Pièce jointe de réclamation",
  payment_proof: "Preuve de paiement",
  cod_statement: "Relevé COD",
} as const;
const label = (kind: keyof typeof LABELS) => LABELS[kind];

describe("match_kind: the typed text against the kind labels, accents and case ignored", () => {
  it("finds a kind through its label, among the kinds the role reads", () => {
    expect(matchKinds("VEHICULE", "admin", label)).toEqual(["vehicle_document"]);
    expect(matchKinds("véhic", "admin", label)).toEqual(["vehicle_document"]);
    expect(matchKinds("client", "admin", label)).toEqual(["customer_document", "contract"]);
    expect(matchKinds("facture", "hr", label)).toEqual([]);
  });
  it("ignores Arabic vowel marks and hamza seats", () => {
    expect(matchKinds("إثبات", "admin", () => "اثبات التسليم")).not.toEqual([]);
  });
  it("sends the chip's kinds and the matches with the text", () => {
    expect(documentQuery({ view: "all", q: "" }, "admin", label)).toEqual({});
    expect(documentQuery({ view: "factures", q: "avoir" }, "admin", label)).toEqual({
      kind: ["invoice", "credit_note"],
      q: "avoir",
      match_kind: ["credit_note"],
    });
    expect(documentQuery({ view: "autres", q: "zzz" }, "hr", label)).toEqual({
      kind: ["driver_document"],
      q: "zzz",
    });
  });
});

describe("Conservation", () => {
  const doc = (over: {
    kind?: "contract" | "invoice" | "claim_file";
    expires_on?: string | null;
    keep_months?: number | null;
  }) => ({ kind: "invoice" as const, expires_on: null, keep_months: null, ...over });
  const today = "2026-12-23";

  it("an expiry date comes first, with a warning from 30 days before", () => {
    const at = (expires_on: string) => retentionOf(doc({ expires_on, keep_months: 120 }), today);
    expect(at("2026-12-30")).toEqual({ kind: "expiresIn", days: 7, soon: true });
    expect(at("2027-01-22")).toEqual({ kind: "expiresIn", days: 30, soon: true });
    expect(at("2027-01-23")).toEqual({ kind: "expiresIn", days: 31, soon: false });
    expect(at("2026-12-23")).toEqual({ kind: "today" });
    expect(at("2026-12-22")).toEqual({ kind: "expired", date: "2026-12-22" });
  });
  it("then the period: whole years, else months", () => {
    expect(retentionOf(doc({ keep_months: 120 }), today)).toEqual({ kind: "years", count: 10 });
    expect(retentionOf(doc({ keep_months: 12 }), today)).toEqual({ kind: "years", count: 1 });
    expect(retentionOf(doc({ keep_months: 18 }), today)).toEqual({ kind: "months", count: 18 });
  });
  it("then not decided; a contract without a date runs for the contract", () => {
    expect(retentionOf(doc({}), today)).toEqual({ kind: "unset" });
    expect(retentionOf(doc({ kind: "contract" }), today)).toEqual({ kind: "contract" });
  });
  it("GES-02 a claim file without a period is kept as long as its claim", () => {
    expect(retentionOf(doc({ kind: "claim_file" }), today)).toEqual({ kind: "claim" });
  });
});

describe("Lié à: a link only where the role may open the page", () => {
  it("goes to the order, the customer or the driver", () => {
    expect(linkPath("admin", { type: "order", id: "o1" })).toBe("/commandes/o1");
    expect(linkPath("admin", { type: "customer", id: "c1" })).toBe("/clients/c1");
    expect(linkPath("admin", { type: "driver", id: "d1" })).toBe("/livreurs/d1");
  });
  it("is plain text otherwise", () => {
    expect(linkPath("accountant", { type: "order", id: "o1" })).toBeNull();
    expect(linkPath("customer_service", { type: "driver", id: "d1" })).toBeNull();
    for (const type of ["order", "customer", "driver"] as const)
      expect(linkPath("hr", { type, id: "x" })).toBeNull();
  });
});

describe("GES-03: the documents of one vehicle", () => {
  const id = "8b1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0c01";
  it("GES-03 reads `vehicule` from the address for a role that reads vehicle documents, and asks the API for that link", () => {
    const filters = parseDocumentFilters(
      new URLSearchParams(`vue=vehicules&vehicule=${id}`),
      "logistics",
    );
    expect(filters).toEqual({ view: "vehicules", q: "", vehicle: id });
    expect(documentFiltersToSearch(filters)).toBe(`vue=vehicules&vehicule=${id}`);
    expect(documentQuery(filters, "logistics", (k) => k)).toEqual({
      kind: ["vehicle_document"],
      link_type: "vehicle",
      link_id: id,
    });
  });
  it("GES-03 ignores an id that is not one, and a role that reads no vehicle document", () => {
    for (const [search, role] of [
      ["vehicule=123", "admin"],
      [`vehicule=${id}`, "hr"],
    ] as const)
      expect(parseDocumentFilters(new URLSearchParams(search), role)).toEqual({
        view: "all",
        q: "",
      });
  });
  it("GES-03 DR19 Lié à opens the vehicle for the roles that read the fleet", () => {
    expect(linkPath("admin", { type: "vehicle", id })).toBe(`/flotte/${id}`);
    expect(linkPath("management", { type: "vehicle", id })).toBe(`/flotte/${id}`);
    expect(linkPath("accountant", { type: "vehicle", id })).toBeNull();
    expect(linkPath("hr", { type: "vehicle", id })).toBeNull();
  });
});

describe("the dialog", () => {
  it("a chosen link stays only while the link type and the allowed set are the same (RV-05)", () => {
    // GES-03: a vehicle document belongs to a vehicle, no longer to a driver.
    expect(linkSetOf("driver_document")).not.toBe(linkSetOf("vehicle_document"));
    expect(linkSetOf("vehicle_document")).toBe("vehicle");
    expect(linkSetOf("contract")).not.toBe(linkSetOf("customer_document"));
    expect(linkSetOf("order_document")).not.toBe(linkSetOf("customer_document"));
  });
  it("names each refusal and its field", () => {
    const body = (name: string, reason: string) => ({ error: { fields: [{ name, reason }] } });
    expect(uploadDocumentRefusalOf(422, body("file", "infected"))).toBe("infected");
    expect(uploadDocumentRefusalOf(400, body("file", "badType"))).toBe("badType");
    expect(uploadDocumentRefusalOf(400, body("file", "tooLarge"))).toBe("tooLarge");
    expect(uploadDocumentRefusalOf(422, body("link_id", "linkNotFound"))).toBe("linkNotFound");
    expect(uploadDocumentRefusalOf(400, body("expires_on", "invalid"))).toBe("badDate");
    expect(uploadDocumentRefusalOf(403, {})).toBe("forbidden");
    expect(uploadDocumentRefusalOf(429, {})).toBe("rateLimited");
    expect(uploadDocumentRefusalOf(409, { error: { code: "KEY_REUSED" } })).toBe("keyReused");
    expect(uploadDocumentRefusalOf(409, {})).toBe("busy");
    expect(uploadDocumentRefusalOf(500, {})).toBeNull();
    expect(uploadFieldOf("infected")).toBe("file");
    expect(uploadFieldOf("linkNotFound")).toBe("link");
    expect(uploadFieldOf("badDate")).toBe("expiry");
    expect(uploadFieldOf("forbidden")).toBeNull();
  });
  it.each([
    ["scanUnavailable", "scanDown"],
    ["storeUnavailable", "storeDown"],
    ["storageFull", "storageFull"],
    [undefined, "serviceDown"],
  ] as const)("T59 GES-02: a 503 with reason %s is %s and keeps the key", (reason, said) => {
    const answer = reason ? { error: { fields: [{ name: "file", reason }] } } : "";
    expect(uploadDocumentRefusalOf(503, answer)).toBe(said);
    expect(keepsDocumentKey(said)).toBe(true);
    expect(uploadFieldOf(said)).toBeNull();
  });
  it("keeps the key while nothing is decided (R202)", () => {
    for (const r of ["unavailable", "busy", "rateLimited", "scanDown", "forbidden"] as const)
      expect(keepsDocumentKey(r), r).toBe(true);
    for (const r of ["infected", "badType", "linkNotFound", "keyReused"] as const)
      expect(keepsDocumentKey(r), r).toBe(false);
  });
  it("names a removal refusal", () => {
    expect(removeRefusalOf(403)).toBe("forbidden");
    expect(removeRefusalOf(404)).toBe("gone");
    expect(removeRefusalOf(409)).toBe("monthClosed");
    expect(removeRefusalOf(500)).toBeNull();
  });
  it("shows an icon by kind", () => {
    expect(iconOfDocument("delivery_proof")).toBe("cam");
    expect(iconOfDocument("vehicle_document")).toBe("shield");
    expect(iconOfDocument("contract")).toBe("doc");
    expect(iconOfDocument("invoice")).toBe("file");
  });
});

describe("A28 review round 1", () => {
  it("a key is kept for every content until that attempt ends", () => {
    let n = 0;
    const keys = createDocumentKeys(() => `k${++n}`);
    expect([keys.forAttempt("a"), keys.forAttempt("b"), keys.forAttempt("a")]).toEqual([
      "k1",
      "k2",
      "k1",
    ]);
    keys.done("b");
    expect([keys.forAttempt("a"), keys.forAttempt("b")]).toEqual(["k1", "k3"]);
  });

  it("an expiry date typed in part or with a year of five digits is not sent", () => {
    expect(badExpiry("", false)).toBe(false);
    expect(badExpiry("2027-05-01", false)).toBe(false);
    expect(badExpiry("", true)).toBe(true);
    expect(badExpiry("12027-05-01", false)).toBe(true);
  });

  it("only a removal that surely did not happen is a refusal; the rest is a lost answer", () => {
    expect(removeRefusalOf(503)).toBe("unavailable");
    expect(removeRefusalOf(429)).toBe("unavailable");
    expect(removeRefusalOf(500)).toBeNull();
    expect(removeRefusalOf(504)).toBeNull();
  });
});

describe("GES-07: the receipt of an expense", () => {
  it("GES-07 DR31: has its own chip and links to the expenses for those who read them", () => {
    expect(documentQuery({ view: "justificatifs", q: "" }, "admin", label)).toEqual({
      kind: ["expense_receipt", "purchase_document"],
    });
    expect(chipsFor("hr")).not.toContain("justificatifs");
    expect(linkPath("accountant", { type: "expense", id: "x" })).toBe("/flotte?vue=depenses");
    expect(linkPath("logistics", { type: "expense", id: "x" })).toBe("/flotte?vue=depenses");
    expect(linkPath("agent", { type: "expense", id: "x" })).toBeNull();
    expect(linkPath("hr", { type: "expense", id: "x" })).toBeNull();
  });
});

describe("GES-06 DR36: the documents of one HR file", () => {
  const id = "0b1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0c01";
  it("GES-06 reads `personne` from the address for a role that reads HR documents, and asks the API for that link", () => {
    for (const role of ["hr", "management"] as const) {
      const filters = parseDocumentFilters(new URLSearchParams(`vue=rh&personne=${id}`), role);
      expect(filters).toEqual({ view: "rh", q: "", staff: id });
      expect(documentQuery(filters, role, label)).toEqual({
        kind: ["staff_document"],
        link_type: "staff",
        link_id: id,
      });
      expect(documentFiltersToSearch(filters)).toBe(`vue=rh&personne=${id}`);
    }
  });
  it("DR36 ignores it for admin and operations, and anything that is not an id", () => {
    for (const role of ["admin", "operations"] as const)
      expect(parseDocumentFilters(new URLSearchParams(`personne=${id}`), role)).toEqual({
        view: "all",
        q: "",
      });
    expect(parseDocumentFilters(new URLSearchParams("personne=Nadia"), "hr")).toEqual({
      view: "all",
      q: "",
    });
  });
  it("DR36 a person's name opens the file for Direction and RH only", () => {
    const link = { type: "staff", id } as const;
    expect(linkPath("hr", link)).toBe(`/rh/${id}`);
    expect(linkPath("management", link)).toBe(`/rh/${id}`);
    expect(linkPath("admin", link)).toBeNull();
    expect(iconOfDocument("staff_document")).toBe("users");
    expect(linkSetOf("staff_document")).toBe("staff");
  });
});

describe("GES-10 GES-02 DR31: purchase files, claim files, payment proofs, COD statements", () => {
  const kinds = (view: "justificatifs" | "reclamations" | "reversements", role: ShellRole) =>
    documentQuery({ view, q: "" }, role, label).kind;

  it("DR31 each chip asks for the kinds the role reads", () => {
    expect(kinds("justificatifs", "accountant")).toEqual([
      "expense_receipt",
      "purchase_document",
      "payment_proof",
    ]);
    expect(kinds("justificatifs", "operations")).toEqual(["expense_receipt", "purchase_document"]);
    expect(kinds("reclamations", "logistics")).toEqual(["claim_file"]);
    expect(kinds("reversements", "management")).toEqual(["cod_statement"]);
    expect(chipsFor("logistics")).not.toContain("reversements");
    expect(chipsFor("customer_service")).not.toContain("reversements");
    expect(chipsFor("hr")).not.toContain("reclamations");
  });

  it("DR02 a purchase file links to the purchases for those who read them", () => {
    const link = { type: "purchase", id: "x", label: "2026-12-15 · El Amen" } as const;
    for (const role of ["management", "operations", "accountant", "admin"] as const)
      expect(linkPath(role, link)).toBe("/achats");
    for (const role of ["agent", "logistics", "customer_service", "hr"] as const)
      expect(linkPath(role, link)).toBeNull();
  });

  it("DR21 a claim file links to its claim by reference, for those who read claims", () => {
    const link = { type: "claim", id: "x", label: "REC-000042" } as const;
    expect(linkPath("logistics", link)).toBe("/reclamations/REC-000042");
    expect(linkPath("accountant", link)).toBe("/reclamations/REC-000042");
    expect(linkPath("hr", link)).toBeNull();
    expect(linkPath("admin", { ...link, label: "" })).toBeNull();
  });

  it("shows each new kind with its icon", () => {
    expect(iconOfDocument("purchase_document")).toBe("box");
    expect(iconOfDocument("claim_file")).toBe("msg");
    expect(iconOfDocument("payment_proof")).toBe("cash");
    expect(iconOfDocument("cod_statement")).toBe("ref");
  });

  it("opens a COD statement in the reader's language, the others without", async () => {
    const asked: unknown[] = [];
    const client = {
      GET: async (_path: string, init: { params: { query: unknown } }) => {
        asked.push(init.params.query);
        return { data: new Blob(), response: new Response(null, { status: 200 }) };
      },
    } as unknown as Parameters<typeof openLibraryDocument>[0];
    for (const source of ["cod_statement", "claim_file", "payment_proof"] as const)
      await openLibraryDocument(client, { source, id: "x" }, "ar");
    expect(asked).toEqual([{ lang: "ar" }, {}, {}]);
  });
});

describe("the text of an upload that did not succeed", () => {
  it("R202: a lost answer says that the file may have arrived, never that the upload failed", () => {
    expect(uploadTextKeyOf("unavailable")).toBe("errors.unsure");
  });

  it("T59 GES-02: a 503 stores nothing and says its own cause", () => {
    expect(uploadTextKeyOf("scanDown")).toBe("errors.scanDown");
    expect(uploadTextKeyOf("storeDown")).toBe("errors.storeDown");
    expect(uploadTextKeyOf("serviceDown")).toBe("errors.serviceDown");
    // only claim files can fill the store: the text is the file's own
    expect(uploadTextKeyOf("storageFull")).toBeNull();
  });

  it("the other refusals of the form, and those the file rules say", () => {
    expect(uploadTextKeyOf("badDate")).toBe("expiryInvalid");
    expect(uploadTextKeyOf("linkNotFound")).toBe("errors.linkNotFound");
    expect(uploadTextKeyOf("forbidden")).toBe("errors.forbidden");
    expect(uploadTextKeyOf("infected")).toBeNull();
    expect(uploadTextKeyOf("busy")).toBeNull();
  });
});
