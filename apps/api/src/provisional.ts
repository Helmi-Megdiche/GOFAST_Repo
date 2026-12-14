/**
 * Values GOFAST has not confirmed yet (docs/spec/reponses-gofast.md). Each one is read from the
 * settings in the end (admin-editable); until then this file is the only place they live, and the
 * PR lists them. Nothing here is a business decision.
 */
export const PROVISIONAL = {
  /** Customer session, sliding (days). */
  customerSessionDays: 30,
  /** A customer session never lives longer than this, even when used every hour (days). */
  customerSessionMaxDays: 90,
  /** Staff session (hours). */
  staffSessionHours: 12,
  /** GH-205: driver session (hours), fixed: one shift, the PIN each day. Team decision #189 (like staff), not in the cahier. */
  driverSessionHours: 12,
  /** Most parcels in one order. */
  maxParcelsPerOrder: 10,
  /** List pages. */
  pageSize: 20,
  maxPageSize: 100,
  /** Digits of an SMS code, also of the Google link code. */
  codeLength: 6,
  /** How long an Idempotency-Key is kept (hours). */
  idempotencyHours: 24,
  /**
   * GH-25 B1: wrong second-factor codes in a row (after the right password) that lock a back-office account until an admin
   * resets it. Not in the cahier; NIST SP 800-63B asks for a cap. A question for GOFAST.
   */
  staffCodeFailuresBeforeLock: 10,
  /** Session cookie name. */
  cookieName: "session",
} as const;
