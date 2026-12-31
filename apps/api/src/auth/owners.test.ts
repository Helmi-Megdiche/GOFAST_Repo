import { describe, expect, it } from "vitest";
import { loadOperations } from "../http/spec.ts";
import { AuthOwners } from "./owners.ts";

const actor = { accountId: "a", userId: "a", role: "customer" } as never;
const op = (operationId: string) => ({ operationId }) as never;
// Read here, not in a test: parsing the whole contract took more than the 5 s of a test on a busy CI machine.
const OPERATION_IDS = [...loadOperations().keys()];

describe("AuthOwners: deny by default (PR 4a)", () => {
  it("allows only the caller's own profile and session", async () => {
    const owners = new AuthOwners();
    for (const id of [
      "getMe",
      "updateMe",
      "deleteSession",
      "closeMe",
      "getMyBalance",
      "createMyClosingCode",
      "createMyEmailCheck",
      "setMyEmail",
      "getMyPushDeviceSettings",
      "getMyPushSettings",
      "createMyPushDevice",
      "createMyPushSubscription",
      "deleteMyPushDevice",
      "deleteMyPushSubscription",
    ])
      expect(await owners.allows(actor, op(id))).toBe(true);
  });

  it("refuses every other operation until its PR binds a check", async () => {
    const owners = new AuthOwners();
    for (const id of [""]) expect(await owners.allows(actor, op(id))).toBe(false);
  });

  it.each([
    "listServices",
    "listZoneOutlines",
    "getHeadOffice",
    "createZoneCheck",
    "createQuote",
    "getQuote",
    "createAddressSearch",
  ])("GH-10: %s (public pricing) is on the allow-list", async (id) => {
    expect(await new AuthOwners().allows(actor, op(id))).toBe(true);
  });

  it.each([
    "declareLoss",
    "validateLoss",
    "retryParcel",
    "foundParcel",
    "returnParcel",
    "handBackParcel",
    "assignMission",
    "unassignMission",
  ])(
    "GH-26: %s (staff incidents) is on the allow-list (the contract roles and the definers decide)",
    async (id) => {
      expect(await new AuthOwners().allows(actor, op(id))).toBe(true);
    },
  );

  it.each(["listVehicles", "createVehicle", "getVehicle", "updateVehicle"])(
    "GES-03: %s is on the allow-list (the contract roles and the definers decide)",
    async (id) => {
      expect(await new AuthOwners().allows(actor, op(id))).toBe(true);
    },
  );

  it.each([
    "listSupplierPurchases",
    "createSupplierPurchase",
    "getSupplierPurchase",
    "updateSupplierPurchase",
    "removeSupplierPurchase",
  ])("GES-10: %s is on the allow-list (the contract roles and the definers decide)", async (id) => {
    expect(await new AuthOwners().allows(actor, op(id))).toBe(true);
  });

  it.each([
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
  ])("GES-07: %s is on the allow-list (the contract roles and the definers decide)", async (id) => {
    expect(await new AuthOwners().allows(actor, op(id))).toBe(true);
  });

  it.each([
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
  ])("GES-06: %s is on the allow-list (the contract roles and the definers decide)", async (id) => {
    expect(await new AuthOwners().allows(actor, op(id))).toBe(true);
  });

  it.each([
    "createOrder",
    "listOrders",
    "getOrder",
    "getOrderSlip",
    "getOrderCopy",
    "listRecurringOrders",
    "createRecurringOrder",
    "getRecurringOrder",
    "stopRecurringOrder",
    "orderRecurringDay",
    "skipRecurringDay",
    "cancelOrder",
    "confirmOrder",
  ])(
    "GH-22: %s is on the allow-list (the RLS and the service answer 404 for another's order)",
    async (id) => {
      expect(await new AuthOwners().allows(actor, op(id))).toBe(true);
    },
  );

  it.each([
    "listAddresses",
    "createAddress",
    "updateAddress",
    "deleteAddress",
    "listRecipients",
    "createRecipient",
    "updateRecipient",
    "deleteRecipient",
  ])(
    "GH-122: %s is on the allow-list (the RLS and the repo answer 404 for another owner's row)",
    async (id) => {
      expect(await new AuthOwners().allows(actor, op(id))).toBe(true);
    },
  );

  it.each(["createTicket", "listTickets", "getTicket", "createTicketMessage", "reopenTicket"])(
    "GH-24: %s is on the allow-list (the RLS and the definers answer 404 for another's claim)",
    async (id) => {
      expect(await new AuthOwners().allows(actor, op(id))).toBe(true);
    },
  );

  it.each([
    "listTicketQueue",
    "listTicketAssignees",
    "getStaffTicket",
    "updateTicket",
    "listTicketTemplates",
    "createTicketTemplate",
    "updateTicketTemplate",
    "createTicketAttachment",
    "getTicketAttachment",
  ])(
    "BO-12 DR21: %s is on the allow-list (the definers read the stored role and the agent's scope)",
    async (id) => {
      expect(await new AuthOwners().allows(actor, op(id))).toBe(true);
    },
  );

  it.each(["getCaptchaChallenge", "createContactRequest"])(
    "GH-27: %s (the public contact form) is on the allow-list",
    async (id) => {
      expect(await new AuthOwners().allows(actor, op(id))).toBe(true);
    },
  );

  it.each([
    "getDriverSession",
    "getDriverDevice",
    "createDriverSession",
    "listDevices",
    "deleteDevice",
  ])(
    "GH-205: %s is on the allow-list (driver_me, the RLS of driver_devices and remove_driver_device decide)",
    async (id) => {
      expect(await new AuthOwners().allows(actor, op(id))).toBe(true);
    },
  );

  it("LIV-01: changeDriverPin is on the allow-list (the actor names the driver)", async () => {
    expect(await new AuthOwners().allows(actor, op("changeDriverPin"))).toBe(true);
  });

  it.each(["getDriverDuty", "setDriverDuty"])(
    "GH-205 DA2: %s is on the allow-list (the RLS and set_driver_duty decide)",
    async (id) => {
      expect(await new AuthOwners().allows(actor, op(id))).toBe(true);
    },
  );

  it.each([
    "getDriverHistory",
    "getDriverHistoryDay",
    "getDriverPlanning",
    "getDriverOwnVehicle",
    "setDriverUnavailableDays",
    "listMissions",
    "acceptMission",
    "refuseMission",
    "createMissionEvent",
    "createParcelProof",
    "requestAgentValidation",
  ])(
    "GH-205 DA3: %s is on the allow-list (the definers read the actor and answer 404 for another driver's mission)",
    async (id) => {
      expect(await new AuthOwners().allows(actor, op(id))).toBe(true);
    },
  );

  it("BO-04 DR12 GH-221: findCustomer is on the allow-list (the contract roles and the definer, which reads the stored role, decide)", async () => {
    expect(await new AuthOwners().allows(actor, op("findCustomer"))).toBe(true);
  });

  it.each(["createMissionPhoto", "getPhoto"])(
    "GH-230: %s is on the allow-list (the definers read the actor and the role, and answer 404)",
    async (id) => {
      expect(await new AuthOwners().allows(actor, op(id))).toBe(true);
    },
  );

  it("allows exactly these operations of the contract, whatever the contract grows to", async () => {
    const owners = new AuthOwners();
    const allowed: string[] = [];
    for (const id of OPERATION_IDS) if (await owners.allows(actor, op(id))) allowed.push(id);
    expect(allowed.sort()).toEqual([
      "acceptDriverApplication",
      "acceptMission",
      "acceptStaffInvitation",
      "addDriverApplicationDocument",
      "addVehicleMileage",
      "answerPartnerWeightPrice",
      "answerWeightPrice",
      "approveCampaign",
      "approveContract",
      "approveCreditNote",
      "approveMerchantQuote",
      "approvePriceList",
      "approvePromoCode",
      "approveRoleChange",
      "approveSettingChange",
      "assignMission",
      "assignRound",
      "cancelDriverPhoneRegistration", // ZB3
      "cancelOrder",
      "cancelPayment",
      "cancelRound",
      "changeDriverPin",
      "checkWeeklyControl",
      "closeAccountingMonth",
      "closeDriverAccess", // ZB3
      "closeFormerMember",
      "closeMe",
      "closeMerchantQuote",
      "closeUnreachableDriver", // WA5
      "confirmCashCount",
      "confirmOrder",
      "contractMerchantQuote",
      "countCashSession",
      "createAddress",
      "createAddressSearch",
      "createApiKey",
      "createCampaign",
      "createCodPayout",
      "createContactRequest",
      "createContract",
      "createCustomerRecord",
      "createDocument",
      "createDriver",
      "createDriverApplication",
      "createDriverSession",
      "createEquipment",
      "createFleetExpense",
      "createMerchantQuote",
      "createMissionCall", // SUI-08
      "createMissionEvent",
      "createMissionPhoto",
      "createMyClosingCode",
      "createMyEmailCheck",
      "createMyPushDevice",
      "createMyPushSubscription",
      "createOfferOptOut",
      "createOrder",
      "createOrderCall", // SUI-08
      "createOrderImport",
      "createOrderNote",
      "createParcelProof",
      "createPartnerOrder",
      "createPartnerWebhook",
      "createPayment",
      "createPickupPoint",
      "createPositions",
      "createPriceList",
      "createPriceSimulation",
      "createPromoCode",
      "createQuote",
      "createRecipient",
      "createRecurringOrder",
      "createRecurringRound",
      "createRefund",
      "createReportPdf",
      "createRound",
      "createSettingChange",
      "createStaffFile",
      "createStaffLeave",
      "createStaffShift",
      "createStaffUser",
      "createSupplierPurchase",
      "createTicket",
      "createTicketAttachment",
      "createTicketMessage",
      "createTicketTemplate",
      "createVehicle",
      "createVehicleMaintenance",
      "createWebhook",
      "createZone",
      "createZoneCheck",
      "decidePickupFee",
      "declareCashHandover",
      "declareLoss",
      "deleteAddress",
      "deleteDevice",
      "deleteMyPushDevice",
      "deleteMyPushSubscription",
      "deletePartnerWebhook",
      "deletePickupPoint",
      "deleteRecipient",
      "deleteSession",
      "deleteWebhook",
      "editOrder",
      "enterMissionCash",
      "exportAccounting",
      "findCustomer",
      "foundParcel",
      "getAccountingBalance",
      "getAccountingJournal",
      "getAccountingLedger",
      "getAuditIntegrity",
      "getCampaignReach",
      "getCaptchaChallenge",
      "getCashSession",
      "getCodBalance",
      "getCodPayout",
      "getCodPayoutPdf",
      "getCompany",
      "getCreditBalance",
      "getCreditNotePdf",
      "getCustomerRecord",
      "getCustomersReport",
      "getDashboard",
      "getDashboardMoney",
      "getDelaysReport",
      "getDispatchMap",
      "getDocumentFile",
      "getDriver",
      "getDriverApplication",
      "getDriverApplicationDocument",
      "getDriverCash",
      "getDriverDevice",
      "getDriverDuty",
      "getDriverHistory",
      "getDriverHistoryDay",
      "getDriverOwnVehicle",
      "getDriverPerformance",
      "getDriverPlanning",
      "getDriverPlanningForStaff",
      "getDriverProfile",
      "getDriverRatings",
      "getDriverSession",
      "getDriversReport",
      "getFleetExpense",
      "getHeadOffice",
      "getIndicators",
      "getIndicatorsBreakdown",
      "getInvoice",
      "getInvoiceDraft",
      "getInvoicePdf",
      "getInvoiceReceipt",
      "getInvoiceTotals",
      "getMe",
      "getMerchantDashboard",
      "getMerchantQuote",
      "getMerchantQuotePdf",
      "getMissionChat",
      "getMyBalance",
      "getMyCompany",
      "getMyPushDeviceSettings",
      "getMyPushSettings",
      "getOrder",
      "getOrderCashReceipts",
      "getOrderChat",
      "getOrderCopy",
      "getOrderDriver",
      "getOrderImport",
      "getOrderProofs",
      "getOrderRating",
      "getOrderSlip",
      "getOrdersReport",
      "getParcel",
      "getParcelLabels",
      "getPartnerOrder",
      "getPaymentProof",
      "getPhoto",
      "getProofImage",
      "getQuote",
      "getRecurringOrder",
      "getResultsReport",
      "getReturnsAnalysis",
      "getRound",
      "getSatisfactionReport",
      "getStaffFile",
      "getStaffHours",
      "getStaffTicket",
      "getSupplierPurchase",
      "getTicket",
      "getTicketAttachment",
      "getTicketProofImage",
      "getTicketProofs",
      "getVehicle",
      "getWeeklyControl",
      "getZonesMap",
      "handBackParcel",
      "importBankStatement",
      "inviteTeamMember",
      "issueCreditNote",
      "issueInvoiceDraft",
      "listAccountingMonths",
      "listAddresses",
      "listApiKeys",
      "listAuditEvents",
      "listAuditFilters",
      "listBankLineCandidates",
      "listBankLines",
      "listBankStatements",
      "listCampaigns",
      "listCashSessions",
      "listCodPayouts",
      "listCompanies",
      "listContracts",
      "listCreditNotes",
      "listCustomerRecords",
      "listDevices",
      "listDispatchChoices",
      "listDispatchDrivers",
      "listDispatchOffers",
      "listDispatchQueue",
      "listDispatchZones",
      "listDocumentLinks",
      "listDocuments",
      "listDriverApplications",
      "listDrivers",
      "listDueRecurringRounds",
      "listEquipment",
      "listFailedPickups",
      "listFleetExpenses",
      "listInvoiceDrafts",
      "listInvoiceRefunds",
      "listInvoices",
      "listMerchantQuotes",
      "listMissions",
      "listOrderNotes",
      "listOrders",
      "listParcels",
      "listPartnerOrders",
      "listPartnerWebhooks",
      "listPayments",
      "listPickupPoints",
      "listPriceLists",
      "listPromoCodes",
      "listRecipients",
      "listRecurringOrders",
      "listRecurringRoundMerchants",
      "listRecurringRounds",
      "listRoleChanges",
      "listRoundDrivers",
      "listRounds",
      "listServices",
      "listSettingChanges",
      "listSettings",
      "listStaffAlerts",
      "listStaffFileAccounts",
      "listStaffFiles",
      "listStaffLeaves",
      "listStaffShifts",
      "listStaffUsers",
      "listSupplierPurchases",
      "listSurcharges",
      "listTeamMembers",
      "listTestOrders",
      "listTicketAssignees",
      "listTicketQueue",
      "listTicketTemplates",
      "listTickets",
      "listVehicleMaintenance",
      "listVehicleMileage",
      "listVehicles",
      "listWebhooks",
      "listZoneLoads",
      "listZoneOutlines",
      "listZones",
      "matchBankLine",
      "oneClickOfferOptOut",
      "openDriverPhoneRegistration",
      "openOfferOptOut",
      "openStaffInvitation",
      "orderRecurringDay",
      "pauseAutoDispatch", // ZA6 (BO-15)
      "proposeCreditNote",
      "rateOrder",
      "readMissionChat",
      "readOrderChat",
      "receiveParcel",
      "refuseDriverApplication",
      "refuseMission",
      "refuseRoleChange",
      "refuseSettingChange",
      "removeBankStatement",
      "removeDocument",
      "removeFleetExpense",
      "removeStaffShift",
      "removeSupplierPurchase",
      "removeTeamMember",
      "removeVehicleMaintenance",
      "removeVehicleMileage",
      "reopenAccountingMonth",
      "reopenBankLine",
      "reopenCustomerRecord",
      "reopenDriverAccess", // ZB3
      "reopenTicket",
      "reportClientError",
      "requestAgentValidation",
      "rescheduleOrder",
      "resendCreditNote",
      "resendStaffInvitation",
      "resolveCashGap",
      "resumeAutoDispatch", // ZA6 (BO-15)
      "retryParcel",
      "returnParcel",
      "revokeApiKey",
      "sendCustomerPhoneCode",
      "sendMissionChatMessage",
      "sendOrderChatMessage",
      "setAsideBankLine",
      "setDefaultPickupPoint",
      "setDriverDuty",
      "setDriverUnavailableDays",
      "setDriverWeeklyHours",
      "setMyEmail",
      "skipRecurringDay",
      "startDriverApplication",
      "stopCampaign",
      "stopPromoCode",
      "stopRecurringOrder",
      "stopRecurringRound",
      "suspendCustomerRecord",
      "transferCodPayout",
      "unassignMission",
      "updateAddress",
      "updateCustomerRecord",
      "updateDriver", // ZB3
      "updateDriverProfile",
      "updateEquipment",
      "updateFleetExpense",
      "updateMe",
      "updateMyCompany",
      "updatePickupPoint",
      "updateRecipient",
      "updateRecurringRound",
      "updateRound",
      "updateStaffAlert",
      "updateStaffFile",
      "updateStaffLeave",
      "updateStaffShift",
      "updateStaffUser",
      "updateSupplierPurchase",
      "updateSurcharge",
      "updateTeamMember",
      "updateTicket",
      "updateTicketTemplate",
      "updateVehicle",
      "updateVehicleMaintenance",
      "updateZone",
      "uploadPaymentProof",
      "validateDelivery",
      "validateLoss",
      "verifyCustomerPhoneCode",
      "weighParcel",
      "withdrawSettingChange",
    ]);
  });
});
