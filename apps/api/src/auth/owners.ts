import { type Actor, OwnerCheck } from "../http/session.ts";
import type { Operation } from "../http/tokens.ts";

/**
 * The operations of PR 4a that act on the caller's own profile. Anything else is refused until its PR binds a check. GH-182:
 * getMyBalance reads what the caller owes (core.return_balance and core.amount_due under the caller's login and RLS). #213: the two
 * e-mail routes act on the caller's own account (the code is bound to them, the definer reads the session's account).
 */
const OWN_PROFILE = new Set([
  "deleteSession",
  "getMe",
  "updateMe",
  "closeMe",
  "getMyBalance",
  "createMyClosingCode",
  "createMyEmailCheck",
  "setMyEmail",
  // FE-13: the caller's own browsers (the definers of 0135 take the account from the session).
  "getMyPushSettings",
  "createMyPushSubscription",
  "deleteMyPushSubscription",
  // APP-04: the caller's own app devices (0160).
  "getMyPushDeviceSettings",
  "createMyPushDevice",
  "deleteMyPushDevice",
]);

/**
 * The public pricing routes (issue #10, FE-10). A public route never reaches the owner check (the guard
 * skips it), but each is listed so a staff session that calls one is never answered 404 by mistake.
 */
const PRICING = new Set([
  "listServices",
  "listZoneOutlines",
  "getHeadOffice",
  "createZoneCheck",
  "createQuote",
  "getQuote",
  "createAddressSearch", // CMD-02: public, reads the zones only
]);

/**
 * The order routes of GH-22. The check is the RLS: a read goes through the actor's own login, so an owner sees only their own
 * orders and the service answers 404 for any other (R202, regles.md:153). Cancel and confirm (4b-2b) ask `core.lock_order`, which checks
 * the stored account and the owner or the staff role itself and answers "not found" for any other.
 */
const ORDERS = new Set([
  "createOrder",
  "listOrders",
  "getOrder",
  "getOrderSlip", // CLX1: the same read, printed
  "getOrderCopy", // CMD-11: the same scope, read by the RLS
  "listRecurringOrders", // CMD-11: the owner's rows only (RLS of 0181); BO-10, DR03: staff read one customer's (RLS of 0193)
  "createRecurringOrder", // CMD-11: this one and the next four are the owner's alone, another's is 404
  "getRecurringOrder",
  "stopRecurringOrder",
  "orderRecurringDay",
  "skipRecurringDay",
  "getOrderProofs", // SUI-05: the sender only, checked by the definers of 0085
  "getProofImage",
  "getOrderRating", // ESP-07: the sender only, checked by the definers of 0145
  "rateOrder",
  "getOrderDriver", // SUI-06: the sender only, checked by the definer of 0151
  "getOrderCashReceipts", // LIV-08: the sender only, checked by the definer of 0166
  "getOrderChat", // ESP-07: the sender only, checked by the definers of 0157
  "readOrderChat",
  "sendOrderChatMessage",
  "createOrderCall", // SUI-08: the sender only, checked by the definer of 0206
  "listOrderNotes", // ZB7: staff only (the contract roles), and the definers of 0186 read the stored role
  "createOrderNote",
  "cancelOrder",
  "answerWeightPrice", // RA9 (R208): the members of the company that owns the order (the definer)
  "confirmOrder",
  "editOrder",
]);

/**
 * The address book and the saved recipients of GH-122. The check is the RLS (an owner sees only their own rows; the repo answers "not
 * found" for any other, Q1), like the orders.
 */
const ADDRESS_BOOK = new Set([
  "listAddresses",
  "createAddress",
  "updateAddress",
  "deleteAddress",
  "listRecipients",
  "createRecipient",
  "updateRecipient",
  "deleteRecipient",
]);

/**
 * The client's claims of GH-24. The check is the RLS and the definers: a read goes through the actor's own login (the order's current owner
 * or company), and create, reply and reopen ask the definers of 0031, which read the stored account and answer "not found" for any other.
 */
const CLAIMS = new Set([
  "createTicket",
  "listTickets",
  "getTicket",
  "createTicketMessage",
  "reopenTicket",
  // GH-413: the upload is the caller's own (0110 binds it to them); the read is the definer's, by the stored role.
  "createTicketAttachment",
  "getTicketAttachment",
  // BO-12, DR21: the staff's, checked by the definers of 0088 (the stored role, and an agent's own scope).
  "listTicketQueue",
  "listTicketAssignees",
  "getStaffTicket",
  "getTicketProofs", // BO-12 A16: the definers of 0091, the claim's order only
  "getTicketProofImage",
  "updateTicket",
  "listTicketTemplates",
  "createTicketTemplate",
  "updateTicketTemplate",
]);

/**
 * The public contact form of GH-27 (FE-06) and its captcha. Like the pricing routes, a public route never reaches the owner check; they
 * are listed so the list stays the whole map of the contract.
 */
const CONTACT = new Set([
  "getCaptchaChallenge",
  "createContactRequest",
  // GH-62: public too; the upload token is the proof, checked by the definers of 0121.
  "startDriverApplication",
  "addDriverApplicationDocument",
  "createDriverApplication",
]);

/**
 * The staff moves of dispatch and incidents (GH-26, 26a). Staff routes: the contract roles say who may call them and the definers
 * (`core.lock_parcel`, `core.lock_loss`) check the stored role and answer "not found" for any other.
 */
const DISPATCH = new Set([
  "declareLoss",
  "validateLoss",
  "retryParcel",
  "foundParcel",
  "returnParcel",
  // INV4 (R501, R606): the hand-back to the sender; the contract roles and `core.lock_parcel` decide.
  "handBackParcel",
  // BOR5 (R505, DR10): the decision on a failed pickup's fee; the contract roles and `core.decide_pickup_fee` (stored role) decide.
  "decidePickupFee",
  "assignMission",
  "unassignMission",
  "rescheduleOrder",
  "getDriverProfile",
  "updateDriverProfile",
  // GH-293: the queue and the drivers list; the definers read the stored role (DR07, DR08) and answer 403 or 404 themselves.
  "listDispatchQueue",
  "listDispatchDrivers",
  // BOR1 (DR07): the live map and its outlines, the whole fleet, no owner.
  "getDispatchMap",
  "listDispatchZones",
  // GH-230 slice 4 (BO-09, DR09): the parcel queue; the definer reads the stored role.
  "listParcels",
  // BOR6 (BO-08, DR09, DR10, #443): one parcel, the depot, the scale and the open offers; the definers read the stored role.
  "getParcel",
  "receiveParcel",
  "weighParcel",
  "validateDelivery", // LIV-07 (0111): the definer reads the stored role (agent, operations, admin)
  "listDispatchOffers",
  // BO-15 (XA6): why automatic dispatch chose; `core.dispatch_choices` checks the stored role and answers 404 for an unknown order.
  "listDispatchChoices",
  // BO-15 (ZA6): pause and resume automatic dispatch; the definers of 0189 check the stored role, an unknown pause is 404.
  "pauseAutoDispatch",
  "resumeAutoDispatch",
  // BO-15 (A07): the rounds; the definers of 0138 check the stored role and answer 404 for an unknown or canceled round.
  "listRounds",
  "createRound",
  "getRound",
  "updateRound",
  "cancelRound",
  "listRoundDrivers",
  "assignRound",
  // GES-09 (A07): the recurring rounds; the definers of 0146 check the stored role and answer 404 for an unknown or stopped one.
  "listRecurringRounds",
  "createRecurringRound",
  "updateRecurringRound",
  "stopRecurringRound",
  "listDueRecurringRounds",
  "listRecurringRoundMerchants",
  // BOR5 (R505, DR09): the failed pickups; `core.failed_pickups` checks the stored role.
  "listFailedPickups",
]);

/**
 * ADM6 (BO-13, DR18): the delivery zones, a resource of the platform and of nobody. The contract roles say who may call; the definers of 0084
 * check the STORED role for the map and the writes.
 */
const ZONES = new Set(["listZones", "getZonesMap", "listZoneLoads", "createZone", "updateZone"]);

/**
 * GES-03 (DR19): the vehicles, a resource of the platform and of nobody. The contract roles say who may call; the definers of 0142 check
 * the STORED role.
 */
const VEHICLES = new Set(["listVehicles", "createVehicle", "getVehicle", "updateVehicle"]);

/**
 * GES-07 (DR19, DR31): the mileage, maintenance, equipment and expenses of the fleet, resources of the platform. The contract roles say who may
 * call; the definers of 0149 check the STORED role.
 */
const FLEET = new Set([
  "listVehicleMileage",
  "addVehicleMileage",
  "removeVehicleMileage",
  "listVehicleMaintenance",
  "createVehicleMaintenance",
  "updateVehicleMaintenance",
  "removeVehicleMaintenance",
  "listEquipment",
  "createEquipment",
  "updateEquipment",
  "listFleetExpenses",
  "createFleetExpense",
  "getFleetExpense",
  "updateFleetExpense",
  "removeFleetExpense",
  // GES-10: the definers of 0180 check the STORED role.
  "listSupplierPurchases",
  "createSupplierPurchase",
  "getSupplierPurchase",
  "updateSupplierPurchase",
  "removeSupplierPurchase",
]);

/**
 * GES-06 (DR36): the HR files, leave and clocking, resources of the platform. The contract roles say who may call; the definers of 0153 check
 * the STORED role (RH writes, Direction and RH read).
 */
const STAFF_FILES = new Set([
  "listStaffFiles",
  "createStaffFile",
  "getStaffFile",
  "updateStaffFile",
  "listStaffFileAccounts",
  "listStaffLeaves",
  "createStaffLeave",
  "updateStaffLeave",
  "listStaffShifts",
  "createStaffShift",
  "updateStaffShift",
  "removeStaffShift",
  "getStaffHours",
]);

/**
 * The back-office dashboard (GH-26, 26d, BO-01). Read only, no resource of someone else: the contract roles say who may call it and the
 * service reads through the staff definer (`core.dashboard`), which checks the stored role.
 */
// `getDashboardMoney` too: company totals (DR02), checked again by `DashboardMoneyService` and by `gestion.indicators`.
const DASHBOARD = new Set(["getDashboard", "getDashboardMoney"]);

/**
 * BOR9, XB3 and XB12 (BO-17, DR32), BOR10 (GES-04, DR02) and RB1 (R706): figures over the whole platform. `core.orders_report`,
 * `core.drivers_report`, `core.delays_report`, `core.results_report_missions`, `core.results_report_orders`, `core.customers_report`, `core.satisfaction_report`, `gestion.indicators`,
 * `gestion.indicators_breakdown`, `gestion.weekly_control` and `gestion.check_week` check the role again. XA9 (GES-05): the same for the journals and the ledger, checked
 * again by `gestion.ledger_reader`. XA10: the trial balance and the month closing, checked again by the definers of 0143.
 */
const REPORTS = new Set([
  "getOrdersReport",
  "getDriversReport",
  "getDelaysReport",
  "getResultsReport",
  "getCustomersReport",
  "getSatisfactionReport",
  // XB4: prints the tables sent; nothing of anyone is read.
  "createReportPdf",
  "getIndicators",
  "getIndicatorsBreakdown",
  "getAccountingJournal",
  "getAccountingLedger",
  "getAccountingBalance",
  "listAccountingMonths",
  "closeAccountingMonth",
  "reopenAccountingMonth",
  "getWeeklyControl",
  "checkWeeklyControl",
]);

/**
 * INV1 (FIN-01, DR25, EX09): the invoices. The contract roles say who may call; the check is the RLS of `gestion.invoices` (a customer sees
 * their own account's or their company's, the finance staff see all), and the repo answers "not found" for any other.
 */
const INVOICES = new Set([
  "listInvoices",
  "getInvoice",
  "getInvoiceTotals", // RA17: the totals above the list; the service refuses a customer
  // INV2 (R803): the credit notes; the definers of 0065 read the stored role and the RLS view (finance staff), and answer "not found" otherwise.
  "proposeCreditNote",
  "approveCreditNote",
  "issueCreditNote",
  "resendCreditNote",
  // INV7 (ESP-05): the PDFs, the scope of reading the invoice: the RLS of 0063 and 0070 shows nothing else, and the repo answers "not found".
  "getInvoicePdf",
  "getInvoiceReceipt",
  "getCreditNotePdf",
  // INV5 (FIN-04, DR25): the list of the credit notes; the RLS of `gestion.credit_notes` is the check (the finance staff, customer service, operations).
  "listCreditNotes",
  // MER2 (FIN-02): the monthly drafts. The check is the RLS of 0072 (finance staff) and, to issue, the definer's (the stored accountant).
  "listInvoiceDrafts",
  "getInvoiceDraft",
  "issueInvoiceDraft",
]);

/**
 * INV3 (FIN-05, R608, DR26): the offline payments. The contract roles say who may call (the accountant); the definers of 0067 check the STORED role
 * again (42501) and answer "not found" for an unknown payment.
 */
// INV4 (R606): `createRefund` is the accountant's too; `gestion.create_refund` checks the stored role. ZA1: so is `listInvoiceRefunds`, and
// `gestion.invoice_refunds` checks it.
// INV6 (FIN-09): `exportAccounting` reads under the actor; the contract lets only the accountant in (the RLS of refunds too; since 0070 a customer
// also reads the payments of their own invoice, for the receipt; no other staff role reads any).
const PAYMENTS = new Set([
  "createPayment",
  "listPayments",
  "cancelPayment",
  "createRefund",
  "listInvoiceRefunds",
  "exportAccounting",
  // INV5 (FIN-05, DR26): the proof; `attach_payment_proof` and `payment_proof_file` check the stored role (the accountant) and answer 404 otherwise.
  "uploadPaymentProof",
  "getPaymentProof",
]);
/**
 * MER1 (PRO-01, R104): the contracts of the merchants. The contract roles say who may call; the check is the RLS of `core.contracts` (a member sees
 * its own company's, the commercial staff see all; H5: `listContracts` refuses a `user` in the service, above the RLS) and the definers of 0068, which read the stored role and answer "not found" otherwise.
 * MER3 (PRO-05, R211): the outstanding balance, checked by `core.credit_balance` (0074): a merchant reads its own company's only.
 */
const CONTRACTS = new Set([
  "listContracts",
  "createContract",
  "approveContract",
  "getCreditBalance",
]);

/**
 * ADM2 (GES-01, DR14, DR15, DR17): the price grids. Staff only; the check is the RLS of `core.price_lists` (0083) and, for the two steps, the
 * definers, which read the stored role.
 */
const PRICE_LISTS = new Set([
  "listPriceLists",
  "createPriceList",
  "approvePriceList",
  // BO-14 (XB5): reads the grids under that RLS, and the orders by the definer `core.orders_to_simulate` (0140), which reads the stored role.
  "createPriceSimulation",
]);

/**
 * GES-10 (YB3): the merchant quotes. Staff only; the check is the RLS of `core.merchant_quotes` (0179) and, for the four steps, the definers,
 * which read the stored role.
 */
const MERCHANT_QUOTES = new Set([
  "listMerchantQuotes",
  "getMerchantQuote",
  "getMerchantQuotePdf",
  "createMerchantQuote",
  "approveMerchantQuote",
  "closeMerchantQuote",
  "contractMerchantQuote",
]);

/**
 * CMD-10 (XA2): the promo codes. Staff only; the check is the RLS of `core.promo_codes` (0131) and, for the three steps, the definers,
 * which read the stored role.
 */
const PROMO_CODES = new Set([
  "listPromoCodes",
  "createPromoCode",
  "approvePromoCode",
  "stopPromoCode",
]);

/**
 * BO-18 (YB1): the campaigns. Staff only; the check is the RLS of `core.campaigns` (0172) and the definers, which read the stored role.
 * The way out of a message is public: the token is the proof.
 */
const CAMPAIGNS = new Set([
  "listCampaigns",
  "createCampaign",
  "getCampaignReach",
  "approveCampaign",
  "stopCampaign",
  "createOfferOptOut",
  "openOfferOptOut",
  "oneClickOfferOptOut",
]);

/** #32: the error a browser or an app reports. Public, and nothing to own. */
const CLIENT_ERRORS = new Set(["reportClientError"]);

/**
 * FIN-11 (YB2, DR26): the bank statements. The accountant only; the definers of 0176 read the stored role and answer "not found" for an
 * unknown id.
 */
const BANK = new Set([
  "listBankStatements",
  "importBankStatement",
  "removeBankStatement",
  "listBankLines",
  "listBankLineCandidates",
  "matchBankLine",
  "setAsideBankLine",
  "reopenBankLine",
]);

/**
 * ADM3 (DR34, CC3): the ceilings, rates and thresholds. Staff only; the check is the RLS of `gestion.setting_changes` (0086) and, for the two
 * steps, the definers, which read the stored role.
 */
const SETTINGS = new Set([
  "listSettings",
  "listSettingChanges",
  "createSettingChange",
  "approveSettingChange",
  "refuseSettingChange",
  "withdrawSettingChange",
]);

/**
 * ADM4 (CMD-04, R207, DR14, DR15): the surcharges, a setting of the platform and of nobody. The contract roles say who may call; the definer of
 * 0092 reads the stored role for the switch.
 */
const SURCHARGES = new Set(["listSurcharges", "updateSurcharge"]);

/**
 * MER5 (PRO-02, EX08): the order imports. A merchant only; the RLS of `core.order_imports` (the company's own rows) answers 404 for another
 * company's report.
 */
const IMPORTS = new Set(["createOrderImport", "getOrderImport"]);

/**
 * MER8 (PRO-06): the parcel labels. A merchant is kept to their own orders by the RLS and the company in the read, 404 for any other; the DR10
 * roles (BO-08) print any order, under the RLS of their role.
 */
const LABELS = new Set(["getParcelLabels"]);

/**
 * MER4 (FIN-08, EX11, DR30): the weekly COD payouts. The contract roles say who may call; the check is the RLS of 0075 (a merchant sees its own
 * company's) and, to prepare or transfer, the definers, which read the stored accountant. The balance (MER9) is a definer of 0077 that
 * reads the stored role.
 */
const COD_PAYOUTS = new Set([
  "listCodPayouts",
  "createCodPayout",
  "getCodPayout",
  "getCodPayoutPdf", // MER7: the same read, printed
  "getMerchantDashboard", // MER7: `gestion.merchant_dashboard` (0079) reads the company from the session and refuses any other role
  "transferCodPayout",
  "getCodBalance",
]);

/** PRO-09: the merchant's returns. `gestion.returns_analysis` (0178) reads the company from the session and refuses any other role. */
const RETURNS = new Set(["getReturnsAnalysis"]);

/** MER9 (BO-10, DR12, PRO-01): the company reads. The check is the RLS of `core.companies` (0001): the staff who read customers see all, a merchant its own. */
const COMPANIES = new Set(["listCompanies", "getCompany", "getMyCompany", "updateMyCompany"]);

/** RA7 (BO-01): the alerts of staff; 0113 keeps every read and write to the alerts of the caller's role (`core.own_staff_alerts`). */
const ALERTS = new Set(["listStaffAlerts", "updateStaffAlert"]);

/** ADM1 (R805, DR35): the audit log. The check is the RLS of `gestion.audit_events` and `gestion.audit_seals` (management and admin). */
const AUDIT = new Set(["listAuditEvents", "getAuditIntegrity", "listAuditFilters"]);

/**
 * GH-234 (C3): the cash sessions (FIN-06). The contract roles say who may call; the check is the database: the RLS of `cash_sessions`
 * (a driver sees their own, staff who read cash see all), `read_cash_session` and the step definers read the stored role and answer "not found"
 * for a session the caller may not see (EX17), 42501 for a role that does not do the step (DR28, DR29).
 */
const CASH = new Set([
  "listCashSessions",
  "getCashSession",
  "declareCashHandover",
  "enterMissionCash", // LIV-08: `enter_mission_cash` reads the driver from the actor and answers 404 for another driver's mission
  "countCashSession",
  "confirmCashCount",
  "resolveCashGap",
  // RB4 (BO-11, DR27): `gestion.driver_cash` reads the stored role and answers 403 or 404 itself.
  "getDriverCash",
]);

/**
 * GH-205 DA1: the driver's session and the phones (DR19, DR20). The check is the database: `driver_me` answers only the caller's own row,
 * the RLS of `driver_devices` lists a driver's own phones (all for Logistique and Admin), and `remove_driver_device` reads the stored
 * role and the owner itself and answers "not found" for another driver's phone.
 */
const DRIVER = new Set([
  "getDriverSession",
  "getDriverDevice",
  "createDriverSession",
  "listDevices",
  "deleteDevice",
  // BO-11 (#189): the definers of 0106 read the stored role themselves.
  "listDrivers",
  "getDriver",
  "createDriver",
  "openDriverPhoneRegistration",
  // ZB3 (BO-11): the definers of 0185 read the stored role (DR19) themselves.
  "cancelDriverPhoneRegistration",
  "updateDriver",
  "closeDriverAccess",
  "closeUnreachableDriver",
  "reopenDriverAccess",
  // GH-62: the definers of 0121 read the stored role themselves.
  "listDriverApplications",
  "getDriverApplication",
  "getDriverApplicationDocument",
  "acceptDriverApplication",
  "refuseDriverApplication",
  // RB4 (BO-11): `core.driver_performance` reads the stored role (DR19) and answers 404 itself.
  "getDriverPerformance",
  // ESP-07: `core.driver_ratings` reads the stored role (DR19) and answers 404 itself.
  "getDriverRatings",
  // LIV-11: `core.driver_planning` and `core.set_driver_shifts` read the stored role (DR19) and answer 404 themselves.
  "getDriverPlanningForStaff",
  "setDriverWeeklyHours",
]);

/**
 * GH-205 DA2: the driver's availability (LIV-02). The check is the database: the read is the caller's own row under the RLS, and
 * `set_driver_duty` takes the driver from the request's actor and reads the stored account itself.
 */
const DUTY = new Set(["getDriverDuty", "setDriverDuty"]);

/**
 * LIV-01: the change of the PIN. There is no parameter: `driver_pin_hash` and `change_driver_pin` take the driver from the request's
 * actor, and the phone is the one the session is bound to.
 */
const PIN = new Set(["changeDriverPin"]);

/**
 * GH-205 DA3: the driver's missions (LIV-03, LIV-04). The check is the database: every definer reads the driver from the request's actor
 * and the stored account, and another driver's mission is "not found" (EX14).
 */
const MISSIONS = new Set([
  "listMissions",
  // LIV-11 (0154): the history, the planning and the days a driver cannot work are the caller's own (`core.own_driver`).
  "getDriverHistory",
  "getDriverHistoryDay",
  "getDriverPlanning",
  // ZC8 (0190): the caller's own vehicle and papers.
  "getDriverOwnVehicle",
  "setDriverUnavailableDays",
  "acceptMission",
  "refuseMission",
  "createMissionEvent",
  "createParcelProof", // GH-230 (LIV-06): the definer finds the parcel only through the caller's own delivery mission, else 404
  "requestAgentValidation", // LIV-07 (0111): the same
  // ESP-07 (0157): the chat of the driver's own delivery mission, else 404.
  "getMissionChat",
  "readMissionChat",
  "sendMissionChatMessage",
  "createMissionCall", // SUI-08: the driver's own mission, checked by the definer of 0206
]);

/**
 * GH-293 (LIV-02, LIV-10, R305): the driver's positions. The check is the database: `record_positions` takes the driver from the request's
 * actor, reads the stored account, and writes only that driver's own points (nobody reads one back).
 */
const POSITIONS = new Set(["createPositions"]);

/**
 * GH-230 (LIV-10, R502): the failure photo. The check is the database, as for the missions: `create_mission_photo` reads the driver from
 * the request's actor and answers "not found" for another driver's mission; `photo_file` checks the staff role itself and answers "not found"
 * for an unknown photo. The roles are the contract's (the guard).
 */
const PHOTOS = new Set(["createMissionPhoto", "getPhoto"]);

/**
 * GH-221 (P2a, BO-04, DR12): the phone order's lookup of a customer. The check is the definer `core.find_customer`: it reads the STORED role
 * (Agent, Operations, Admin), answers only an active customer or merchant account, and writes the lookup to the audit log. The code of a new
 * caller (R102) is the same: the definers of 0171 read the stored role.
 */
const STAFF_LOOKUP = new Set(["findCustomer", "sendCustomerPhoneCode", "verifyCustomerPhoneCode"]);

/**
 * MER6 (PRO-01, PRO-03, EX12): the team and the pickup points. The check is the database: the definers of 0076 and the RLS answer "not found"
 * for another company.
 */
const TEAM = new Set([
  "listTeamMembers",
  "inviteTeamMember",
  "updateTeamMember",
  "removeTeamMember",
  "listPickupPoints",
  "createPickupPoint",
  "updatePickupPoint",
  "setDefaultPickupPoint",
  "deletePickupPoint",
]);

/**
 * ADM5 (DR33, DR34): the staff accounts and the role changes. The check is the database: the definers of 0089 read the STORED role (admin, or
 * management to approve) and answer "not found" for an account that is no staff member. The two routes of the invited person are public.
 */
const STAFF_USERS = new Set([
  "listStaffUsers",
  "createStaffUser",
  "updateStaffUser",
  "resendStaffInvitation",
  "listRoleChanges",
  "approveRoleChange",
  "refuseRoleChange",
  "openStaffInvitation",
  "acceptStaffInvitation",
]);

/**
 * BOR7 (BO-10, DR12, DR13): the customer records. Staff only; the check is the database: the definers of 0095 read the role (the stored one
 * for the writes) and answer "not found" for a record that is no customer.
 */
const CUSTOMER_RECORDS = new Set([
  "listCustomerRecords",
  "createCustomerRecord",
  "getCustomerRecord",
  "updateCustomerRecord",
  "suspendCustomerRecord",
  "closeFormerMember",
  "reopenCustomerRecord",
]);

/**
 * GES-02 (DR31): the documents library. Who reads, adds and removes each document is its definers', by the STORED role (0133), which answer
 * "not found" for a document the caller may not read. The roles of each route are the contract's (the guard).
 */
const DOCUMENTS = new Set([
  "listDocuments",
  "getDocumentFile",
  "createDocument",
  "removeDocument",
  "listDocumentLinks",
]);

/**
 * XA3 (PRO-07, EX13): the API keys and the partner orders. The check is the database: the definers of 0152 (the company of the session or
 * of the key) and the RLS of the orders and of the test orders, which answer "not found" for another company. XA4: the webhooks, the
 * definers of 0156.
 */
const PARTNER = new Set([
  "listApiKeys",
  "createApiKey",
  "revokeApiKey",
  "listTestOrders",
  "createPartnerOrder",
  "answerPartnerWeightPrice",
  "listPartnerOrders",
  "getPartnerOrder",
  "listWebhooks",
  "createWebhook",
  "deleteWebhook",
  "listPartnerWebhooks",
  "createPartnerWebhook",
  "deletePartnerWebhook",
]);

/** Deny by default: an operation with no rule here is 404 for every signed-in actor. */
export class AuthOwners extends OwnerCheck {
  override async allows(_actor: Actor, operation: Operation): Promise<boolean> {
    const id = (operation as { operationId?: string }).operationId ?? "";
    return (
      OWN_PROFILE.has(id) ||
      TEAM.has(id) ||
      STAFF_USERS.has(id) ||
      CUSTOMER_RECORDS.has(id) ||
      AUDIT.has(id) ||
      ALERTS.has(id) ||
      PRICING.has(id) ||
      ORDERS.has(id) ||
      ADDRESS_BOOK.has(id) ||
      CLAIMS.has(id) ||
      CONTACT.has(id) ||
      DISPATCH.has(id) ||
      DASHBOARD.has(id) ||
      REPORTS.has(id) ||
      ZONES.has(id) ||
      VEHICLES.has(id) ||
      FLEET.has(id) ||
      STAFF_FILES.has(id) ||
      COMPANIES.has(id) ||
      DRIVER.has(id) ||
      POSITIONS.has(id) ||
      DUTY.has(id) ||
      PIN.has(id) ||
      CASH.has(id) ||
      INVOICES.has(id) ||
      PAYMENTS.has(id) ||
      CONTRACTS.has(id) ||
      PRICE_LISTS.has(id) ||
      PROMO_CODES.has(id) ||
      MERCHANT_QUOTES.has(id) ||
      CAMPAIGNS.has(id) ||
      CLIENT_ERRORS.has(id) ||
      BANK.has(id) ||
      SETTINGS.has(id) ||
      SURCHARGES.has(id) ||
      IMPORTS.has(id) ||
      LABELS.has(id) ||
      COD_PAYOUTS.has(id) ||
      RETURNS.has(id) ||
      MISSIONS.has(id) ||
      PHOTOS.has(id) ||
      STAFF_LOOKUP.has(id) ||
      DOCUMENTS.has(id) ||
      PARTNER.has(id)
    );
  }
}
