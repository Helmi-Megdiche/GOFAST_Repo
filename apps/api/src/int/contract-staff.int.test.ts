import { describe, it } from "vitest";
import {
  c,
  managementSession,
  ORIGIN,
  schemathesis,
  startContractApi,
} from "./contract-harness.ts";

startContractApi();

describe("Schemathesis against the contract: zones, claims, accounts of staff and customers", () => {
  // ADM6: the zones admin, signed in as Logistique. A schema-valid outline with crossing sides is 400 and a taken name 409 (documented), so
  // `positive_data_acceptance` is off; `negative_data_rejection` too (the Cookie header is fixed).
  for (const [name, ids] of [
    ["the zone list and map", ["listZones", "getZonesMap"]],
    ["the zone writes", ["createZone", "updateZone"]],
  ] as const) {
    it(`finds no difference on ${name}, signed in`, async () => {
      await schemathesis(
        [...ids],
        ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
        [`Cookie: session=${c.logisticsCookie}`, `Origin: ${ORIGIN}`],
      );
    });
  }

  // GH-24: the claim routes, signed in as the customer who owns the example order (FG-7K4M-2QXP, the contract's example), so a generated
  // createTicket opens a claim (201) and the others meet it or a 404. A schema-valid category outside the list, or a blank message, answers
  // 400, so `positive_data_acceptance` is off as for the address book; `negative_data_rejection` too (the Cookie header is fixed). The
  // success paths, the rights and the states are in claims.int.test.ts.
  it("finds no difference on the claim routes, signed in", async () => {
    await schemathesis(
      ["createTicket", "listTickets", "getTicket", "createTicketMessage", "reopenTicket"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${c.sessionCookie}`, `Origin: ${ORIGIN}`],
    );
  });

  // BO-12: the staff claim routes, signed in as Service client, the two POSTs shared with customers included. A made-up reference is 404, a
  // blank text 400, a taken title or an assignee that is nobody 422, all documented, so `positive_data_acceptance` is off as above. The
  // success paths are in claims-staff.int.test.ts.
  for (const [name, ids] of [
    [
      "the staff claim queue and claims",
      ["listTicketQueue", "listTicketAssignees", "getStaffTicket", "updateTicket"],
    ],
    ["the claim POSTs as staff", ["createTicket", "createTicketMessage"]],
    [
      "the reply templates",
      ["listTicketTemplates", "createTicketTemplate", "updateTicketTemplate"],
    ],
  ] as const) {
    it(`finds no difference on ${name}, signed in as staff`, async () => {
      await schemathesis(
        [...ids],
        ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
        [`Cookie: session=${c.claimsStaffCookie}`, `Origin: ${ORIGIN}`],
      );
    });
  }

  // GH-413: the claim files, signed in as the customer. A generated file is almost never one of the four types (400 `badType`) and a
  // made-up id is 404.
  it("finds no difference on the claim attachments, signed in", async () => {
    await schemathesis(
      ["createTicketAttachment", "getTicketAttachment"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${c.sessionCookie}`, `Origin: ${ORIGIN}`],
    );
  });

  // ADM5: the staff accounts. An id made by Schemathesis is 404, a role change or a resend depends on the state (409), so
  // `positive_data_acceptance` is off, and `negative_data_rejection` too (the Cookie header is fixed). The flows are in staff-users.int.test.ts.
  it("finds no difference on the staff account routes, signed in as an admin", async () => {
    await schemathesis(
      ["listStaffUsers", "createStaffUser", "updateStaffUser", "resendStaffInvitation"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${c.adminCookie}`, `Origin: ${ORIGIN}`],
    );
  });
  // BOR7: the customer records, signed in as an admin. A made-up id is 404, a cursor that is schema-valid but unreadable and a blank name are 400,
  // a taken phone 422 and a locked contact 409, all documented, so `positive_data_acceptance` is off, and `negative_data_rejection` too (the
  // Cookie header is fixed). The figures, the rights and the rules are in customer-records.int.test.ts.
  it("finds no difference on the customer record routes, signed in as an admin", async () => {
    await schemathesis(
      [
        "listCustomerRecords",
        "createCustomerRecord",
        "getCustomerRecord",
        "updateCustomerRecord",
        "suspendCustomerRecord",
        "closeFormerMember",
        "reopenCustomerRecord",
      ],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${c.adminCookie}`, `Origin: ${ORIGIN}`],
    );
  });
  // BO-10, DR03: the recurring orders of a customer, as staff read them. Without `customer_record_id` the answer is 400, documented, so
  // `positive_data_acceptance` is off, and `negative_data_rejection` too (the Cookie header is fixed). The rest is in
  // recurring-orders.int.test.ts.
  it("finds no difference on the recurring orders of a customer, signed in as an admin", async () => {
    await schemathesis(
      ["listRecurringOrders"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${c.adminCookie}`, `Origin: ${ORIGIN}`],
    );
  });
  // BO-04: the code of a phone order's new caller. A schema-valid phone that is not Tunisian is 400 and a made-up code 422 or 429, all
  // documented, so `positive_data_acceptance` is off, and `negative_data_rejection` too (the Cookie header is fixed). The flows are in
  // phone-order-new-caller.int.test.ts.
  it("finds no difference on the phone order's caller codes, signed in as an admin", async () => {
    await schemathesis(
      ["sendCustomerPhoneCode", "verifyCustomerPhoneCode"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${c.adminCookie}`, `Origin: ${ORIGIN}`],
    );
  });
  // ZB7: the internal notes of an order, signed in as an admin. A made-up order is 404 and a blank text 400, both documented, so
  // `positive_data_acceptance` is off, and `negative_data_rejection` too (the Cookie header is fixed). The rest is in order-notes.int.test.ts.
  it("finds no difference on the internal notes of an order, signed in as an admin", async () => {
    await schemathesis(
      ["listOrderNotes", "createOrderNote"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${c.adminCookie}`, `Origin: ${ORIGIN}`],
    );
  });
  // RA7: the alerts of staff. A made-up id is 404 and a schema-valid cursor that is no alert 400, both documented, so
  // `positive_data_acceptance` is off, and `negative_data_rejection` too (the Cookie header is fixed). The rest is in alerts.int.test.ts.
  it("finds no difference on the alerts of staff, signed in as an admin", async () => {
    await schemathesis(
      ["listStaffAlerts", "updateStaffAlert"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${c.adminCookie}`, `Origin: ${ORIGIN}`],
    );
  });
  it("finds no difference on the role changes, signed in as management", async () => {
    await schemathesis(
      ["listRoleChanges", "approveRoleChange", "refuseRoleChange"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${await managementSession()}`, `Origin: ${ORIGIN}`],
    );
  });
  it("finds no difference on the staff invitation routes (public)", async () => {
    await schemathesis(
      ["openStaffInvitation", "acceptStaffInvitation"],
      ["unsupported_method", "positive_data_acceptance"],
    );
  });
  // BO-18: the campaigns. A made-up id is 404 and a day already past 422 or a text of blanks 400, all documented, so
  // `positive_data_acceptance` is off; `negative_data_rejection` too (the Cookie header is fixed).
  it("finds no difference on the campaign routes, signed in as an admin", async () => {
    await schemathesis(
      ["listCampaigns", "createCampaign", "getCampaignReach", "stopCampaign"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${c.adminCookie}`, `Origin: ${ORIGIN}`],
    );
  });
  it("finds no difference on the campaign approval, signed in as management", async () => {
    await schemathesis(
      ["listCampaigns", "approveCampaign"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${await managementSession()}`, `Origin: ${ORIGIN}`],
    );
  });
  // GES-10: the merchant quotes. A made-up id is 404 and a past day 422, all documented, so `positive_data_acceptance` is off;
  // `negative_data_rejection` too (the Cookie header is fixed). The rest is in merchant-quotes.int.test.ts.
  it("finds no difference on the merchant quote routes, signed in as an admin", async () => {
    await schemathesis(
      [
        "listMerchantQuotes",
        "getMerchantQuote",
        "getMerchantQuotePdf",
        "createMerchantQuote",
        "closeMerchantQuote",
        "contractMerchantQuote",
      ],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${c.adminCookie}`, `Origin: ${ORIGIN}`],
    );
  });
  it("finds no difference on the merchant quote approval, signed in as management", async () => {
    await schemathesis(
      ["listMerchantQuotes", "approveMerchantQuote"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${await managementSession()}`, `Origin: ${ORIGIN}`],
    );
  });
  it("finds no difference on the way out of a campaign message (public)", async () => {
    await schemathesis(
      ["createOfferOptOut", "openOfferOptOut", "oneClickOfferOptOut"],
      ["unsupported_method", "positive_data_acceptance"],
    );
  });
});
