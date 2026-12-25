import { normalizePhone } from "@fastgo/domain";
import type { OrderAccountPort, PhoneState } from "../data/ports";
import { getSession, hasSessionCopy, updateContract } from "../data/session";
import type { createApiClient } from "./client";
import { NetworkError } from "./errors";

type Client = ReturnType<typeof createApiClient>;

/**
 * GH-125: what the order flow asks about the signed-in account. Nothing is read from the mock tables
 * (RV-28) and nothing is cached: each call asks again, so an account change is seen (RV-18).
 */
export function createApiOrderAccount(
  client: Client,
  /** For the early notice only: its 401 must not end the session. */
  quiet: Client = client,
): OrderAccountPort {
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

    async signedInUser() {
      try {
        const { data, response } = await client.GET("/v1/me");
        if (response.status === 401) return null;
        return response.status === 200 && data ? data.user_id : undefined;
      } catch (error) {
        if (error instanceof NetworkError) return undefined;
        throw error;
      }
    },

    // R605: only an early notice, so a failed read says nothing: the API still refuses a cash order
    // with 422 returnFeeDue.
    async returnBalanceMillimes() {
      // The route is for private customers: a guest or a merchant sends no request.
      if (getSession()?.kind !== "customer") return null;
      try {
        const { data, response } = await client.GET("/v1/me/balance");
        return response.status === 200 && data ? data.return_balance_millimes : null;
      } catch (error) {
        if (error instanceof NetworkError) return null;
        throw error;
      }
    },

    // BO-10: only an early notice, so a failed read says nothing: the API still refuses the order
    // with 422 accountSuspended.
    async suspended() {
      // A guest has no account that could be suspended: no request.
      if (!hasSessionCopy()) return false;
      try {
        // `quiet`: the page's own reads must still find the copy when the session has ended (GH-143).
        const { data, response } = await quiet.GET("/v1/me");
        if (response.status !== 200 || !data) return false;
        // The same answer says whether "Compte client" is offered: a contract may be approved since the sign-in.
        updateContract({ userId: data.user_id, accountId: data.account_id }, data.contract);
        return data.suspended;
      } catch (error) {
        if (error instanceof NetworkError) return false;
        throw error;
      }
    },

    // CMD-03, R101: createOrder makes the light account and refuses a phone that has a full one
    // (422 accountExists). The web writes nothing.
    claimPhone: () => "ok",
  };
}
