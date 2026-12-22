import { normalizePhone } from "@fastgo/domain";
import type { OrderAccountPort, PhoneState } from "../data/ports";
import { hasSessionCopy } from "../data/session";
import type { createApiClient } from "./client";
import { NetworkError } from "./errors";

type Client = ReturnType<typeof createApiClient>;

/**
 * GH-125: what the order flow asks about the signed-in account. Nothing is read from the mock tables
 * (RV-28) and nothing is cached: each call asks again, so an account change is seen (RV-18).
 */
export function createApiOrderAccount(client: Client): OrderAccountPort {
  return {
    kind: "api",

    async phoneState(draftPhone): Promise<PhoneState> {
      // Read before the call: its 401 drops the copy.
      const signedIn = hasSessionCopy();
      try {
        const { data, response } = await client.GET("/v1/me");
        // An ended session signs in again (GH-143); a guest verifies the phone by code (CMD-03).
        if (response.status === 401) return signedIn ? "signedOut" : "needsCode";
        if (response.status !== 200 || !data) return "unavailable";
        // The full number only: a masked or missing one normalizes to null and never matches.
        const wanted = normalizePhone(draftPhone);
        const owned = data.phone ? normalizePhone(data.phone) : null;
        return data.phone_verified && wanted !== null && owned === wanted
          ? "verified"
          : "needsCode";
      } catch (error) {
        if (error instanceof NetworkError) return "unavailable";
        throw error;
      }
    },

    async stillSignedIn(userId) {
      try {
        const { data, response } = await client.GET("/v1/me");
        if (response.status === 401) return false;
        return response.status === 200 && data ? data.user_id === userId : "unavailable";
      } catch (error) {
        if (error instanceof NetworkError) return "unavailable";
        throw error;
      }
    },

    // R605: GET /v1/me/balance gives the unpaid return balance (GH-182); reading it here is the web's follow-up (GH-125).
    // Until then there is no amount to show (the API still refuses a cash order with 422 returnFeeDue).
    returnBalanceMillimes: () => null,

    // CMD-03, R101: createOrder makes the light account and refuses a phone that has a full one
    // (422 accountExists). The web writes nothing.
    claimPhone: () => "ok",
  };
}
