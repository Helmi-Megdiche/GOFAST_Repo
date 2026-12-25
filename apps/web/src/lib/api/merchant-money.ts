import { isStatement, type InvoiceSummary } from "../data/merchant-money";
import type { MerchantMoneyPort } from "../data/ports";
import type { createApiClient } from "./client";
import { AuthRequiredError, ServerError, traceIdOf } from "./errors";

type Client = ReturnType<typeof createApiClient>;

/**
 * MER7: the figures, payouts, balance and statements of the merchant on the real API. Money and
 * personal data: every read is `no-store`, nothing is kept here, and no mock row comes from this
 * file (RV-28).
 */
const NO_STORE = { cache: "no-store" } as const;
const PAGE = 100;
/** A list is followed to its end or refused: never a cut list shown as the whole one. */
const MAX_PAGES = 100;
/** A payout id is a UUID: anything else is answered as unknown without a call. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fail(status: number, error: unknown): never {
  if (status === 401) throw new AuthRequiredError();
  throw new ServerError(traceIdOf(error));
}

export function createApiMoney(client: Client): MerchantMoneyPort {
  return {
    kind: "api",

    async dashboard() {
      const { data, error, response } = await client.GET("/v1/me/merchant-dashboard", NO_STORE);
      if (!response.ok || !data) fail(response.status, error);
      return data;
    },

    async returnsAnalysis(_session, { from, to }) {
      const { data, error, response } = await client.GET("/v1/me/returns-analysis", {
        ...NO_STORE,
        params: { query: { from, to } },
      });
      if (!response.ok || !data) fail(response.status, error);
      return data;
    },

    async creditBalance() {
      const { data, error, response } = await client.GET("/v1/credit-balance", NO_STORE);
      if (!response.ok || !data) fail(response.status, error);
      return data;
    },

    async payouts(_session, cursor) {
      const { data, error, response } = await client.GET("/v1/cod-payouts", {
        ...NO_STORE,
        params: { query: cursor ? { cursor } : {} },
      });
      if (!response.ok || !data) fail(response.status, error);
      return data;
    },

    async payout(_session, id) {
      if (!UUID.test(id)) return null;
      const { data, error, response } = await client.GET("/v1/cod-payouts/{id}", {
        ...NO_STORE,
        params: { path: { id } },
      });
      if (response.status === 404) return null;
      if (!response.ok || !data) fail(response.status, error);
      return data;
    },

    async statements() {
      const invoices: InvoiceSummary[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const { data, error, response }: Awaited<ReturnType<typeof readInvoices>> =
          await readInvoices(cursor);
        if (!response.ok || !data) fail(response.status, error);
        invoices.push(...data.items);
        cursor = data.next_cursor;
        if (!cursor) return invoices.filter(isStatement);
      }
      throw new ServerError(null);
    },

    payoutPdfHref: (id, locale) => `/v1/cod-payouts/${id}/pdf?lang=${locale}`,
    invoicePdfHref: (id, locale) => `/v1/invoices/${id}/pdf?lang=${locale}`,
  };

  function readInvoices(cursor: string | null) {
    return client.GET("/v1/invoices", {
      ...NO_STORE,
      params: { query: { limit: PAGE, ...(cursor ? { cursor } : {}) } },
    });
  }
}
