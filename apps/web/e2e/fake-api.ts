import { createServer } from "node:http";
import type { components } from "@fastgo/contract";

/**
 * The API as the web SERVER sees it in api-mode e2e (GH-164): `page.route` cannot answer a read made
 * during the server render. Started by playwright.api.config.ts; only GET /v1/services exists.
 * Browser calls are still faked by each spec.
 *
 * The outage trick: a request with `Accept-Language: en` is answered 500 after 1.5 s, so /en home and
 * /en/services always show the loading text and then "prices unavailable". A failure is never kept by
 * the web, so this holds on every view and between parallel tests. No other api spec may expect
 * prices on /en. Fake values only.
 */
const catalog: components["schemas"]["ServiceCatalog"] = {
  offers: [
    {
      code: "express",
      from_price_millimes: 15_000,
      packaging_price_millimes: null,
      cutoff_time: null,
    },
    {
      code: "standard",
      from_price_millimes: 10_000,
      packaging_price_millimes: null,
      cutoff_time: null,
    },
  ],
  parcel_types: [{ code: "small", limit: null }],
  extras: [
    { code: "fragile", fee_millimes: 1_100 },
    { code: "declaredValue", fee_millimes: null },
    { code: "retry", fee_millimes: null },
    { code: "return", fee_millimes: 5_300 },
  ],
  zones: [],
};

createServer((request, response) => {
  const send = (status: number, body: unknown) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };
  if (request.method !== "GET" || request.url !== "/v1/services") return send(404, {});
  if (request.headers["accept-language"] === "en") return void setTimeout(send, 1_500, 500, {});
  send(200, catalog);
}).listen(Number(process.env.FAKE_API_PORT ?? 3201), "127.0.0.1");
