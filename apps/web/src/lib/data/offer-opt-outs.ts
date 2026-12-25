import { isOptOutToken } from "../api/offer-opt-outs";
import { mockDelay } from "./delay";
import { consumeFailNext } from "./mock-db";
import type { OfferOptOutPort } from "./ports";

/** Mock only: a link no message carries, and one asked too many times. Any other well-formed token works. */
export const UNKNOWN_OPT_OUT_TOKEN = "Zz0unknown0token0000AA";
export const LIMITED_OPT_OUT_TOKEN = "Zz0limited0token0000AA";

/** Mock of POST /v1/offer-opt-outs (BO-18). `fg.mock.failNext:offerOptOut` cuts the next call. */
export function createMockOfferOptOut(): OfferOptOutPort {
  return {
    async stop(token) {
      await mockDelay(400);
      if (consumeFailNext("offerOptOut")) return "unavailable";
      if (!isOptOutToken(token) || token === UNKNOWN_OPT_OUT_TOKEN) return "unknown";
      return token === LIMITED_OPT_OUT_TOKEN ? "wait" : "done";
    },
  };
}
