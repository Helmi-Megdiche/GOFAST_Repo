import type { components } from "@fastgo/contract";
import { createApiClient } from "../api/client";
import { asErrorBody } from "../api/errors";
import { createApiPricing } from "../api/pricing";
import type { Catalog } from "../data/ports";

/**
 * PRO-08: the calls of the page inside the Shopify admin. Who asks is App Bridge's ID token, fresh
 * for each call (it lasts about a minute); no cookie goes with it. Nothing is kept here.
 */

type Schemas = components["schemas"];
export type ShopifyShop = Schemas["ShopifyShop"];
export type ShopifySettings = Schemas["ShopifySettings"];
export type ShopifyOrder = Schemas["ShopifyOrder"];
export type ShopifyOrderList = Schemas["ShopifyOrderList"];
export type ShopifySend = Schemas["ShopifySend"];
export type WeightPriceAnswer = Schemas["WeightPriceAnswer"];

/** No ID token: the page is not inside the Shopify admin, or App Bridge did not load. */
export class ShopifyUnavailableError extends Error {}

/** An answer that is not a success. `reason` is `<field>:<reason>` of the first field, or null. */
export class ShopifyApiError extends Error {
  constructor(
    readonly status: number,
    readonly reason: string | null,
  ) {
    super(`shopify ${status}`);
  }
}

/** Technical value: App Bridge answers at once in the admin, and never outside it. */
const TOKEN_TIMEOUT_MS = 10_000;

declare global {
  interface Window {
    shopify?: { idToken?: () => Promise<string> };
  }
}

async function appBridgeToken(): Promise<string> {
  const bridge = window.shopify;
  if (!bridge?.idToken) throw new ShopifyUnavailableError();
  return bridge.idToken();
}

export function createShopifyApi({
  locale,
  idToken = appBridgeToken,
  baseUrl,
  fetch: send,
}: {
  locale: string;
  idToken?: () => Promise<string>;
  baseUrl?: string;
  fetch?: (request: Request) => Promise<Response>;
}) {
  const client = createApiClient({ locale, baseUrl, clearSessionOn401: false, fetch: send });

  async function asShop() {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ShopifyUnavailableError()), TOKEN_TIMEOUT_MS);
    });
    try {
      const token = await Promise.race([idToken(), late]);
      // Never a cookie: the ID token alone says who asks.
      return { credentials: "omit" as const, headers: { Authorization: `Bearer ${token}` } };
    } catch {
      throw new ShopifyUnavailableError();
    } finally {
      clearTimeout(timer);
    }
  }

  async function read<T>(
    call: (
      auth: Awaited<ReturnType<typeof asShop>>,
    ) => Promise<{ data?: T; error?: unknown; response: Response }>,
  ): Promise<T> {
    const { data, error, response } = await call(await asShop());
    if (response.ok && data !== undefined) return data;
    const field = asErrorBody(error)?.error.fields?.[0];
    throw new ShopifyApiError(response.status, field ? `${field.name}:${field.reason}` : null);
  }

  return {
    getShop: () => read((auth) => client.GET("/v1/shopify/shop", auth)),
    connect: (apiKey: string) =>
      read((auth) => client.PUT("/v1/shopify/connection", { ...auth, body: { api_key: apiKey } })),
    disconnect: () => read((auth) => client.DELETE("/v1/shopify/connection", auth)),
    saveSettings: (body: ShopifySettings) =>
      read((auth) => client.PUT("/v1/shopify/settings", { ...auth, body })),
    listOrders: (query: { cursor?: string; limit?: number } = {}) =>
      read((auth) => client.GET("/v1/shopify/orders", { ...auth, params: { query } })),
    send: (id: string, body: ShopifySend) =>
      read((auth) =>
        client.POST("/v1/shopify/orders/{id}/send", { ...auth, params: { path: { id } }, body }),
      ),
    answerWeightPrice: (id: string, body: WeightPriceAnswer) =>
      read((auth) =>
        client.POST("/v1/shopify/orders/{id}/weight-price", {
          ...auth,
          params: { path: { id } },
          body,
        }),
      ),
    /** The active délégations, from the public services route; null when they cannot be read. */
    zones: async (): Promise<Catalog["zones"] | null> =>
      (await createApiPricing(client).loadCatalog())?.zones ?? null,
  };
}

export type ShopifyApi = ReturnType<typeof createShopifyApi>;
