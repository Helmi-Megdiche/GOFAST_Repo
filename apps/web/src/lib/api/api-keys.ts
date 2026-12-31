import type { components } from "@fastgo/contract";
import type { ApiKey } from "../data/api-keys";
import type { ApiKeysPort } from "../data/ports";
import type { MerchantResult } from "../data/team";
import type { createApiClient } from "./client";
import { AuthRequiredError, ServerError, asErrorBody, fieldNamesOf, traceIdOf } from "./errors";

type Client = ReturnType<typeof createApiClient>;

/**
 * PRO-07 (screen P08): /v1/me/api-keys and /v1/me/test-orders. The key of a creation goes straight
 * to the caller: nothing is kept here. A creation has no Idempotency-Key, so it is never sent again
 * by itself: a lost answer is the screen's to explain.
 */
const NO_STORE = { cache: "no-store" } as const;

/** 401 throws; every other status the caller has no case for is a ServerError with the trace id only. */
function fail(status: number, error: unknown): never {
  if (status === 401) throw new AuthRequiredError();
  throw new ServerError(traceIdOf(error));
}

function refusal(status: number, error: unknown): MerchantResult<never> {
  if (status === 400) return { status: "invalid", fields: fieldNamesOf(error) };
  if (status === 403) return { status: "forbidden" };
  if (status === 404) return { status: "notFound" };
  const reasons = asErrorBody(error)?.error.fields?.map((field) => field.reason) ?? [];
  if (status === 422 && reasons.includes("tooManyKeys")) return { status: "tooManyKeys" };
  if (status === 422 && reasons.includes("contractRequired")) return { status: "contractRequired" };
  return fail(status, error);
}

const toKey = (key: components["schemas"]["ApiKey"]): ApiKey => ({
  id: key.id,
  name: key.name,
  mode: key.mode,
  last4: key.last4,
  createdAt: key.created_at,
  lastUsedAt: key.last_used_at,
  revokedAt: key.revoked_at,
});

export function createApiApiKeys(client: Client): ApiKeysPort {
  return {
    kind: "api",

    async listKeys() {
      const { data, error, response } = await client.GET("/v1/me/api-keys", NO_STORE);
      if (!response.ok || !data) fail(response.status, error);
      return data.map(toKey);
    },

    async createKey(_session, input) {
      const { data, error, response } = await client.POST("/v1/me/api-keys", {
        ...NO_STORE,
        body: { name: input.name, mode: input.mode },
      });
      if (response.ok && data) {
        return { status: "ok", value: { key: toKey(data.key), secret: data.secret } };
      }
      return refusal(response.status, error);
    },

    async revokeKey(_session, id) {
      const { error, response } = await client.DELETE("/v1/me/api-keys/{id}", {
        ...NO_STORE,
        params: { path: { id } },
      });
      return response.ok ? { status: "ok", value: null } : refusal(response.status, error);
    },

    async listTestOrders() {
      const { data, error, response } = await client.GET("/v1/me/test-orders", NO_STORE);
      if (!response.ok || !data) fail(response.status, error);
      return data.map((order) => ({
        id: order.id,
        trackingNumber: order.tracking_number,
        recipientName: order.recipient_name,
        totalMillimes: order.total_millimes,
        createdAt: order.created_at,
      }));
    },
  };
}
