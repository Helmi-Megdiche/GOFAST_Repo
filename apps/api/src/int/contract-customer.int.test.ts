import { describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { SignJWT } from "jose";
import { apiKeyHash } from "../merchants/partner/partner-keys.ts";
import { approveContract } from "./approve-contract.ts";
import {
  c,
  contractUrl,
  ORIGIN,
  schemathesis,
  SHOPIFY_APP,
  SHOPIFY_ORDER,
  SHOPIFY_SHOP,
  startContractApi,
} from "./contract-harness.ts";

startContractApi();

/** A run with a merchant's key, which must be good: after twenty calls with a wrong one the answers are 429, which the harness does not refuse. */
async function asPartner(ids: string[], key: string, pathId?: string): Promise<void> {
  const res = await fetch(contractUrl("/v1/partner/orders"), {
    headers: { authorization: `Bearer ${key}` },
  });
  expect(res.status).toBe(200);
  await schemathesis(
    ids,
    ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
    [`Authorization: Bearer ${key}`],
    pathId,
  );
}

// Only the operations that have a handler are included; each PR adds its own as it lands.
const IMPLEMENTED = [
  "getHealth",
  "getStaging",
  "createZoneCheck",
  "reportClientError",
  "listZoneOutlines",
  "getHeadOffice",
  "getQuote",
  "getTracking",
  "getRecipientLink",
  "getRecipientLinkDriver",
];

/** A company of its own with a live key and an order whose price after weighing waits (7000, asked 10000). `hex` sets them apart. */
async function weighedOrder(hex: string): Promise<{ key: string; order: string }> {
  const q = (text: string, values: unknown[] = []) => c.testDb.superClient.query(text, values);
  // a company and a key of its own: the runs above used up the minute of the other key
  const company = (
    await q("insert into core.companies (legal_name) values ('Boutique Pesée') returning id")
  ).rows[0].id as string;
  const by = (
    await q(
      "insert into core.accounts (kind, role, full_name) values ('customer', 'merchant', 'Commerçant Pesée') returning id",
    )
  ).rows[0].id as string;
  await q(
    "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
    [company, by],
  );
  // SEC3 (R104): a live key works only with an approved contract
  await approveContract(c.testDb, company);
  const key = `fg_live_${hex.repeat(32)}`;
  await q(
    `insert into core.api_keys (company_id, created_by, name, mode, key_hash, last4, created_at)
     values ($1, $2, 'Pesee', 'live', $3, $4, now())`,
    [company, by, apiKeyHash(key), hex.repeat(2)],
  );
  const zone = (await q("select id from core.zones limit 1")).rows[0].id;
  // an order keeps total = the sum of its lines
  const line = (millimes: number) =>
    JSON.stringify([{ kind: "base", unit_millimes: millimes, count: 1, millimes }]);
  const address = (
    await q(
      "insert into core.addresses (owner_company_id, line, zone_id) values ($1, 'Rue', $2) returning id",
      [company, zone],
    )
  ).rows[0].id;
  const recipient = (
    await q(
      "insert into core.recipients (owner_company_id, name, phone_e164, address_id) values ($1, 'Test', '+21620999103', $2) returning id",
      [company, address],
    )
  ).rows[0].id;
  const order = (
    await q(
      `insert into core.orders (tracking_number, owner_company_id, created_by, service, payment_mode, freight_payer, total_millimes,
         lines, null_lines, pickup_address_id, recipient_id, status, pickup_slot_start, pickup_slot_end)
       values ($6, $1, $2, 'standard', 'cashPickup', 'sender', 7000, $5::jsonb, '{}', $3, $4, 'picked_up', '2026-11-20T08:00:00Z', '2026-11-20T10:00:00Z') returning id`,
      [company, by, address, recipient, line(7000), `FG-WGHT-00${hex.toUpperCase()}`],
    )
  ).rows[0].id as string;
  const parcel = (
    await q(
      `insert into core.parcels (order_id, size, weight_declared_g, proof_level, position, status)
       values ($1, 'small', 800, 'codeOrPhotoWithPosition', 1, 'taken') returning id`,
      [order],
    )
  ).rows[0].id;
  await q(
    `insert into core.order_weight_prices (order_id, status, base_total_millimes, base_lines, base_null_lines, previous_total_millimes,
       total_millimes, lines, null_lines, parcel_ids, asked_at)
     values ($1, 'pending', 7000, $2::jsonb, '{}', 7000, 10000, $3::jsonb, '{}', array[$4::uuid], now())`,
    [order, line(7000), line(10000), parcel],
  );
  return { key, order };
}

describe("Schemathesis against the contract: the public site and the customer", () => {
  it("finds no difference on the implemented operations", async () => {
    // An undeclared method answers 404 NOT_FOUND, not 405: the cahier has no 405 (open question on #7).
    await schemathesis(IMPLEMENTED, ["unsupported_method"]);
  });

  // #32: no error log is started here, so nothing is written; past 30 calls the address gets the documented 429.
  it("finds no difference on the error report of a browser or an app (public)", async () => {
    await schemathesis(["reportClientError"], ["unsupported_method", "positive_data_acceptance"]);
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
      ["getOrderRating", "rateOrder", "getOrderDriver", "getOrderCashReceipts", "getOrderCopy"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${c.sessionCookie}`, `Origin: ${ORIGIN}`],
    );
  });

  // CMD-11: the recurring orders, signed in as the customer. The list answers 200; a generated body or id answers 400, 404 or 422,
  // all documented (the success paths are in recurring-orders.int.test.ts).
  it("finds no difference on the recurring orders, signed in", async () => {
    await schemathesis(
      [
        "listRecurringOrders",
        "createRecurringOrder",
        "getRecurringOrder",
        "stopRecurringOrder",
        "orderRecurringDay",
        "skipRecurringDay",
      ],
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
  // SUI-08: the seeded delivery under way (201, then 429 and callLimit, all documented), then made-up ids (404).
  const callRun = (pathId?: string) =>
    schemathesis(
      ["createOrderCall"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${c.sessionCookie}`, `Origin: ${ORIGIN}`],
      pathId,
    );
  it("SUI-08 finds no difference on the masked call of an order under way, signed in", async () => {
    const { order } = await c.seedChat();
    await callRun(order);
    const n = await c.testDb.superClient.query(
      "select count(*)::int as n from core.masked_calls where order_id = $1 and state = 'started'",
      [order],
    );
    expect(n.rows[0].n).toBeGreaterThan(0);
  });
  it("SUI-08 finds no difference on the masked call of made-up orders, signed in", async () => {
    await c.resetChatLimits();
    await callRun();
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

  // PRO-09: the returns of the merchant's company. A made-up pair of days is mostly reversed or too long: 400, documented, so
  // `positive_data_acceptance` is off; `negative_data_rejection` as for the other signed-in runs.
  it("finds no difference on getReturnsAnalysis, signed in as a merchant", async () => {
    await schemathesis(
      ["getReturnsAnalysis"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${c.merchantCookie}`, `Origin: ${ORIGIN}`],
    );
  });

  // The guard of the harness: with a session that is over every answer is a documented 401, which Schemathesis passes.
  it("a run whose session is over fails, it does not pass on 401 alone", async () => {
    await expect(
      schemathesis(
        ["getMyBalance"],
        ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
        ["Cookie: session=ended", `Origin: ${ORIGIN}`],
      ),
    ).rejects.toThrow("only answered 401 or 403");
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
      undefined,
      ["DELETE /v1/me"], // Schemathesis does not count the 204 of the first call
    );
    expect(
      (
        await c.testDb.superClient.query("select status from core.accounts where id = $1", [
          c.closerAccount,
        ])
      ).rows[0].status,
    ).toBe("closed");
  });

  // GH-212: the Google sign-in. A schema-valid body with a token no key signed is 401 (documented), which Schemathesis reads as
  // "rejected" (`positive_data_acceptance`). The success paths are in google-signin.int.test.ts.
  it("finds no difference on the Google sign-in", async () => {
    await schemathesis(
      ["createGoogleSession"],
      ["unsupported_method", "positive_data_acceptance"],
      [`Origin: ${ORIGIN}`],
      undefined,
      ["POST /v1/sessions/google"],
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
    await asPartner(
      ["listPartnerWebhooks", "createPartnerWebhook", "deletePartnerWebhook"],
      c.partnerKey,
    );
  });

  // QA5 (R208): Schemathesis cannot guess the total that waits, so the 200 is asked for with a real one and read against the contract.
  // The run that follows sends its own bodies to the same order: 422 `quoteChanged`, 409 and 400.
  it("finds no difference on answerPartnerWeightPrice", async () => {
    const { key, order } = await weighedOrder("c1");
    const res = await fetch(contractUrl(`/v1/partner/orders/${order}/weight-price`), {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ decision: "accept", total_millimes: 10000 }),
    });
    const body = (await res.json()) as Record<string, unknown>;
    expect([res.status, body.status, body.total_millimes]).toEqual([200, "accepted", 10000]);
    expect(Object.keys(body).sort()).toEqual([
      "answered_at",
      "asked_at",
      "previous_total_millimes",
      "status",
      "total_millimes",
    ]);
    await asPartner(["answerPartnerWeightPrice"], key, order);
  });

  // QA5: `reference`, `tracking_url` and `weight_price` of an order, read by id and in the list, with the `reference` filter.
  it("finds no difference on the partner reads of an order", async () => {
    const { key, order } = await weighedOrder("c2");
    await asPartner(["getPartnerOrder", "listPartnerOrders"], key, order);
  });

  // PRO-08: the page of the Shopify app, with a token good for the whole run (Shopify's live a minute). The 200 of the reads and of
  // a send is asked for first; then Schemathesis sends its own bodies. The disconnect comes last.
  it("finds no difference on the routes of the Shopify page", async () => {
    const token = await new SignJWT({
      iss: `https://${SHOPIFY_SHOP}/admin`,
      dest: `https://${SHOPIFY_SHOP}`,
      aud: SHOPIFY_APP.clientId,
    })
      .setProtectedHeader({ alg: "HS256" })
      .setNotBefore("0s")
      .setExpirationTime("1h")
      .sign(new TextEncoder().encode(SHOPIFY_APP.clientSecret));
    const authorization = `Bearer ${token}`;
    const ask = async (path: string, init: RequestInit = {}) =>
      (
        await fetch(contractUrl(`/v1/shopify${path}`), {
          ...init,
          headers: { authorization, "content-type": "application/json" },
        })
      ).status;
    expect(await ask("/shop")).toBe(200);
    expect(await ask("/orders")).toBe(200);
    expect(await ask(`/orders/${SHOPIFY_ORDER}/send`, { method: "POST", body: "{}" })).toBe(200);
    const run = (ids: string[], pathId?: string) =>
      schemathesis(
        ids,
        ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
        [`Authorization: ${authorization}`],
        pathId,
      );
    await run(["getShopifyShop", "listShopifyOrders", "saveShopifySettings", "connectShopifyShop"]);
    await run(["sendShopifyOrder", "answerShopifyWeightPrice"], SHOPIFY_ORDER);
    await run(["disconnectShopifyShop"]);
  });

  // A signed event answers 200, checked here. Schemathesis cannot sign, so what it sends is refused: 401, or 400 for a value that is
  // no valid one (a header too long, a body that is no object). It warns once nearly every answer is 401, which chance decides.
  it("finds no difference on the webhook of Shopify", async () => {
    const body = JSON.stringify({ id: 1002 });
    const res = await fetch(contractUrl("/v1/shopify/webhooks"), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-shopify-topic": "orders/create",
        "x-shopify-shop-domain": SHOPIFY_SHOP,
        "x-shopify-hmac-sha256": createHmac("sha256", SHOPIFY_APP.clientSecret)
          .update(body)
          .digest("base64"),
      },
      body,
    });
    expect(res.status).toBe(200);
    await schemathesis(
      ["receiveShopifyWebhook"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [],
      undefined,
      [],
      ["POST /v1/shopify/webhooks"],
    );
  });
});
