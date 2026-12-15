/**
 * BO-03 (GH-221, P2a): the staff side of the order list and of the order detail, as pure rules. The database part is in
 * `orders.repo.ts`; nothing here reads a table or the clock.
 */

/** The parameters of `listOrders` that only staff may send (paths/orders.yaml). A customer who sends one gets 400 `staffOnly`. */
export const STAFF_ONLY_PARAMS = [
  "q",
  "service",
  "zone",
  "driver_id",
  "unassigned",
  "late",
] as const;
export type StaffOnlyParam = (typeof STAFF_ONLY_PARAMS)[number];

/** Which of the staff-only parameters are present (a `false` is a parameter that was sent). */
export const staffOnlyFields = (query: Readonly<Record<string, unknown>>): StaffOnlyParam[] =>
  STAFF_ONLY_PARAMS.filter((p) => query[p] !== undefined);

/** An order is read as staff by every account that is not a customer or a merchant (the guard has checked the contract roles). */
export const isStaffRole = (role: string): boolean => role !== "individual" && role !== "merchant";

const TRACKING_TEMPLATE = "FG-XXXX-XXXX";
/** A tracking number or the start of one: `F`, `FG-7K`, `FG-7K4M-2Q`... (R203: FG-XXXX-XXXX, A-Z and 0-9). */
const isTrackingPrefix = (text: string): boolean =>
  text.length >= 1 &&
  text.length <= TRACKING_TEMPLATE.length &&
  [...text].every((c, i) =>
    TRACKING_TEMPLATE[i] === "X" ? /^[A-Z0-9]$/.test(c) : c === TRACKING_TEMPLATE[i],
  );

const PHONE_E164 = /^\+216[0-9]{8}$/;
/** Trigram search needs 3 characters (pg_trgm has nothing to index below that): a shorter name is no search. */
export const NAME_MIN_LENGTH = 3;

export type Search = {
  /** E.164, exact, sender or recipient. */
  phone: string | null;
  /** Upper-cased start of a tracking number. */
  trackingPrefix: string | null;
  /** A LIKE pattern, already escaped (`\` is the escape character), for the trigram index of the names. */
  namePattern: string | null;
};

/**
 * The `q` of the staff list (A02 "numéro, client, téléphone"). A phone is an exact phone search and nothing else. Otherwise the text
 * is searched as a tracking prefix and, from 3 characters, as a name: the branches are OR-ed. When no branch applies the page is empty
 * (no 400, paths/orders.yaml).
 */
export function parseSearch(raw: string): Search {
  const text = raw.trim();
  if (PHONE_E164.test(text)) return { phone: text, trackingPrefix: null, namePattern: null };
  const upper = text.toUpperCase();
  return {
    phone: null,
    trackingPrefix: isTrackingPrefix(upper) ? upper : null,
    namePattern:
      [...text].length >= NAME_MIN_LENGTH ? `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null,
  };
}

/** A search that none of the branches can answer: the page is empty and the database is not asked. */
export const isEmptySearch = (s: Search): boolean =>
  s.phone === null && s.trackingPrefix === null && s.namePattern === null;

export type EventActor = { kind: "system" | "customer" | "staff" | "driver"; name: string | null };

/**
 * Who made a change, for staff (A03). No account is the system. The name is null once the account is closed (R105, RV-18): the closed
 * account holds no name already (`accounts_closed_erased`), and the status is checked again so a join that ever returned one is not shown.
 */
export function eventActorOf(a: {
  hasActor: boolean;
  role: string | null;
  name: string | null;
  status: string | null;
}): EventActor {
  if (!a.hasActor || a.role === null) return { kind: "system", name: null };
  const kind =
    a.role === "individual" || a.role === "merchant"
      ? "customer"
      : a.role === "driver"
        ? "driver"
        : "staff";
  return { kind, name: a.status === "closed" ? null : (a.name ?? null) };
}
