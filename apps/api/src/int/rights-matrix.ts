/**
 * GH-54, T29: the rights matrix of the cahier (DR01 to DR36, EX01 to EX17) as data.
 *
 * Three files use it:
 *  - `src/rights-matrix.test.ts` (unit, no database) keeps this data true: the letters equal the rows of `docs/spec/recette.md`,
 *    the contract's `x-roles` equal what the letters allow, every registered route is in a row or in `NO_ROW`.
 *  - `src/int/rights-matrix.int.test.ts` (PostgreSQL, PgBouncer, Redis) calls every mapped route as every role.
 *  - `docs/spec/recette.md` carries the status and the evidence of each row.
 *
 * Cahier key. DR (internal team): D decides or validates, G manages, A acts in their own work, V sees, no letter is no access (403).
 * EX (outside people): V sees, M own data only (404 outside it), no letter is no access.
 *
 * What a letter allows on a route (supervisor answer 1 of #54):
 *  - on a `read`: any letter;
 *  - on a `write`: D, G or A in a DR row, M in an EX row. V alone never writes (in DR18 Direction reads zones, it cannot change them).
 *
 * "A" is tested here as the ROLE only: the role gets in, with a fixture that is its own work. The scope rule itself (an agent
 * changes only their own orders, a logistics user only their own drivers' vehicles) belongs to the PR of the route that has it
 * (supervisor answer 2 of #54). DR06 is held to its scope: "DR06 T29: logistics and an order that waits for an agent" in
 * rights-matrix.int.test.ts.
 *
 * A letter is kept exactly as recette.md gives it, RH included (`hr`, ADM5). A row that gives RH a letter stays blocked until its route
 * exists.
 */

export type Letter = "D" | "G" | "A" | "V" | "M";
export type Kind = "read" | "write";

/** The roles of the cahier's two tables, as recette.md writes them. */
export const DR_ROLES = ["Dir", "Ops", "Agt", "Log", "SC", "Cpt", "Cai", "Adm", "RH"] as const;
export const EX_ROLES = [
  "Visiteur",
  "Destinataire",
  "Particulier",
  "Commerçant",
  "Livreur",
] as const;

/**
 * The cahier's role to the contract's role code, as `packages/contract/src/spec.test.ts` maps them (Dir to management, Ops to operations,
 * Agt to agent, Log to logistics, SC to customer_service, Cpt to accountant, Cai to cashier, Adm to admin).
 * A visitor and a recipient have no account: the contract calls what they
 * reach `public` (the recipient's personal link is public, the token is the proof).
 */
export const CAHIER_TO_CONTRACT: Record<string, string> = {
  Dir: "management",
  Ops: "operations",
  Agt: "agent",
  Log: "logistics",
  SC: "customer_service",
  Cpt: "accountant",
  Cai: "cashier",
  Adm: "admin",
  RH: "hr",
  Visiteur: "public",
  Destinataire: "public",
  Particulier: "individual",
  Commerçant: "merchant",
  Livreur: "driver",
};

/**
 * Cahier roles with no contract code yet, each with the issue that adds it. The unit test fails on any other cahier role without a code.
 * Empty since ADM5 added `hr` (#227).
 */
export const PENDING_ROLES: Record<string, number> = {};

/**
 * One operation of a row. `only` (S1, round 1 of #273) narrows the letters that reach the operation: validating a loss is Ops D alone,
 * while declaring it is D, G or A. With no `only`, the kind decides (a read: any letter; a write: D, G, A or M).
 */
export type Mapped = { id: string; kind: Kind; only?: Letter[] };

export type Row = {
  /** `DR03`, `EX06`. */
  id: string;
  /** Letter per role, exactly as recette.md gives them (the roles it does not list have no access). */
  letters: Record<string, Letter>;
  /** The operations (contract `operationId`) that implement the row ON MAIN today. Empty: no route yet, see `blockedBy`. */
  operations: Mapped[];
  /** Why the row has no (or only part of a) route, with the issue. Becomes an `it.todo`. */
  blockedBy?: string;
  /** For a row with a route: what the routes above do not cover yet. Becomes an `it.todo`. */
  missing?: { what: string; blockedBy: string };
};

const read = (id: string, only?: Letter[]): Mapped => ({
  id,
  kind: "read",
  ...(only ? { only } : {}),
});
const write = (id: string, only?: Letter[]): Mapped => ({
  id,
  kind: "write",
  ...(only ? { only } : {}),
});

/**
 * The POST routes that are a read of the cahier: a visitor gets them (a price, a zone check, the contact form), so a V letter lets the role in.
 * The unit test fails on a POST mapped as a read that is not listed here, and on an entry that is not mapped as a read (M1, round 1 of #273).
 */
export const POST_READS = [
  "createQuote",
  "createZoneCheck",
  "createContactRequest",
  "createAddressSearch",
] as const;

/** Every DR and EX row of recette.md, in its order. The unit test checks the letters against the file. */
export const ROWS: Row[] = [
  {
    id: "DR01",
    letters: { Dir: "V", Ops: "V", Agt: "V", Log: "V", SC: "V", Adm: "V" },
    // BO-01: the dashboard, the activity tracking. It holds no amount: the money is its own read (DR02).
    operations: [read("getDashboard")],
  },
  {
    id: "DR02",
    letters: { Dir: "V", Ops: "V", Cpt: "V", Adm: "V" },
    // RA17: the totals above the invoice list are company figures (DR02), not an invoice (DR25).
    // XA9 (GES-05): the journals and the ledger are company figures too.
    operations: [
      // BO-01: the money of the dashboard, the same figures.
      read("getDashboardMoney"),
      read("getIndicators"),
      read("getIndicatorsBreakdown"),
      read("getInvoiceTotals"),
      read("getAccountingJournal"),
      read("getAccountingLedger"),
      // XA10: the trial balance and the months are the same figures.
      read("getAccountingBalance"),
      read("listAccountingMonths"),
      // GES-07: the expenses of the fleet are company figures too (the accountant reads them; Logistique reads them by DR19).
      read("listFleetExpenses"),
      read("getFleetExpense"),
      // GES-10: the supplier purchases are company figures; the accountant enters them (DR26).
      read("listSupplierPurchases"),
      read("getSupplierPurchase"),
    ],
  },
  {
    id: "DR03",
    letters: { Ops: "V", Agt: "V", Log: "V", SC: "V", Adm: "V" },
    // ZB7: the internal notes of an order are read by who opens it. `createOrderNote` is in NO_ROW: V gives a write no role.
    operations: [
      read("listOrders"),
      read("getOrder"),
      read("getOrderSlip"),
      read("listOrderNotes"),
      // CMD-11, BO-10: what a customer repeats, read only.
      read("listRecurringOrders"),
    ],
  },
  {
    id: "DR04",
    letters: { Ops: "G", Agt: "G", Adm: "G" },
    // GH-221 P2c: staff create the order of an existing customer (`customer_id`); the other staff roles get 403.
    // BO-04: for a caller with no account yet, the SMS code they read to the agent (R102) comes first.
    operations: [
      write("createOrder"),
      write("sendCustomerPhoneCode"),
      write("verifyCustomerPhoneCode"),
    ],
  },
  {
    id: "DR05",
    letters: { Ops: "G", Agt: "G", Adm: "G" },
    // LIV-07 (R209 "un agent"): the validation of a delivery by phone, the same three roles.
    operations: [write("confirmOrder"), write("validateDelivery")],
  },
  {
    id: "DR06",
    letters: { Ops: "G", Agt: "G", Log: "A", Adm: "G" },
    operations: [write("cancelOrder"), write("rescheduleOrder"), write("editOrder")],
  },
  {
    id: "DR07",
    letters: { Ops: "V", Agt: "V", Log: "V", Adm: "V" },
    // BOR1 (BO-02): the map and the outlines behind it.
    // BOR6 (BO-06, #443): the offers nobody answered.
    operations: [
      read("listDispatchQueue"),
      read("getDispatchMap"),
      read("listDispatchZones"),
      read("listDispatchOffers"),
      // BO-15 (A07): the ordered rounds of a day.
      read("listRounds"),
      read("getRound"),
      // GES-09 (A07): the recurring rounds and those due on a day.
      read("listRecurringRounds"),
      read("listDueRecurringRounds"),
    ],
  },
  {
    id: "DR08",
    letters: { Ops: "G", Log: "G", Adm: "G" },
    operations: [
      write("assignMission"),
      write("unassignMission"),
      // GH-293: the drivers list carries phones; the contract gives it the roles of DR08 (not DR07: DR19 refuses Agent).
      read("listDispatchDrivers"),
      // BO-15: why automatic dispatch chose; the same three roles.
      read("listDispatchChoices"),
      // BO-15 (ZA6): pause and resume automatic dispatch.
      write("pauseAutoDispatch"),
      write("resumeAutoDispatch"),
      // BO-15 (A07): writing a round, its drivers and giving it.
      write("createRound"),
      write("updateRound"),
      write("cancelRound"),
      read("listRoundDrivers"),
      write("assignRound"),
      // GES-09 (A07): writing a recurring round, and the merchants it can collect from.
      write("createRecurringRound"),
      write("updateRecurringRound"),
      write("stopRecurringRound"),
      read("listRecurringRoundMerchants"),
    ],
  },
  {
    id: "DR09",
    letters: { Ops: "V", Agt: "V", Log: "V", SC: "V", Adm: "V" },
    // GH-230 slice 4 (BO-09): the queue of the undelivered parcels.
    // BOR5 (R505): the failed pickups and the state of their fee.
    // BOR6 (BO-08): one parcel.
    operations: [read("listParcels"), read("listFailedPickups"), read("getParcel")],
  },
  {
    id: "DR10",
    letters: { Ops: "G", Agt: "G", Log: "G", Adm: "G" },
    operations: [
      write("retryParcel"),
      write("foundParcel"),
      write("returnParcel"),
      write("handBackParcel"),
      write("decidePickupFee"),
      // BOR6 (BO-08, R208): the depot and the scale.
      write("receiveParcel"),
      write("weighParcel"),
      // BO-08: the label the depot sticks on a parcel.
      read("getParcelLabels"),
    ],
  },
  {
    id: "DR11",
    letters: { Ops: "D", Agt: "A", Log: "A" },
    // Declaring is D, G or A (Ops, Agt, Log); validating the declaration is D alone (Ops), by someone other than the declarer (R1).
    operations: [write("declareLoss"), write("validateLoss", ["D"])],
  },
  {
    id: "DR12",
    letters: { Dir: "V", Ops: "V", Agt: "V", SC: "V", Cpt: "V", Adm: "V" },
    // MER9: the merchant companies; BOR7 (BO-10): the customers, private and merchant.
    operations: [
      read("listCompanies"),
      read("getCompany"),
      read("listCustomerRecords"),
      read("getCustomerRecord"),
    ],
  },
  {
    id: "DR13",
    letters: { Ops: "G", Agt: "A", Adm: "G" },
    // BOR7 (BO-10): create and change; BOR8: suspend and reopen.
    operations: [
      write("createCustomerRecord"),
      write("updateCustomerRecord"),
      write("suspendCustomerRecord"),
      write("reopenCustomerRecord"),
    ],
  },
  {
    id: "DR14",
    letters: { Dir: "V", Ops: "V", Cpt: "V", Adm: "V" },
    // ADM4 (CMD-04, R207): the surcharges are read by the roles that read the price grids, and switched by those that prepare them.
    operations: [
      read("listContracts"),
      read("getCreditBalance"),
      read("listPriceLists"),
      read("listSurcharges"),
      // CMD-10 (XA2): the promo codes follow the price grids.
      read("listPromoCodes"),
      // GES-10 (YB3): the merchant quotes hold commercial prices.
      read("listMerchantQuotes"),
      read("getMerchantQuote"),
      read("getMerchantQuotePdf"),
    ],
  },
  {
    id: "DR15",
    letters: { Ops: "G", Adm: "G" },
    operations: [
      write("createContract"),
      write("createPriceList"),
      write("updateSurcharge"),
      write("createPromoCode"),
      write("createMerchantQuote"),
      write("closeMerchantQuote"),
      write("contractMerchantQuote"),
    ],
  },
  {
    id: "DR16",
    letters: { Ops: "D" },
    operations: [write("approveContract", ["D"])],
  },
  {
    id: "DR17",
    letters: { Dir: "D" },
    operations: [
      write("approvePriceList", ["D"]),
      write("approvePromoCode", ["D"]),
      write("approveMerchantQuote", ["D"]),
    ],
  },
  {
    id: "DR18",
    letters: { Dir: "V", Ops: "A", Log: "A", Adm: "G" },
    // ADM6 (BO-13): the zones of the delivery area, drawn and edited by Opérations, Logistique and Admin; Direction reads.
    operations: [
      read("listZones"),
      read("getZonesMap"),
      // GES-09: the stops of a day against the capacity.
      read("listZoneLoads"),
      write("createZone"),
      write("updateZone"),
    ],
  },
  {
    id: "DR19",
    letters: { Dir: "V", Ops: "V", Log: "G", Adm: "G" },
    // GH-290: the profile of a driver (zones, licence), the part of DR19 that R302 needs. GES-03: the vehicles and their papers.
    // BO-11 (#189): the drivers list, one driver, a new driver and the registration of their phone.
    operations: [
      read("listDrivers"),
      read("getDriver"),
      read("getDriverProfile"),
      write("createDriver"),
      write("openDriverPhoneRegistration"),
      // ZB3: the end of a driver
      write("cancelDriverPhoneRegistration"),
      write("updateDriver"),
      write("closeDriverAccess"),
      write("closeUnreachableDriver"),
      write("reopenDriverAccess"),
      write("updateDriverProfile"),
      read("listVehicles"),
      read("getVehicle"),
      write("createVehicle"),
      write("updateVehicle"),
      // GES-07: mileage, maintenance, equipment and expenses of the fleet.
      read("listVehicleMileage"),
      write("addVehicleMileage"),
      write("removeVehicleMileage"),
      read("listVehicleMaintenance"),
      write("createVehicleMaintenance"),
      write("updateVehicleMaintenance"),
      write("removeVehicleMaintenance"),
      read("listEquipment"),
      write("createEquipment"),
      write("updateEquipment"),
      read("listFleetExpenses"),
      read("getFleetExpense"),
      write("createFleetExpense"),
      write("updateFleetExpense"),
      write("removeFleetExpense"),
      // GH-62: the applications and their documents.
      read("listDriverApplications"),
      read("getDriverApplication"),
      read("getDriverApplicationDocument"),
      write("acceptDriverApplication"),
      write("refuseDriverApplication"),
      // RB4 (BO-11): what a driver did over 30 days (screen A13).
      read("getDriverPerformance"),
      // ESP-07: the latest ratings of a driver (screen A13).
      read("getDriverRatings"),
      // LIV-11: the weekly hours and the planning of a driver (screen A13).
      read("getDriverPlanningForStaff"),
      write("setDriverWeeklyHours"),
    ],
    // The scans of the papers are read in the documents library: row DR31, narrowed by kind (documents.int.test.ts).
  },
  {
    id: "DR20",
    letters: { Log: "G", Adm: "G" },
    // The phones list (technique-api.md:20, /v1/devices: "Driver (own), Logistique, Admin") is the read of DR20, not of DR19 (B1, round 1 of #273).
    operations: [read("listDevices"), write("deleteDevice")],
  },
  {
    id: "DR21",
    letters: { Dir: "V", Ops: "G", Agt: "A", Log: "V", SC: "G", Cpt: "V", Adm: "G" },
    // BO-12 (#275): every role with a letter reads the queue and one claim; the writes are the G and A letters. The templates and the
    // people a claim can be given to are for those who write; only G writes a template.
    operations: [
      read("listTicketQueue"),
      read("getStaffTicket"),
      { id: "getTicketProofs", kind: "read", only: ["G", "A"] },
      { id: "getTicketProofImage", kind: "read", only: ["G", "A"] },
      { id: "listTicketAssignees", kind: "read", only: ["G", "A"] },
      { id: "listTicketTemplates", kind: "read", only: ["G", "A"] },
      // GH-413: the files follow the claim: every letter reads them, the writers upload.
      read("getTicketAttachment"),
      write("createTicketAttachment"),
      write("createTicket"),
      write("createTicketMessage"),
      write("updateTicket"),
      write("createTicketTemplate", ["G"]),
      write("updateTicketTemplate", ["G"]),
    ],
  },
  // INV2: customer service proposes, operations approves, the accountant issues (R803).
  { id: "DR22", letters: { SC: "A" }, operations: [write("proposeCreditNote")] },
  { id: "DR23", letters: { Ops: "D" }, operations: [write("approveCreditNote", ["D"])] },
  { id: "DR24", letters: { Cpt: "A" }, operations: [write("issueCreditNote")] },
  {
    id: "DR25",
    letters: { Dir: "V", Ops: "V", SC: "V", Cpt: "G", Adm: "V" },
    // INV1: the invoices are made by the database; the routes read them (Cpt "G" will manage payments, INV3).
    // INV7 (ESP-05): the PDFs of the invoice and of an issued credit note are reading too (the receipt shows payments: DR26).
    operations: [
      read("listInvoices"),
      read("getInvoice"),
      read("getInvoicePdf"),
      read("getCreditNotePdf"),
      read("listCreditNotes"),
      // ZA5: a credit note TTN refused is sent again.
      write("resendCreditNote", ["G"]),
      // MER2 (FIN-02): the monthly drafts are read by the same staff; the accountant ("G") issues one.
      read("listInvoiceDrafts"),
      read("getInvoiceDraft"),
      write("issueInvoiceDraft"),
    ],
  },
  {
    id: "DR26",
    letters: { Cpt: "G" },
    // INV3: the accountant enters, lists and cancels payments (the stored role is checked again by the definers of 0067).
    operations: [
      // GES-10: what the company bought, entered by the accountant alone, as the payments.
      write("createSupplierPurchase"),
      write("updateSupplierPurchase"),
      write("removeSupplierPurchase"),
      write("createPayment"),
      read("listPayments"),
      write("cancelPayment"),
      write("createRefund"),
      // ZA1: the refunds of one invoice, for the same screen.
      read("listInvoiceRefunds"),
      // INV6 (FIN-09): the accountant export holds payments and refunds, so it is the accountant's alone.
      read("exportAccounting"),
      // XA10 (GES-05): the accountant closes a month (PROVISIONAL, A24).
      write("closeAccountingMonth"),
      // INV7 (ESP-05): the receipt lists the payments of an invoice, so on the staff side it is the accountant's alone too.
      read("getInvoiceReceipt"),
      // INV5 (FIN-05): the proof of a payment, attached and read by the accountant only.
      write("uploadPaymentProof"),
      read("getPaymentProof"),
      // FIN-11 (YB2): the bank statements and their match to payments, the accountant's (the definers of 0176 check the stored role).
      read("listBankStatements"),
      write("importBankStatement"),
      write("removeBankStatement"),
      read("listBankLines"),
      read("listBankLineCandidates"),
      write("matchBankLine"),
      write("setAsideBankLine"),
      write("reopenBankLine"),
    ],
  },
  {
    id: "DR27",
    letters: { Dir: "V", Ops: "V", Log: "V", Cpt: "V", Cai: "V" },
    // RB4 (BO-11): the cash one driver holds. GH-234: the sessions and one session.
    operations: [read("getDriverCash"), read("listCashSessions"), read("getCashSession")],
  },
  { id: "DR28", letters: { Cai: "A" }, operations: [write("countCashSession")] },
  {
    id: "DR29",
    letters: { Dir: "D", Cpt: "D" },
    operations: [write("resolveCashGap")],
  },
  {
    id: "DR30",
    letters: { Dir: "V", Ops: "V", Cpt: "G", Adm: "V" },
    // MER4: the accountant ("G") prepares and records the transfer.
    operations: [
      read("listCodPayouts"),
      read("getCodPayout"),
      read("getCodBalance"),
      read("getCodPayoutPdf"),
      write("createCodPayout"),
      write("transferCodPayout"),
    ],
  },
  {
    id: "DR31",
    letters: { Dir: "V", Ops: "V", Agt: "A", Log: "A", SC: "A", Cpt: "A", Adm: "G", RH: "G" },
    // GES-02 (A28): which kinds each of these roles reads and adds is the documents definers' (documents.int.test.ts, both ways). The search
    // of what a new document is linked to is for those who add (A or G): Direction and Operations (V) get 403 on it.
    operations: [
      read("listDocuments"),
      read("getDocumentFile"),
      read("listDocumentLinks", ["A", "G"]),
      write("createDocument"),
      write("removeDocument"),
    ],
  },
  {
    id: "DR32",
    letters: { Dir: "G", Ops: "G", Agt: "V", Log: "V", SC: "V", Cpt: "G", Adm: "G" },
    operations: [
      read("getOrdersReport"),
      read("getDriversReport"),
      read("getDelaysReport"),
      read("getResultsReport"),
      read("getCustomersReport"),
      read("getSatisfactionReport"),
      // Prints the report on screen: an export, for the G roles only.
      write("createReportPdf"),
    ],
  },
  {
    id: "DR33",
    letters: { Adm: "G" },
    // ADM5: the invited person's two routes (no session) are in NO_ROW.
    operations: [
      read("listStaffUsers"),
      write("createStaffUser"),
      write("updateStaffUser"),
      write("resendStaffInvitation"),
      // QH2 (R105; Helmi, 25 Dec 2026): closing the account of a person removed from a company is Admin only, unlike the DR13 changes of
      // the same record. The cahier names no row for it: it is tested with this Admin-only row.
      write("closeFormerMember"),
    ],
  },
  {
    id: "DR34",
    letters: { Dir: "D", Adm: "A" },
    // ADM3 (CC3): admin asks (A), management approves (D), never the person who asked. Both read the settings and the requests.
    // ADM5 (CC3): the same for an accounting right; admin asks through the account routes of DR33.
    operations: [
      write("createSettingChange", ["A"]),
      write("approveSettingChange", ["D"]),
      // ZA4: management refuses, the admin who asked withdraws
      write("refuseSettingChange", ["D"]),
      write("withdrawSettingChange", ["A"]),
      read("listSettings"),
      read("listSettingChanges"),
      read("listRoleChanges"),
      write("approveRoleChange", ["D"]),
      write("refuseRoleChange", ["D"]),
    ],
    missing: {
      what: "change the VAT or stamp rate",
      blockedBy: "the accountant's written answer (reponses-gofast.md)",
    },
  },
  {
    id: "DR35",
    letters: { Dir: "V", Adm: "V" },
    operations: [read("listAuditEvents"), read("getAuditIntegrity"), read("listAuditFilters")],
  },
  {
    id: "DR36",
    letters: { Dir: "V", RH: "G" },
    // GES-06 (A26): HR files, leave and clocking. The account search serves the form, so it is for who writes. Pay and its export (XA12) are
    // not routes yet.
    operations: [
      read("listStaffFiles"),
      write("createStaffFile"),
      read("getStaffFile"),
      write("updateStaffFile"),
      read("listStaffFileAccounts", ["G"]),
      read("listStaffLeaves"),
      write("createStaffLeave"),
      write("updateStaffLeave"),
      read("listStaffShifts"),
      write("createStaffShift"),
      write("updateStaffShift"),
      write("removeStaffShift"),
      read("getStaffHours"),
    ],
  },

  {
    id: "EX01",
    letters: { Visiteur: "V", Destinataire: "V", Particulier: "V", Commerçant: "V", Livreur: "V" },
    operations: [
      read("listServices"),
      read("listZoneOutlines"),
      read("getHeadOffice"),
      read("createZoneCheck"),
      read("createAddressSearch"),
      read("getCaptchaChallenge"),
      read("createContactRequest"),
    ],
  },
  {
    id: "EX02",
    letters: { Visiteur: "V", Destinataire: "V", Particulier: "V", Commerçant: "V" },
    operations: [read("getTracking")],
  },
  {
    id: "EX03",
    letters: { Destinataire: "M" },
    operations: [read("getRecipientLink"), read("getRecipientLinkDriver")],
  },
  // SUI-03 (#38): the same token proof as EX03, public (no session of any role is needed or looked at)
  { id: "EX04", letters: { Destinataire: "M" }, operations: [write("updateRecipientLink")] },
  {
    id: "EX05",
    letters: { Visiteur: "V", Particulier: "V", Commerçant: "V" },
    // POST /v1/quotes writes a quote row but it is the public price: a visitor gets it, so it is a read of the cahier.
    operations: [read("createQuote"), read("getQuote")],
  },
  {
    id: "EX06",
    letters: { Particulier: "M", Commerçant: "M" },
    operations: [
      write("createOrder"),
      read("listOrders"),
      read("getOrder"),
      read("getOrderSlip"),
      // CMD-11: what a past order gives to a new one.
      read("getOrderCopy"),
      // CMD-11, R205: the recurring orders of the customer (the day's order is an order of EX06).
      read("listRecurringOrders"),
      read("getRecurringOrder"),
      write("createRecurringOrder"),
      write("stopRecurringOrder"),
      write("orderRecurringDay"),
      write("skipRecurringDay"),
      // SUI-05: the proofs of delivery, the sender's own only.
      read("getOrderProofs"),
      read("getProofImage"),
      // ESP-07: the sender rates the delivery of their own order.
      read("getOrderRating"),
      write("rateOrder"),
      // SUI-06: where the driver of their own order is.
      read("getOrderDriver"),
      // LIV-08: the receipts of the cash paid for their own order.
      read("getOrderCashReceipts"),
      // ESP-07: the chat with the driver of their own order.
      read("getOrderChat"),
      write("readOrderChat"),
      write("sendOrderChatMessage"),
      // SUI-08: the masked call to the driver of their own order.
      write("createOrderCall"),
    ],
  },
  {
    id: "EX07",
    letters: { Particulier: "M", Commerçant: "M" },
    operations: [write("cancelOrder")],
  },
  {
    id: "EX08",
    letters: { Commerçant: "M" },
    // RA9 (R208): the merchant's answer to the price of the measured weight.
    operations: [write("createOrderImport"), read("getOrderImport"), write("answerWeightPrice")],
  },
  {
    id: "EX09",
    letters: { Particulier: "M", Commerçant: "M" },
    operations: [
      read("listInvoices"),
      read("getInvoice"),
      read("getInvoicePdf"),
      read("getInvoiceReceipt"),
      read("getCreditNotePdf"),
    ],
  },
  {
    id: "EX10",
    letters: { Particulier: "M", Commerçant: "M" },
    operations: [
      write("createTicket"),
      read("listTickets"),
      read("getTicket"),
      write("createTicketMessage"),
      write("reopenTicket"),
      write("createTicketAttachment"),
      read("getTicketAttachment"),
    ],
  },
  {
    id: "EX11",
    letters: { Commerçant: "M" },
    operations: [
      read("listCodPayouts"),
      read("getCodPayout"),
      read("getCodPayoutPdf"),
      read("getMerchantDashboard"),
      read("getReturnsAnalysis"),
    ],
  },
  {
    id: "EX12",
    letters: { Commerçant: "M" },
    operations: [
      read("listTeamMembers"),
      write("inviteTeamMember"),
      write("updateTeamMember"),
      write("removeTeamMember"),
      read("listPickupPoints"),
      write("createPickupPoint"),
      write("updatePickupPoint"),
      write("setDefaultPickupPoint"),
      write("deletePickupPoint"),
      // PRO-01: the company page. WA2: its admin changes the tax number and the billing address; the legal name stays with staff (DR13).
      read("getMyCompany"),
      write("updateMyCompany"),
    ],
  },
  {
    id: "EX13",
    letters: { Commerçant: "M" },
    // XA3 (PRO-07): the keys and the test orders of the merchant space, then the partner routes, which take an API key only.
    operations: [
      read("listApiKeys"),
      write("createApiKey"),
      write("revokeApiKey"),
      read("listTestOrders"),
      write("createPartnerOrder"),
      read("listPartnerOrders"),
      read("getPartnerOrder"),
      // QA5 (R208): the price after weighing, answered with the key.
      write("answerPartnerWeightPrice"),
      // XA4: the notifications of EX13, the signed webhooks, in the merchant space and on the partner routes.
      read("listWebhooks"),
      write("createWebhook"),
      write("deleteWebhook"),
      read("listPartnerWebhooks"),
      write("createPartnerWebhook"),
      write("deletePartnerWebhook"),
    ],
  },
  {
    id: "EX14",
    letters: { Livreur: "M" },
    operations: [
      read("getDriverDuty"),
      write("setDriverDuty"),
      read("listMissions"),
      write("acceptMission"),
      write("refuseMission"),
      // LIV-11: the driver's own history and planning.
      read("getDriverHistory"),
      read("getDriverHistoryDay"),
      read("getDriverPlanning"),
      // ZC8: the driver's own vehicle and papers.
      read("getDriverOwnVehicle"),
      write("setDriverUnavailableDays"),
      // LIV-01: the driver's own PIN.
      write("changeDriverPin"),
      // ESP-07: the chat with the customer of the driver's own delivery mission.
      read("getMissionChat"),
      write("readMissionChat"),
      write("sendMissionChatMessage"),
      // SUI-08: the masked call to the person at the stop of their own mission.
      write("createMissionCall"),
    ],
  },
  {
    id: "EX15",
    letters: { Livreur: "M" },
    operations: [
      write("createMissionEvent"),
      write("createParcelProof"),
      write("requestAgentValidation"),
      // LIV-10: the photo of a failure or of a delivery proof; the proof and the event routes above take its id.
      write("createMissionPhoto"),
    ],
  },
  { id: "EX16", letters: { Livreur: "M" }, operations: [write("createPositions")] },
  {
    id: "EX17",
    letters: { Livreur: "M" },
    // GH-234, GH-51: the driver's own cash sessions, handover, confirmation and the entry of the cash received.
    operations: [
      read("listCashSessions"),
      read("getCashSession"),
      write("declareCashHandover"),
      write("confirmCashCount"),
      write("enterMissionCash"),
    ],
  },
];

/**
 * A role the contract lets in on an operation that no letter of its rows gives. Allowed only with a reason that points at the cahier.
 * Everything else the contract allows and the letters do not is a finding (`KNOWN_FINDINGS`).
 */
export const EXTRA_ROLES: Record<string, { role: string; reason: string }[]> = {
  listContracts: [
    {
      role: "merchant",
      reason:
        "MER1 (PRO-05), H5 (EX12): a company's admin reads its own company's contract (its authorized outstanding), a `user` gets 403; DR14 lists staff only",
    },
  ],
  getParcelLabels: [
    {
      role: "merchant",
      reason:
        "PRO-06 MER8: a merchant prints the labels of its own company's parcels; no EX row names it",
    },
  ],
  getCreditBalance: [
    {
      role: "merchant",
      reason:
        "MER3 (PRO-05, R211): a merchant reads its own company's outstanding balance; DR14 lists staff only and no EX row names it",
    },
  ],
  listDevices: [
    {
      role: "driver",
      reason:
        "technique-api.md and cahier p.60: a driver sees their own phones; no DR or EX row names it",
    },
  ],
  deleteDevice: [
    {
      role: "driver",
      reason:
        "technique-api.md and cahier p.60: a driver removes their own phone; no DR or EX row names it",
    },
  ],
};

/**
 * Contract roles of a caller with no session, so with no column to sign in as, each with the only operations it reaches.
 * `guest` (CMD-03, #181; technique-api.md line 49, an addition to the cahier's role list): a visitor who proved the sender phone by code
 * and orders without an account. It reaches `createOrder` and nothing else; the rows already give `createOrder` to Particulier and Commerçant.
 */
export const NO_SESSION_ROLES: Record<string, string[]> = {
  guest: ["createOrder"],
};

/**
 * Registered routes that no DR or EX row covers, one reason each. A new route that is in neither a row nor this list fails the unit test:
 * its PR adds a row (or a line here).
 */
export const NO_ROW: Record<string, string> = {
  listStaffAlerts:
    'RA7: each staff role reads the alerts of its own role; no DR or EX row names it; `alerts.int.test.ts` "RA7 BO-01" calls it as every role',
  updateStaffAlert:
    "RA7: the role an alert is for marks it handled; no DR or EX row names it; the rights are in alerts.int.test.ts",
  getWeeklyControl:
    'R706: management only, narrower than any DR row (DR02, DR25 and DR27 let others in); `weekly-control.int.test.ts` "DR02 R706" calls it as every role',
  checkWeeklyControl:
    'R706: management only, narrower than any DR row; `weekly-control.int.test.ts` "DR02 R706" calls it as every role and checks nothing is written',
  reopenAccountingMonth:
    'XA10: management only, narrower than any DR row (PROVISIONAL); `accounting-months.int.test.ts` "DR02 GES-05" calls it as every role and checks nothing is written',
  getHealth: "health probe, public, no data",
  createSession: "sign-in of a customer (R101); the rights of sessions are in auth.int.test.ts",
  createGoogleSession:
    "sign-in or sign-up of a customer with Google (R101, R103); public like createSession; the rights are in google-signin.int.test.ts",
  createAppSession:
    "APP-01: the client app's sign-in with a phone proof; public by design; app-signin.int.test.ts covers who is refused",
  createStaffSession: "staff sign-in with the second factor (#25); staff-signin.int.test.ts",
  deleteSession: "sign-out of whoever is signed in; ends the caller's own session",
  createPhoneCheck: "phone proof before an account or an order (R102); public by design",
  verifyPhoneCheck: "phone proof; public by design",
  createAccount: "account creation by the person; public by design",
  openTeamInvitations:
    'SEC2 (PRO-01): the invited person, no session, the phone code is the proof; `team.int.test.ts` "SEC2 ..."',
  acceptTeamInvitation:
    'SEC2 (PRO-01): the invited person, no session, the phone code is the proof; `team.int.test.ts` "SEC2 ..."',
  createPasswordReset: "password reset by the person; public by design",
  getMe: "own profile of whoever is signed in",
  openStaffInvitation:
    'ADM5 (T60): the invited person, no session, the token is the proof; `staff-users.int.test.ts` "T60 ..."',
  acceptStaffInvitation:
    'ADM5 (T60): the invited person, no session, the token is the proof; `staff-users.int.test.ts` "T60 ..."',
  updateMe: "own profile of a customer",
  createMyClosingCode:
    "SEC4: the code that closes the caller's own account; close-account.int.test.ts",
  createMyEmailCheck:
    "own e-mail of a customer (#213); account-email.int.test.ts covers the roles (staff, driver, no session)",
  setMyEmail: "own e-mail of a customer (#213); account-email.int.test.ts covers the roles",
  findCustomer:
    "BO-04 customer lookup by phone (staff read, GH-221); the roles are in the contract, the matrix row follows with the staff screens",
  closeMe: "own account closing of a customer (R105)",
  listAddresses: "own address book of a customer; me-addresses.int.test.ts",
  createAddress: "own address book of a customer",
  getMyPushSettings: "the public VAPID key, for a private customer; push.int.test.ts",
  createMyPushSubscription: "own browsers of a private customer; push.int.test.ts",
  deleteMyPushSubscription: "own browsers of a private customer; push.int.test.ts",
  getMyPushDeviceSettings: "whether the app's push is on, for a private customer; push.int.test.ts",
  createMyPushDevice: "own app devices of a private customer; push.int.test.ts",
  deleteMyPushDevice: "own app devices of a private customer; push.int.test.ts",
  updateAddress: "own address book of a customer",
  deleteAddress: "own address book of a customer",
  listRecipients: "own saved recipients of a customer",
  createRecipient: "own saved recipients of a customer",
  updateRecipient: "own saved recipients of a customer",
  deleteRecipient: "own saved recipients of a customer",
  startDriverApplication:
    'public: a candidate, no account (BO-11, FE-05); `driver-applications.int.test.ts` "FE-05 ..."',
  addDriverApplicationDocument:
    'public: the upload token is the proof; `driver-applications.int.test.ts` "FE-05 ..."',
  createDriverApplication:
    'public: the upload token is the proof; `driver-applications.int.test.ts` "FE-05 ..."',
  getDriverDevice: "sign-in hint of a phone, public by design (LIV-01); driver-signin.int.test.ts",
  createDriverSession: "driver sign-in by phone and PIN (LIV-01); driver-signin.int.test.ts",
  sendDriverRegistrationCode:
    "first launch of the driver app, no session yet, public by design (LIV-01, #189); driver-registration.int.test.ts",
  registerDriverPhone:
    "first launch of the driver app, the SMS code is the proof (LIV-01, #189); driver-registration.int.test.ts",
  createOrderNote:
    'ZB7: who opens an order (DR03) adds a note, PROVISIONAL (the cahier names no note); DR03 is V only, which gives a write no role; `order-notes.int.test.ts` "DR03" calls it as every role',
  createPriceSimulation:
    'BO-14 (XB5): management, operations and admin, the roles that prepare or approve a grid (DR15, DR17), a set no cahier row gives; `price-simulation.int.test.ts` "DR02 DR03" calls it as every role',
  listCampaigns:
    'BO-18 (YB1): management, operations and admin, a set no cahier row gives; `campaigns.int.test.ts` "other roles are refused"',
  createCampaign:
    'BO-18 (YB1): operations and admin prepare a campaign, a set no cahier row gives; `campaigns.int.test.ts` "other roles are refused"',
  getCampaignReach:
    'BO-18 (YB1): counts only, management, operations and admin; `campaigns.int.test.ts` "other roles are refused"',
  approveCampaign:
    'BO-18 (YB1, CC4): management, never the author, a set no cahier row gives; `campaigns.int.test.ts` "the author cannot approve"',
  stopCampaign:
    'BO-18 (YB1): management, operations and admin stop a campaign; `campaigns.int.test.ts` "other roles are refused"',
  reportClientError:
    "#32: public, writes one log line and nothing else, not a cahier route (x-cahier: addition); `errors/client-errors.test.ts`",
  createOfferOptOut:
    'BO-18 (YB1): public, the token of a message is the proof; `campaigns.int.test.ts` "the way out"',
  openOfferOptOut:
    'BO-18 (ZA8): public, writes nothing; `campaigns.int.test.ts` "the unsubscribe button of a mailbox"',
  oneClickOfferOptOut:
    'BO-18 (ZA8, RFC 8058): public, the token of a message is the proof; `campaigns.int.test.ts` "the unsubscribe button of a mailbox"',
  stopPromoCode:
    'CMD-10 (XA2): management, operations and admin stop a code, a set no cahier row gives; `promo-codes.int.test.ts` "is stopped for good"',
  getMyBalance:
    'own balance of an individual; `return-balance.int.test.ts` "GH-182 R605: GET /v1/me/balance" (a merchant gets 403)',
  getStaging:
    "staging-only switch read by `driver:sim` before it sends a PIN, public, reveals nothing else; not a cahier route (x-cahier: addition, #205)",
  getDriverSession:
    "the driver's own session; DR19 and DR20 tests call it as every role in driver-signin.int.test.ts",
  getPhoto:
    'the staff roles of GET /v1/parcels (operations, agent, logistics, customer_service, admin; DR09 has no route yet); `driver-photos.int.test.ts` "LIV-10: each staff role of GET /v1/parcels reads the bytes"',
};

/**
 * Differences between the contract's `x-roles` and the cahier that are known and have an issue. The unit test passes only for exactly
 * these, so a new difference fails and a fixed one has to be taken off the list.
 *  - `refusedButAllowed`: the cahier refuses the role, the contract lets it in (access outside rights).
 *  - `allowedButRefused`: the cahier allows the role, the contract refuses it.
 */
export type Finding = {
  operation: string;
  role: string;
  direction: "refusedButAllowed" | "allowedButRefused";
  reason: string;
};

export const KNOWN_FINDINGS: Finding[] = [];

/** The contract roles the matrix signs in as (everything but `public`). */
export const SIGNED_IN_ROLES = [
  "individual",
  "merchant",
  "agent",
  "operations",
  "logistics",
  "customer_service",
  "accountant",
  "management",
  "admin",
  "driver",
  "cashier",
  "hr",
] as const;

const WRITE_LETTERS = { DR: ["D", "G", "A"], EX: ["M"] } as const;

/** The contract roles one row gives access to on one route of the given kind. A `public` entry means everyone. */
export function rowRoles(row: Row, kind: Kind, only?: readonly Letter[]): string[] {
  const family = row.id.startsWith("DR") ? "DR" : "EX";
  const allowed = Object.entries(row.letters)
    .filter(
      ([, letter]) =>
        (kind === "read" || (WRITE_LETTERS[family] as readonly string[]).includes(letter)) &&
        (only === undefined || only.includes(letter)),
    )
    .map(([role]) => CAHIER_TO_CONTRACT[role]!);
  // A visitor gets in, so does everyone: the contract says `public` and nothing else on such a route.
  if (allowed.includes("public")) return ["public"];
  return [...new Set(allowed)];
}

/**
 * What the cahier allows on an operation: the union over every row that maps it, plus its `EXTRA_ROLES`.
 * Roles in `PENDING_ROLES` cannot be in the contract, so they are left out.
 */
export function cahierRoles(operationId: string): string[] {
  const roles = new Set<string>();
  for (const row of ROWS)
    for (const mapped of row.operations)
      if (mapped.id === operationId)
        for (const r of rowRoles(row, mapped.kind, mapped.only)) roles.add(r);
  for (const e of EXTRA_ROLES[operationId] ?? []) roles.add(e.role);
  for (const [role, ids] of Object.entries(NO_SESSION_ROLES))
    if (ids.includes(operationId)) roles.add(role);
  const pending = new Set(Object.keys(PENDING_ROLES).map((k) => CAHIER_TO_CONTRACT[k]!));
  const out = [...roles].filter((r) => !pending.has(r));
  return out.includes("public") ? ["public"] : out.sort();
}

/** Every operation that at least one row maps, with the rows that map it. */
export function mappedOperations(): Map<string, { rows: string[]; kinds: Set<Kind> }> {
  const out = new Map<string, { rows: string[]; kinds: Set<Kind> }>();
  for (const row of ROWS)
    for (const m of row.operations) {
      const entry = out.get(m.id) ?? { rows: [], kinds: new Set<Kind>() };
      entry.rows.push(row.id);
      entry.kinds.add(m.kind);
      out.set(m.id, entry);
    }
  return out;
}
