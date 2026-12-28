import { MISSION_ACCEPT_DELAY_S, randomTrackingCode } from "@fastgo/domain";
import { now } from "../../clock";
import { OFFER_STOPS } from "../fixtures/missions";
import type { DriverAuthPort, DutyPort, Mission } from "../ports";
import { MISSIONS_KEY, writeTable } from "./tables";
import { loadMissions, toMission, type Row } from "./missions";

/**
 * Dev only (RV-43): the "send a new offer" tool of the dev screen. It is built from the dev screen alone, which production
 * does not ship, so nothing in a production bundle can offer a fake mission. The marker below is checked by `check:dist`.
 */
export const DEV_OFFER_TOOL_MARKER = "fg-driver-dev-offer-tool";

export type SendTestOfferResult =
  { ok: true; mission: Mission } | { ok: false; reason: "notFound" | "offDuty" | "unavailable" };

export type DevOfferTool = {
  readonly marker: typeof DEV_OFFER_TOOL_MARKER;
  /**
   * Offers a new mission to this driver. Nothing is offered while off duty. `delay` (default) expires after the accept delay;
   * `noDelay` has `expiresAt: null`: no countdown, no expiry (the contract's "no delay set").
   */
  sendTestOffer(driverId: string, kind?: "delay" | "noDelay"): Promise<SendTestOfferResult>;
};

export function createDevOfferTool(
  auth: Pick<DriverAuthPort, "currentSession">,
  duty: Pick<DutyPort, "get">,
): DevOfferTool {
  return {
    marker: DEV_OFFER_TOOL_MARKER,
    async sendTestOffer(driverId, kind = "delay") {
      if (auth.currentSession()?.driverId !== driverId) return { ok: false, reason: "notFound" };
      if (!(await duty.get(driverId)).onDuty) return { ok: false, reason: "offDuty" };
      const at = now();
      const trackingCode = randomTrackingCode();
      const row: Row = {
        id: `mis-${crypto.randomUUID()}`,
        driverId,
        kind: "pickup",
        status: "proposed",
        trackingCode,
        offer: "express",
        pickup: OFFER_STOPS.pickup,
        delivery: OFFER_STOPS.delivery,
        parcels: { count: 1, size: "small", weightGrams: 2000 },
        items: [
          {
            parcelId: `par-${crypto.randomUUID()}`,
            barcode: `${trackingCode}-1`,
            offlineCheck: null,
            agentValidation: null,
            outcome: null,
          },
        ],
        cashMillimes: 48_500,
        proofLevel: "codeOrAgentPhoneWithSignatureAndPhoto",
        canCall: false,
        offeredAt: new Date(at).toISOString(),
        expiresAt:
          kind === "noDelay" ? null : new Date(at + MISSION_ACCEPT_DELAY_S * 1000).toISOString(),
      };
      const missions = loadMissions();
      if (!writeTable(MISSIONS_KEY, new Map(missions).set(row.id, row)))
        return { ok: false, reason: "unavailable" };
      return { ok: true, mission: toMission(row) };
    },
  };
}
