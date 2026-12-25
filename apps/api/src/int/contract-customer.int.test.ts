import { describe, expect, it } from "vitest";
import { c, ORIGIN, schemathesis, startContractApi } from "./contract-harness.ts";

startContractApi();

// Only the operations that have a handler are included; each PR adds its own as it lands.
const IMPLEMENTED = [
  "getHealth",
  "getStaging",
  "createZoneCheck",
  "listZoneOutlines",
  "getQuote",
  "getTracking",
  "getRecipientLink",
  "getRecipientLinkDriver",
];

describe("Schemathesis against the contract: the public site and the customer", () => {
  it("finds no difference on the implemented operations", async () => {
    // An undeclared method answers 404 NOT_FOUND, not 405: the cahier has no 405 (open question on #7).
    await schemathesis(IMPLEMENTED, ["unsupported_method"]);
  });

  // createQuote has its own run. A 422 RULE_REFUSED (`outOfZone`, `addressUnconfirmed`) depends on the state
  // of the database (the zones) and on a rule across two fields (an address with neither a pin nor a
  // zone_id), which the schema cannot express, so Schemathesis reads a schema-valid body answered 422 as
  // "rejected" (`positive_data_acceptance`, ST202). The contract documents that 422. Every other check
  // still runs on this operation: status codes, response schema, headers, content type, and that an
  // invalid body is rejected.
  // listServices is with it: this run has no session, so a well-formed `customer_id` answers 400 `staffOnly` (ADM8).
  it("finds no difference on createQuote (422) and listServices (400 staffOnly), which may refuse a valid request", async () => {
    await schemathesis(
      ["createQuote", "listServices"],
      ["unsupported_method", "positive_data_acceptance"],
    );
  });

  // GH-25 T60: the staff sign-in answers 401 to a schema-valid body that is not a staff member with the right code, which Schemathesis
  // reads as "rejected" (`positive_data_acceptance`); the contract documents that 401, and 429 after the limits. Every other check runs.
  it("finds no difference on createStaffSession, which answers 401 for a valid body", async () => {
    // GH-192: the sign-in needs an allowed Origin without a cookie; without it every generated request is a 403 and the run checks
    // only the guard (a 403 counts as a valid rejection), never the validation (400).
    await schemathesis(
      ["createStaffSession"],
      ["unsupported_method", "positive_data_acceptance"],
      [`Origin: ${ORIGIN}`],
    );
  });

  // GH-22: the order routes, signed in as a customer who owns an order. createOrder refuses a schema-valid body in many ways
  // that depend on the state (an unknown quote is 404, a moved grid or an unverified phone is 422), so, like createQuote, it
  // does not run `positive_data_acceptance`. `negative_data_rejection` is off too: the fixed Cookie header of this run is always
  // sent, so a request "missing the session cookie" is never made (the 401 is tested in orders.api.int.test.ts). A createOrder
  // body made by Schemathesis cannot match a stored quote, so its success path is tested there, with a real quote; here it
  // reaches the 404 and 422 answers. Every other check runs, and listOrders and getOrder answer 200 for the seeded order.
  it("finds no difference on the order routes, signed in", async () => {
    await schemathesis(
      ["createOrder", "listOrders", "getOrder", "cancelOrder", "getOrderProofs", "getProofImage"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${c.sessionCookie}`, `Origin: ${ORIGIN}`],
    );
  });

  // ESP-07: the seeded order is not delivered, so rateOrder answers 409 (documented). SUI-06: getOrderDriver answers 200, `none`; LIV-08: getOrderCashReceipts 200, empty. A run of its own, for the time of one test.
  it("finds no difference on the rating of an order, signed in", async () => {
    await schemathesis(
      ["getOrderRating", "rateOrder", "getOrderDriver", "getOrderCashReceipts"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${c.sessionCookie}`, `Origin: ${ORIGIN}`],
    );
  });

  // ESP-07: first on the seeded delivery under way (200, 201, 204, then 429 after 20 sends, all documented), then with made-up ids
  // (404). The limit is forgotten between the two, so the 429 of the first hides nothing of the second.
  const CHAT = ["getOrderChat", "readOrderChat", "sendOrderChatMessage"];
  const chatRun = (pathId?: string) =>
    schemathesis(
      CHAT,
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${c.sessionCookie}`, `Origin: ${ORIGIN}`],
      pathId,
    );
  it("ESP-07 finds no difference on the chat of an order under way, signed in", async () => {
    const { order } = await c.seedChat();
    await chatRun(order);
    // the run did reach the 201: messages of the run beside the seeded one
    const n = await c.testDb.superClient.query(
      "select count(*)::int as n from core.delivery_messages where order_id = $1 and sender = 'customer'",
      [order],
    );
    expect(n.rows[0].n).toBeGreaterThan(1);
  });
  it("ESP-07 finds no difference on the chat of made-up orders, signed in", async () => {
    await c.resetChatLimits();
    await chatRun();
  });

  // GH-122: the address book and the saved recipients, signed in as the customer. A PATCH or DELETE with an id made by Schemathesis
  // answers 404 (documented), and a schema-valid body that is blank after trimming answers 400, so `positive_data_acceptance` is off
  // like for the order routes; `negative_data_rejection` too, for the same reason (the Cookie header is fixed). The success paths and
  // the rights between owners are in me-addresses.int.test.ts.
  // One run per resource: the eight operations in one run did not fit the 120 s of a test.
  for (const [name, ids] of [
    ["the address book", ["listAddresses", "createAddress", "updateAddress", "deleteAddress"]],
    [
      "the saved recipients",
      ["listRecipients", "createRecipient", "updateRecipient", "deleteRecipient"],
    ],
  ] as const) {
    it(`finds no difference on ${name}, signed in`, async () => {
      await schemathesis(
        [...ids],
        ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
        [`Cookie: session=${c.sessionCookie}`, `Origin: ${ORIGIN}`],
      );
    });
  }

  // GH-182: the return balance of the signed-in private customer (200, 0 here). `negative_data_rejection` is off as for the other
  // signed-in runs (the fixed Cookie header is always sent).
  it("finds no difference on getMyBalance, signed in as a private customer", async () => {
    await schemathesis(
      ["getMyBalance"],
      ["unsupported_method", "negative_data_rejection"],
      [`Cookie: session=${c.holderCookie}`, `Origin: ${ORIGIN}`],
    );
  });

  // GH-23 B3: closeMe. A customer with an active order of their own: every answer is the documented 409. The second run closes an
  // account that has none: 204, then 401 (the session is gone), both in the contract.
  it("finds no difference on closeMe, signed in with an active order (409)", async () => {
    await schemathesis(
      ["closeMe"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${c.holderCookie}`, `Origin: ${ORIGIN}`],
    );
    // B1 minor 2: the run asked to close the seed account many times with generated input; the active order must have refused every one.
    expect(
      (
        await c.testDb.superClient.query("select status from core.accounts where id = $1", [
          c.holderAccount,
        ])
      ).rows[0].status,
    ).toBe("active");
  });
  it("finds no difference on closeMe, signed in with no order (204, then 401)", async () => {
    await schemathesis(
      ["closeMe"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${c.closerCookie}`, `Origin: ${ORIGIN}`],
    );
  });

  // GH-212: the Google sign-in. A schema-valid body with a token no key signed is 401 (documented), which Schemathesis reads as
  // "rejected" (`positive_data_acceptance`). The success paths are in google-signin.int.test.ts.
  it("finds no difference on the Google sign-in", async () => {
    await schemathesis(
      ["createGoogleSession"],
      ["unsupported_method", "positive_data_acceptance"],
      [`Origin: ${ORIGIN}`],
    );
  });

  // GH-27: the public contact form and its captcha. A schema-valid form answers 422 (`captcha` `failed`: Schemathesis cannot solve the
  // proof of work), and 429 after the per-IP limit, both documented, so `positive_data_acceptance` is off. Every other check runs,
  // `negative_data_rejection` included (no Cookie header here): a form that breaks the schema must be 400 before the limit and the
  // captcha. The 201 path, the file and the refusals are in contact.int.test.ts.
  it("finds no difference on the contact form and its captcha (public)", async () => {
    await schemathesis(
      ["getCaptchaChallenge", "createContactRequest"],
      ["unsupported_method", "positive_data_acceptance"],
    );
  });

  // confirmOrder is for staff: signed in as an agent, it answers 200 or 409 for the seeded order and 404 for the others.
  it("finds no difference on confirmOrder, signed in as an agent", async () => {
    await schemathesis(
      ["confirmOrder"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${c.staffCookie}`, `Origin: ${ORIGIN}`],
    );
  });

  // XA4 (PRO-07): the webhooks, in the merchant space and with an API key. A schema-valid `https://` address made by Schemathesis is mostly
  // not a public domain name (422), an id is unknown (404), and the fixed header is always sent, so the same two checks are off as for the
  // other signed-in runs. The success paths are in webhooks.int.test.ts.
  it("finds no difference on the webhooks of the merchant space", async () => {
    await schemathesis(
      ["listWebhooks", "createWebhook", "deleteWebhook"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${c.merchantCookie}`, `Origin: ${ORIGIN}`],
    );
  });

  it("finds no difference on the webhooks of the partner API", async () => {
    await schemathesis(
      ["listPartnerWebhooks", "createPartnerWebhook", "deletePartnerWebhook"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Authorization: Bearer ${c.partnerKey}`],
    );
  });
});
