import { describe, expect, it } from "vitest";
import { cleanBody } from "./clean-body.ts";
import { loadOperations } from "./spec.ts";

// SEC8: every text a person types is cleaned where the body is validated, for every route at once. The two lists below are the whole
// contract: a new text field fails this test until someone says whether it is typed freely or must stay as it was sent.

const operations = loadOperations();
const DIRTY = "\u202eAli\u2066 a\u0301\u0301\u0301\u0301\u0301\u0301\u2069\u200f";
const CLEAN = "Ali a\u0301\u0301\u0301\u0301";

/** field -> the operations that take it. */
function fields(kind: "free" | "asSent"): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const op of operations.values())
    for (const path of op.texts[kind]) (out[path.join(".")] ??= []).push(op.operationId);
  return Object.fromEntries(
    Object.entries(out)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([field, ids]) => [field, ids.sort()]),
  );
}

describe("SEC8 the texts of every body", () => {
  it("SEC8: these are cleaned", () => {
    expect(fields("free")).toMatchInlineSnapshot(`
      {
        "account": [
          "importBankStatement",
        ],
        "address": [
          "createRecipient",
          "updateRecipient",
        ],
        "arrival.landmark": [
          "createQuote",
        ],
        "arrival.text": [
          "createQuote",
        ],
        "billing_address": [
          "createAccount",
          "createCustomerRecord",
          "updateCustomerRecord",
          "updateMyCompany",
        ],
        "body_ar": [
          "createTicketTemplate",
          "updateTicketTemplate",
        ],
        "body_en": [
          "createTicketTemplate",
          "updateTicketTemplate",
        ],
        "body_fr": [
          "createTicketTemplate",
          "updateTicketTemplate",
        ],
        "cash_approval.reason": [
          "assignMission",
        ],
        "city": [
          "sendShopifyOrder",
        ],
        "cod_payment_name": [
          "saveShopifySettings",
        ],
        "comment": [
          "rateOrder",
        ],
        "contact_name": [
          "createCustomerRecord",
          "updateCustomerRecord",
        ],
        "content": [
          "createPartnerOrder",
        ],
        "departure.landmark": [
          "createQuote",
        ],
        "departure.text": [
          "createQuote",
        ],
        "email.ar.body": [
          "createCampaign",
        ],
        "email.ar.subject": [
          "createCampaign",
        ],
        "email.en.body": [
          "createCampaign",
        ],
        "email.en.subject": [
          "createCampaign",
        ],
        "email.fr.body": [
          "createCampaign",
        ],
        "email.fr.subject": [
          "createCampaign",
        ],
        "file_name": [
          "importBankStatement",
        ],
        "full_name": [
          "createDriverApplication",
          "createStaffFile",
          "updateStaffFile",
        ],
        "job": [
          "createStaffFile",
          "updateStaffFile",
        ],
        "label": [
          "createAddress",
          "createPickupPoint",
          "updateAddress",
          "updatePickupPoint",
        ],
        "landmark": [
          "createAddress",
          "createPickupPoint",
          "createRecipient",
          "updateAddress",
          "updatePickupPoint",
          "updateRecipient",
          "updateRecipientLink",
        ],
        "late_reason": [
          "createTicket",
          "updateTicket",
        ],
        "message": [
          "createContactRequest",
          "createTicket",
          "createTicketMessage",
          "reportClientError",
        ],
        "name": [
          "createAccount",
          "createApiKey",
          "createCampaign",
          "createContactRequest",
          "createCustomerRecord",
          "createDriver",
          "createEquipment",
          "createRecipient",
          "createRecurringRound",
          "createRound",
          "createStaffUser",
          "createVehicle",
          "createZone",
          "inviteTeamMember",
          "reportClientError",
          "updateCustomerRecord",
          "updateDriver",
          "updateEquipment",
          "updateMe",
          "updateRecipient",
          "updateRecurringRound",
          "updateRound",
          "updateStaffUser",
          "updateVehicle",
          "updateZone",
        ],
        "name_ar": [
          "createZone",
          "updateZone",
        ],
        "name_en": [
          "createZone",
          "updateZone",
        ],
        "note": [
          "createEquipment",
          "createFleetExpense",
          "createReportPdf",
          "createStaffLeave",
          "createSupplierPurchase",
          "createVehicleMaintenance",
          "updateEquipment",
          "updateFleetExpense",
          "updateSupplierPurchase",
          "updateVehicleMaintenance",
        ],
        "parcel.content": [
          "createOrder",
          "editOrder",
        ],
        "parcels.*.reason_note": [
          "createMissionEvent",
        ],
        "pickup.address": [
          "createPartnerOrder",
        ],
        "pickup.city": [
          "createPartnerOrder",
        ],
        "pickup.landmark": [
          "createPartnerOrder",
        ],
        "pickup_address": [
          "createOrderImport",
          "saveShopifySettings",
        ],
        "pickup_city": [
          "saveShopifySettings",
        ],
        "pickup_landmark": [
          "createOrderImport",
          "saveShopifySettings",
        ],
        "plate": [
          "createVehicle",
          "updateVehicle",
        ],
        "reason": [
          "assignMission",
          "cancelPayment",
          "closeUnreachableDriver",
          "confirmCashCount",
          "countCashSession",
          "declareLoss",
          "handBackParcel",
          "proposeCreditNote",
          "refuseDriverApplication",
          "refuseMission",
          "reopenAccountingMonth",
          "reopenCustomerRecord",
          "rescheduleOrder",
          "resolveCashGap",
          "returnParcel",
          "setAsideBankLine",
          "suspendCustomerRecord",
        ],
        "reason_note": [
          "createMissionEvent",
          "enterMissionCash",
        ],
        "recipient.address": [
          "createPartnerOrder",
        ],
        "recipient.address.landmark": [
          "createOrder",
          "editOrder",
        ],
        "recipient.address.text": [
          "createOrder",
          "editOrder",
        ],
        "recipient.city": [
          "createPartnerOrder",
        ],
        "recipient.instructions": [
          "createOrder",
          "createPartnerOrder",
          "editOrder",
        ],
        "recipient.landmark": [
          "createPartnerOrder",
        ],
        "recipient.name": [
          "createOrder",
          "createPartnerOrder",
          "editOrder",
        ],
        "reference": [
          "createEquipment",
          "createPartnerOrder",
          "createPayment",
          "createRefund",
          "createSupplierPurchase",
          "transferCodPayout",
          "updateEquipment",
          "updateSupplierPurchase",
        ],
        "replacement.reason": [
          "addVehicleMileage",
        ],
        "sender.address.landmark": [
          "createOrder",
          "editOrder",
        ],
        "sender.address.text": [
          "createOrder",
          "editOrder",
        ],
        "sender.name": [
          "createOrder",
          "editOrder",
        ],
        "shop": [
          "createMerchantQuote",
        ],
        "sms.ar": [
          "createCampaign",
        ],
        "sms.en": [
          "createCampaign",
        ],
        "sms.fr": [
          "createCampaign",
        ],
        "supplier": [
          "createFleetExpense",
          "createSupplierPurchase",
          "updateFleetExpense",
          "updateSupplierPurchase",
        ],
        "tables.*.columns.*.label": [
          "createReportPdf",
        ],
        "tables.*.rows.*.*": [
          "createReportPdf",
        ],
        "tables.*.title": [
          "createReportPdf",
        ],
        "text": [
          "createAddress",
          "createAddressSearch",
          "createOrderNote",
          "createPickupPoint",
          "sendMissionChatMessage",
          "sendOrderChatMessage",
          "updateAddress",
          "updatePickupPoint",
        ],
        "texts.ar": [
          "createSettingChange",
        ],
        "texts.en": [
          "createSettingChange",
        ],
        "texts.fr": [
          "createSettingChange",
        ],
        "title": [
          "createTicketTemplate",
          "updateTicketTemplate",
        ],
        "work": [
          "createVehicleMaintenance",
          "updateVehicleMaintenance",
        ],
      }
    `);
  });

  it("SEC8: these stay as sent", () => {
    expect(fields("asSent")).toMatchInlineSnapshot(`
      {
        "altcha": [
          "createContactRequest",
          "startDriverApplication",
        ],
        "api_key": [
          "connectShopifyShop",
        ],
        "category": [
          "createTicket",
          "updateTicket",
        ],
        "code": [
          "createPromoCode",
        ],
        "content": [
          "importBankStatement",
        ],
        "credential": [
          "createGoogleSession",
        ],
        "identifier": [
          "createSession",
          "createStaffSession",
        ],
        "parcels.*": [
          "createMissionEvent",
        ],
        "promo_code": [
          "createQuote",
        ],
        "token": [
          "acceptStaffInvitation",
          "openStaffInvitation",
        ],
        "tracking_code": [
          "createContactRequest",
        ],
        "upload_token": [
          "addDriverApplicationDocument",
          "createDriverApplication",
        ],
      }
    `);
  });

  it("SEC8: no password, PIN, e-mail, phone, id, key or address of a server is in either list", () => {
    const names = new Set(
      [...operations.values()].flatMap((op) => op.texts.free.map((path) => path.at(-1)!)),
    );
    for (const name of ["password", "new_password", "pin", "email", "phone", "endpoint", "url"])
      expect(names.has(name), name).toBe(false);
    expect([...names].filter((n) => /(_id|_ids|token|secret|key)$/.test(n))).toEqual([]);
  });

  it("SEC8: every cleaned field of every operation is reached, and nothing beside it", () => {
    let seen = 0;
    for (const op of operations.values())
      for (const path of [...op.texts.free, ...op.texts.asSent]) {
        const build = (rest: readonly string[], leaf: string): unknown =>
          rest.length === 0
            ? leaf
            : rest[0] === "*"
              ? [build(rest.slice(1), leaf), build(rest.slice(1), leaf)]
              : { [rest[0]!]: build(rest.slice(1), leaf), untouched: DIRTY };
        const body = build(path, DIRTY);
        cleanBody(body, op.texts);
        const kept = op.texts.asSent.includes(path);
        expect(body, `${op.operationId} ${path.join(".")}`).toEqual(
          build(path, kept ? DIRTY : CLEAN),
        );
        seen += 1;
      }
    expect(seen).toBeGreaterThan(100);
  });

  it("SEC8: a body of another shape is left to the validator", () => {
    const { texts } = operations.get("createOrder")!;
    for (const body of [null, 3, DIRTY, [], [DIRTY], { sender: DIRTY }, { sender: null }]) {
      const before = structuredClone(body);
      cleanBody(body, texts);
      expect(body).toEqual(before);
    }
    const inherited = Object.create({ sender: { name: DIRTY } }) as object;
    cleanBody(inherited, texts);
    expect((inherited as { sender: { name: string } }).sender.name).toBe(DIRTY);
  });
});
