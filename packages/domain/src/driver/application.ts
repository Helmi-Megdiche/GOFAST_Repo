/**
 * BO-11, FE-05 (#62): the documents of a driver application. Source: docs/spec/reponses-gofast.md, page "Devenir livreur" (CIN, licence,
 * carte grise, insurance, photo of the vehicle, bank or post details; the phone is a field of the form). "Rien d'autre" without legal
 * advice. The contract enum and the SQL check (migration 0121) repeat this list; a test compares the three.
 */
export const DRIVER_APPLICATION_KINDS = [
  "cin",
  "licence",
  "registration",
  "insurance",
  "vehicle_photo",
  "bank_details",
] as const;

export type DriverApplicationKind = (typeof DRIVER_APPLICATION_KINDS)[number];
