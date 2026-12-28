import type { Mission, MissionStop } from "../ports";
import { AMINE_ID, SAMI_ID } from "./driver-ids";

/**
 * Fake missions of the mock "server" (CLAUDE.md: fake names only, fake coordinates in the Tunis area, no real person or place of a
 * customer). The three missions of Sami are the AL04 mockup: one pickup to do now (cash 48,500), then a delivery and a pickup.
 * A fixture row is a mission plus the driver it belongs to.
 */
export type FixtureMission = Mission & { driverId: string };

const stop = (
  name: string,
  street: string,
  delegation: string,
  latitude: number | null,
  longitude: number | null,
  extra: Partial<MissionStop> = {},
): MissionStop => ({
  name,
  street,
  delegation,
  note: null,
  latitude,
  longitude,
  window: null,
  recipientPosition: null,
  ...extra,
});

/** 13:00 in Tunis (UTC+1) on the day of the mockup. */
const BEFORE_13H = "2026-12-09T12:00:00.000Z";

const YASMINE = stop("Boutique Yasmine", "Avenue Habib Bourguiba", "Tunis Ville", 36.8008, 10.18, {
  window: BEFORE_13H,
});
const AMEL = stop("Amel B.", "Rue Ibn Khaldoun", "Bab Bhar", 36.8065, 10.1815, {
  note: "Près de la pharmacie",
});
/**
 * SUI-03: the same delivery stop after the recipient used the link: a corrected landmark and a shared position (fake, near the pin),
 * shared at 11:20 in Tunis.
 */
const AMEL_SHARED: MissionStop = {
  ...AMEL,
  note: "Près de la pharmacie, porte verte, 1er étage",
  recipientPosition: {
    latitude: 36.8071,
    longitude: 10.1822,
    accuracyM: 15,
    sharedAt: "2026-12-09T10:20:00.000Z",
  },
};
const KARIM = stop("Karim S.", "Lac 1", "Les Berges du Lac", 36.832, 10.24);
const DEPOT_FAKE = stop("Dépôt fictif", "Rue du Test", "Tunis Ville", 36.8, 10.17);

/**
 * LIV-06, R402: the parcels of the delivery fixtures have UUIDs (the offline fingerprint needs one). The recipient codes are fake and live
 * here only: a mission row never holds a code, and the screens never see one. `fingerprint` is the first byte of PBKDF2 over the fake
 * code, `DELIVERY_SALT` and the parcel id at `DELIVERY_ITERATIONS` (a unit test recomputes it). Low iterations, for speed.
 */
export const DELIVERY_PARCEL_A = "5d3a8c10-6b2e-4f41-9a77-1c0e2b8d4a01";
export const DELIVERY_PARCEL_B = "5d3a8c10-6b2e-4f41-9a77-1c0e2b8d4a02";
export const DELIVERY_PARCEL_COD = "5d3a8c10-6b2e-4f41-9a77-1c0e2b8d4a03";
/** Bytes 00 01 02 ... 0f, base64url without padding (the contract's example). */
export const DELIVERY_SALT = "AAECAwQFBgcICQoLDA0ODw";
export const DELIVERY_ITERATIONS = 1000;
export const DELIVERY_SECRETS: Readonly<Record<string, { code: string; fingerprint: string }>> = {
  [DELIVERY_PARCEL_A]: { code: "4821", fingerprint: "d8" },
  [DELIVERY_PARCEL_B]: { code: "7306", fingerprint: "77" },
  [DELIVERY_PARCEL_COD]: { code: "1593", fingerprint: "13" },
};

export const FIXTURE_MISSIONS: readonly FixtureMission[] = [
  {
    id: "mis-1",
    driverId: SAMI_ID,
    kind: "pickup",
    status: "accepted",
    trackingCode: "FG-7K4M-2QXP",
    offer: "express",
    pickup: YASMINE,
    delivery: AMEL,
    parcels: { count: 1, size: "small", weightGrams: 2000 },
    items: [
      {
        parcelId: "par-1",
        barcode: "FG-7K4M-2QXP-1",
        offlineCheck: null,
        agentValidation: null,
        outcome: null,
      },
    ],
    cashMillimes: 48_500,
    proofLevel: "codeOrAgentPhoneWithSignatureAndPhoto",
    canCall: true,
    offeredAt: "2026-12-09T08:00:00.000Z",
    expiresAt: "2026-12-09T08:02:00.000Z",
  },
  {
    id: "mis-2",
    driverId: SAMI_ID,
    kind: "delivery",
    status: "accepted",
    trackingCode: "FG-3H9D-8WLN",
    offer: "standard",
    pickup: KARIM,
    delivery: AMEL_SHARED,
    parcels: { count: 2, size: "medium", weightGrams: 4500 },
    items: [
      {
        parcelId: DELIVERY_PARCEL_A,
        barcode: "FG-3H9D-8WLN-1",
        offlineCheck: null,
        agentValidation: null,
        outcome: null,
      },
      {
        parcelId: DELIVERY_PARCEL_B,
        barcode: "FG-3H9D-8WLN-2",
        offlineCheck: null,
        agentValidation: null,
        outcome: null,
      },
    ],
    cashMillimes: null,
    proofLevel: "codeOrPhotoWithPosition",
    canCall: true,
    offeredAt: "2026-12-09T08:10:00.000Z",
    expiresAt: "2026-12-09T08:12:00.000Z",
  },
  {
    id: "mis-3",
    driverId: SAMI_ID,
    kind: "pickup",
    status: "accepted",
    trackingCode: "FG-5R2T-6BVC",
    offer: "scheduled",
    pickup: KARIM,
    delivery: YASMINE,
    parcels: { count: 1, size: "document", weightGrams: 300 },
    items: [
      {
        parcelId: "par-3",
        barcode: "FG-5R2T-6BVC-1",
        offlineCheck: null,
        agentValidation: null,
        outcome: null,
      },
    ],
    cashMillimes: null,
    proofLevel: "codeOrSignatureAndPhoto",
    canCall: false,
    offeredAt: "2026-12-09T08:20:00.000Z",
    expiresAt: "2026-12-09T08:22:00.000Z",
  },
  {
    // A mission of another driver: tests that nobody sees or changes it.
    id: "mis-amine",
    driverId: AMINE_ID,
    kind: "pickup",
    status: "accepted",
    trackingCode: "FG-9Z1X-4MKP",
    offer: "standard",
    pickup: DEPOT_FAKE,
    delivery: AMEL,
    parcels: { count: 1, size: "small", weightGrams: 1000 },
    items: [
      {
        parcelId: "par-amine",
        barcode: "FG-9Z1X-4MKP-1",
        offlineCheck: null,
        agentValidation: null,
        outcome: null,
      },
    ],
    cashMillimes: null,
    proofLevel: "codeOrPhotoWithPosition",
    canCall: false,
    offeredAt: "2026-12-09T08:30:00.000Z",
    expiresAt: "2026-12-09T08:32:00.000Z",
  },
];

/**
 * A second delivery, at the cash-on-delivery level (the agent path of LIV-06: no photo kind). Not seeded: the list of Sami stays the three
 * missions of the AL04 mockup. A test or the e2e stores it with the missions table.
 */
export const FIXTURE_DELIVERY_COD: FixtureMission = {
  id: "mis-cod",
  driverId: SAMI_ID,
  kind: "delivery",
  status: "accepted",
  trackingCode: "FG-2B6F-9CTR",
  offer: "express",
  pickup: KARIM,
  delivery: AMEL,
  parcels: { count: 1, size: "small", weightGrams: 1500 },
  items: [
    {
      parcelId: DELIVERY_PARCEL_COD,
      barcode: "FG-2B6F-9CTR-1",
      offlineCheck: null,
      agentValidation: null,
      outcome: null,
    },
  ],
  cashMillimes: 48_500,
  proofLevel: "codeOrAgentPhoneWithSignatureAndPhoto",
  canCall: false,
  offeredAt: "2026-12-09T08:40:00.000Z",
  expiresAt: "2026-12-09T08:42:00.000Z",
};

/** Stops used by the dev button "send a new offer". Coordinates are fake. */
export const OFFER_STOPS = { pickup: YASMINE, delivery: AMEL } as const;
