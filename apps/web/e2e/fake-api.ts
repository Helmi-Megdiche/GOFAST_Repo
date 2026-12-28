import { createServer } from "node:http";
import type { components } from "@fastgo/contract";
import { loadContractChecker } from "@fastgo/contract/check";

/**
 * The API as the web SERVER sees it in api-mode e2e (GH-164): `page.route` cannot answer a read made
 * during the server render. Started by playwright.api.config.ts; only GET /v1/services and GET /v1/head-office exist.
 * Browser calls are still faked by each spec.
 *
 * The outage trick: a request with `Accept-Language: en` is answered 500 after 1.5 s, so /en home and
 * /en/services always show the loading text and then "prices unavailable". A failure is never kept by
 * the web, so this holds on every view and between parallel tests. No other api spec may expect
 * prices on /en. Fake values only. Every answer is checked against the contract before it is sent
 * (#183 change 2): one the API never gives stops this server, so the run fails.
 */
const catalog: components["schemas"]["ServiceCatalog"] = {
  offers: [
    {
      code: "express",
      from_price_millimes: 15_000,
      packaging_price_millimes: null,
      cutoff_time: "14:00",
    },
    {
      code: "standard",
      from_price_millimes: 10_000,
      packaging_price_millimes: null,
      cutoff_time: "11:30",
    },
  ],
  parcel_types: [
    { code: "small", max_weight_g: 5_000, max_side_cm: 40 },
    { code: "medium", max_weight_g: 12_500, max_side_cm: null },
    { code: "large", max_weight_g: null, max_side_cm: 120 },
  ],
  forbidden_objects: {
    fr: "Armes et munitions.\nProduits dangereux.",
    ar: "الأسلحة والذخيرة.\nالمواد الخطرة.",
    en: "Weapons and ammunition.\nDangerous goods.",
  },
  extras: [
    { code: "fragile", fee_millimes: 1_100 },
    { code: "declaredValue", fee_millimes: null },
    { code: "retry", fee_millimes: null },
    { code: "return", fee_millimes: 5_300 },
    { code: "failedPickup", fee_millimes: 5_400 },
  ],
  // ZA4: not today's values, so a page that shows them has read them.
  terms: {
    quote_validity_minutes: 20,
    claim_report_delay_hours: 72,
    claim_answer_hours: 24,
    promise_express_hours: 6,
    promise_standard_days: 3,
  },
  zones: [],
};

const contract = loadContractChecker();
const outage = {
  error: { code: "INTERNAL_ERROR", message: "Fake error.", fields: [], trace_id: "tr-500" },
};

createServer((request, response) => {
  const send = (status: number, body: unknown) => {
    if (status !== 404)
      contract.assert({ method: request.method ?? "GET", url: request.url ?? "/", status, body });
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };
  // FE-12: the contact page of a spec that does not answer it itself has no head office.
  if (request.method === "GET" && request.url === "/v1/head-office")
    return send(200, { head_office: null });
  if (request.method !== "GET" || request.url !== "/v1/services") return send(404, {});
  if (request.headers["accept-language"] === "en") return void setTimeout(send, 1_500, 500, outage);
  send(200, catalog);
}).listen(Number(process.env.FAKE_API_PORT ?? 3201), "127.0.0.1");
