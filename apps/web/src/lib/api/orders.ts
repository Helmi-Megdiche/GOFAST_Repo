import type { OrdersPort } from "../data/ports";
import { phoneProofFor } from "../order/phone-proof";
import { codeOfKey } from "../order/placed-here";
import type { OrderRequest } from "../order/request";
import type { createApiClient } from "./client";
import { AuthRequiredError, ServerError, mapOrderFailure } from "./errors";
import { serializeOrderBody, type OrderCreate } from "./order-create";
import { createApiOrdersRead } from "./orders-read";

/** The API forgets an Idempotency-Key after 24 h (contract, `x-replay: key`). */
export const KEY_LIFETIME_MS = 24 * 60 * 60 * 1000;

/** The body of POST /v1/orders, with the order code's proof when this page holds one (GH-125). */
function serialize(request: OrderRequest): string {
  return serializeOrderBody(request, phoneProofFor(request.sender.phone) ?? undefined);
}

export function createApiOrders(client: ReturnType<typeof createApiClient>): OrdersPort {
  return {
    kind: "api",
    keyLifetimeMs: KEY_LIFETIME_MS,
    prepare: serialize,

    async createOrder(request, key, body, asGuest) {
      const payload = body ?? serialize(request);
      const { data, error, response } = await client.POST("/v1/orders", {
        params: { header: { "Idempotency-Key": key } },
        body: JSON.parse(payload) as OrderCreate,
        // The stored bytes, not a new serialization: a replay must carry the same content (R202).
        bodySerializer: () => payload,
        ...(asGuest ? { credentials: "omit" as const } : {}),
      });
      if (response.ok && data) {
        return { status: "created", code: data.tracking_number, replay: false };
      }
      const failure = mapOrderFailure(response.status, error);
      if (failure.kind === "refused") {
        // The API checks the role (403) and the body (400) before it looks the key up.
        return response.status === 400 || response.status === 403
          ? { status: "refused", error: failure.error, keyUnchecked: true }
          : { status: "refused", error: failure.error };
      }
      if (failure.kind === "signIn") throw new AuthRequiredError();
      if (failure.kind === "tooManyAttempts") throw new ServerError(null, "tooManyAttempts");
      throw new ServerError(failure.traceId);
    },

    // No lookup route: a lost answer is settled by replaying the POST with the same key and bytes. Only an
    // order this browser saw placed (another tab) is known by its key.
    async findOrderByKey(key) {
      return codeOfKey(key);
    },

    ...createApiOrdersRead(client),
  };
}
