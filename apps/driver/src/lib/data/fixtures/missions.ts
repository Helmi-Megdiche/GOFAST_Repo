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
const KARIM = stop("Karim S.", "Lac 1", "Les Berges du Lac", 36.832, 10.24);
const DEPOT_FAKE = stop("Dépôt fictif", "Rue du Test", "Tunis Ville", 36.8, 10.17);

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
    items: [{ parcelId: "par-1", barcode: "FG-7K4M-2QXP-1" }],
    cashMillimes: 48_500,
    proofLevel: "codeOrAgentPhoneWithSignatureAndPhoto",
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
    delivery: AMEL,
    parcels: { count: 2, size: "medium", weightGrams: 4500 },
    items: [
      { parcelId: "par-2a", barcode: "FG-3H9D-8WLN-1" },
      { parcelId: "par-2b", barcode: "FG-3H9D-8WLN-2" },
    ],
    cashMillimes: null,
    proofLevel: "codeOrPhotoWithPosition",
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
    items: [{ parcelId: "par-3", barcode: "FG-5R2T-6BVC-1" }],
    cashMillimes: null,
    proofLevel: "codeOrSignatureAndPhoto",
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
    items: [{ parcelId: "par-amine", barcode: "FG-9Z1X-4MKP-1" }],
    cashMillimes: null,
    proofLevel: "codeOrPhotoWithPosition",
    offeredAt: "2026-12-09T08:30:00.000Z",
    expiresAt: "2026-12-09T08:32:00.000Z",
  },
];

/** Stops used by the dev button "send a new offer". Coordinates are fake. */
export const OFFER_STOPS = { pickup: YASMINE, delivery: AMEL } as const;
