import type { OfferOptOutPort } from "../data/ports";
import type { createApiClient } from "./client";

type Client = ReturnType<typeof createApiClient>;

/** The token of a message: 16 random bytes in base64url (the contract's `OfferOptOut.token`). */
export const isOptOutToken = (token: string): boolean => /^[A-Za-z0-9_-]{22}$/.test(token);

/** BO-18 on POST /v1/offer-opt-outs. Public and idempotent, so a retry is always safe. */
export function createApiOfferOptOut(client: Client): OfferOptOutPort {
  return {
    async stop(token) {
      // No message carries such a link: nothing to send.
      if (!isOptOutToken(token)) return "unknown";
      try {
        const { response } = await client.POST("/v1/offer-opt-outs", { body: { token } });
        if (response.status === 204) return "done";
        if (response.status === 404 || response.status === 400) return "unknown";
        return response.status === 429 ? "wait" : "unavailable";
      } catch {
        return "unavailable";
      }
    },
  };
}
