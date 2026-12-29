import { z } from "@/lib/zod";
import {
  type ParcelTypeCode,
  type ServiceCode,
  type ZoneResult,
  normalizePhone,
  DRAFT_LOCK_MS,
  DRAFT_RETENTION_MS,
  PRICE_LINES,
  SURCHARGE_CODES,
  MAX_PARCELS,
  type PriceLine,
  type PriceLines,
  type Quote,
  type Slot,
  type PaymentCode,
  isMapPin,
  MIN_ADDRESS_TEXT,
} from "@fastgo/domain";
import { usesApi } from "../api/domains";
import { readJson, removeKey, writeJson } from "../storage";
import { now } from "./clock";

/**
 * The order draft (CMD-07, decision 3): the only module that touches it, one localStorage key.
 * Addresses and names never go in the URL. Nothing here is a password or a code.
 *
 * GH-143: when a session expires the draft is not removed but locked to its account for
 * DRAFT_LOCK_MS: the same key holds `{ ...draft, lock: { userId, until } }`. While locked it is
 * hidden: loadDraft answers null and the locked idempotency key is never written. The same account
 * gets it back unchanged; another account, a sign-out, the end of the lock (seen on the next read)
 * or a new order deletes it.
 */
export const DRAFT_KEY = "fg.order.draft.v1";
// v2 (GH-10): a quote may lack a price line that PRICE_LINES gained later (e.g. "packaging").
// The storage key keeps its name so a stored v1 draft is found and migrated, never dropped.
const VERSION = 2;

export type AddressDraft = {
  text: string;
  /** True once the visitor picked a suggestion or placed the pin. Free text alone is not enough. */
  confirmed: boolean;
  pin: { x: number; y: number } | null;
  zone: ZoneResult | null;
  landmark: string;
  /** The picked délégation (api, GH-158). Absent on the mock. */
  zoneId?: string;
  /** CMD-02: the street the pin was placed for; another one asks to check the pin. Absent: none typed yet. */
  pinText?: string;
  /** CMD-02: the pin is a suggestion's, not yet moved by the customer: ask to move it to the door. */
  suggested?: boolean;
  /** APP-02: `addressMark` of what the Android app filled in from the account. Another mark now: the customer changed it. */
  prefilledMark?: string;
};

/** What an API quote says that the domain Quote has no field for. */
export type ApiQuoteInfo = {
  departureZoneId: string;
  departureZoneName: string;
  /** The server delivers to the quote's délégation, not to one named in the order body. */
  arrivalZoneId: string;
  arrivalZoneName: string;
  declaredValueMillimes: number | null;
  /** R207: the pickup slot start the night surcharge was decided for. Absent from a draft saved before it: priced again. */
  pickupStartAt?: string | null;
  /** Lines the API gives no amount for (vat, stamp): absent from `lines`, never 0. */
  unpricedLines: PriceLine[];
  taxBasis: "ttc" | "ht" | null;
  /** CMD-02: the pins the quote was asked with. Absent: the side had none. */
  departurePin?: { x: number; y: number } | null;
  arrivalPin?: { x: number; y: number } | null;
  /** CMD-10: the promo code the API priced this quote with. Absent: none. */
  promoCode?: string | null;
  /**
   * R504, R505: the fees this quote announces and the order made from it keeps. Absent only from a draft saved before them; such a quote
   * is dropped on read, except while a submit waits for its answer.
   */
  announcedFees?: {
    retryFeeMillimes: number;
    returnFeeMillimes: number;
    travelFeeMillimes: number;
  };
  /**
   * D8 (ZA3): above this declared value the code is required; the order keeps it. Absent from a draft saved before it: its quote was made
   * with no threshold, so it reads as null.
   */
  codeValueThresholdMillimes?: number | null;
};

/**
 * The quote of the draft. `api` is absent on a mock quote. A line may be missing: the API gives no
 * amount for it (vat, stamp), or the quote was saved before the line existed.
 */
export type DraftQuote = Omit<Quote, "lines"> & { lines: Partial<PriceLines>; api?: ApiQuoteInfo };

export type OrderDraft = {
  version: typeof VERSION;
  updatedAt: number;
  /** updatedAt + 24 h, frozen once a submit was attempted (later edits never extend it). */
  expiresAt: number;
  /** One idempotency key per order attempt (R202). Lives as long as the draft. */
  idempotencyKey: string;
  /** Set when "Valider" was pressed: the key is now in use on the server side. */
  submitAttemptedAt: number | null;
  /** A submit whose answer never came back: only "Réessayer" with the same payload is allowed. */
  /** `body`: the exact bytes sent with the key (api adapter), re-sent unchanged on a retry (R202). */
  /** `cause`: "server" (or "limited", a 429) when an answer came back but does not say if the order exists; else a cut. */
  /** `owner`: the user the attempt was sent as, null for a guest. Only the same sender's retry can tell if the order exists. */
  pendingSubmit: {
    fingerprint: string;
    body?: string;
    cause?: "server" | "limited";
    owner?: string | null;
  } | null;
  sender: {
    address: AddressDraft;
    name: string;
    phone: string;
    slot: Slot | null;
    /** O3: `contactMark` of the name and phone the page filled in from the account. Another mark now: the customer changed them. */
    prefilledContact?: string;
  };
  recipient: {
    address: AddressDraft;
    name: string;
    phone: string;
    instructions: string;
    smsLanguage: "fr" | "ar" | "en";
    save: boolean;
  };
  parcel: {
    type: ParcelTypeCode | null;
    /** Number of parcels as typed: 1 to 10. The weights list has one entry per parcel. */
    count: string;
    /** One weight in kg per parcel, as typed ("2,5"). Each parcel has its own (2 kg included each). */
    weights: string[];
    content: string;
    /** Parsed once, in the language it was typed in (never re-read in another language). */
    declaredValueMillimes: number | null;
    /**
     * True while the declared-value text does not parse (final review I2). The last valid amount
     * stays in declaredValueMillimes but is never sent: the guard keeps the order on W13.
     */
    declaredValueInvalid?: boolean;
    /** Applies to every parcel. */
    fragile: boolean;
    /** GOFAST packaging, applies to every parcel. */
    packaging: boolean;
  };
  service: { code: ServiceCode | null; slot: Slot | null };
  quote: DraftQuote | null;
  /** Id of the quote the customer accepted after a recalculation (R205). */
  acceptedQuoteId: string | null;
  /** Total of the accepted quote that a recalculation replaced ("Avant : …" on W15, R205). */
  previousTotalMillimes: number | null;
  payment: PaymentCode | null;
  /** The CGV and forbidden-items box on W15 (decision 11). */
  termsAccepted: boolean;
  /**
   * R607: the sender accepts that the freight and the return are theirs if the recipient refuses
   * (W15, only with "cashDelivery"). Absent in a draft saved before this field: read as false.
   */
  freightPayerAccepted?: boolean;
  /** Full phone (+216XXXXXXXX) whose SMS code was verified. Cleared when the sender phone changes. */
  verifiedPhone: string | null;
  /** CMD-10: the applied promo code, as the API wrote it. Every quote of the order sends it. Absent: none. */
  promoCode?: string | null;
  /**
   * CMD-10: the code was taken off without the customer asking (refused since, or too many
   * attempts). Said on W14 and W15 until the new price is accepted or another code applied.
   */
  promoNotice?: "invalid" | "limited" | null;
};

/** What the customer can change of an address, as one text. */
export const addressMark = ({ text, landmark, pin, zoneId }: AddressDraft): string =>
  JSON.stringify([text, landmark, pin?.x ?? null, pin?.y ?? null, zoneId || null]);

export const contactMark = ({ name, phone }: { name: string; phone: string }): string =>
  JSON.stringify([name, phone]);

const emptyAddress = (): AddressDraft => ({
  text: "",
  confirmed: false,
  pin: null,
  zone: null,
  landmark: "",
});

export function emptyDraft(at: number = now()): OrderDraft {
  return {
    version: VERSION,
    updatedAt: at,
    expiresAt: at + DRAFT_RETENTION_MS,
    idempotencyKey: crypto.randomUUID(),
    submitAttemptedAt: null,
    pendingSubmit: null,
    sender: { address: emptyAddress(), name: "", phone: "", slot: null },
    recipient: {
      address: emptyAddress(),
      name: "",
      phone: "",
      instructions: "",
      smsLanguage: "fr",
      save: false,
    },
    parcel: {
      type: null,
      count: "1",
      weights: [""],
      content: "",
      declaredValueMillimes: null,
      declaredValueInvalid: false,
      fragile: false,
      packaging: false,
    },
    service: { code: null, slot: null },
    quote: null,
    acceptedQuoteId: null,
    previousTotalMillimes: null,
    payment: null,
    termsAccepted: false,
    verifiedPhone: null,
  };
}

// The shape a saved draft must have to be used (CMD-07). Anything else in storage (edited by hand,
// an older build, a broken write) is deleted on read, so a page never reads a missing field.
const pinShape = z.object({ x: z.number(), y: z.number() }).nullable();
const serviceCode = z.enum(["express", "standard", "scheduled"]);
const zoneShape = z
  .discriminatedUnion("status", [
    z.object({ status: z.literal("in-zone"), services: z.array(serviceCode), zone: z.string() }),
    z.object({ status: z.literal("out-of-zone") }),
    z.object({ status: z.literal("unknown") }),
  ])
  .nullable();
const addressShape = z.object({
  text: z.string(),
  confirmed: z.boolean(),
  pin: pinShape,
  zone: zoneShape,
  landmark: z.string(),
  zoneId: z.string().optional(),
  pinText: z.string().optional(),
  suggested: z.boolean().optional(),
  prefilledMark: z.string().optional(),
});
const slotShape = z.object({ id: z.string(), startUtc: z.string(), endUtc: z.string() }).nullable();
const millimes = z.number().int();
const quoteShape = z
  .object({
    id: z.string(),
    input: z.object({
      service: serviceCode,
      parcelType: z.enum(["document", "small", "medium", "large"]),
      parcels: z
        .array(z.object({ weightG: z.number().int() }))
        .min(1)
        .max(MAX_PARCELS),
      fragile: z.boolean(),
      packaging: z.boolean(),
      zone: z.string(),
      from: z.string(),
      to: z.string(),
    }),
    // partialRecord: a key missing from PRICE_LINES is allowed (older quote), an unknown key is not.
    lines: z.partialRecord(
      z.enum(PRICE_LINES),
      z.object({
        unitMillimes: millimes.nullable(),
        count: z.number().int(),
        totalMillimes: millimes,
      }),
    ),
    totalMillimes: millimes,
    surcharges: z.array(
      z.object({
        code: z.enum(SURCHARGE_CODES),
        amountMillimes: millimes,
        ceilingMillimes: millimes.nullable(),
      }),
    ),
    quotedAt: z.string(),
    expiresAt: z.string(),
    api: z
      .object({
        departureZoneId: z.string(),
        departureZoneName: z.string(),
        arrivalZoneId: z.string(),
        arrivalZoneName: z.string(),
        declaredValueMillimes: millimes.nullable(),
        pickupStartAt: z.string().nullable().optional(),
        unpricedLines: z.array(z.enum(PRICE_LINES)),
        taxBasis: z.enum(["ttc", "ht"]).nullable(),
        promoCode: z.string().nullable().optional(),
        departurePin: pinShape.optional(),
        arrivalPin: pinShape.optional(),
        announcedFees: z
          .object({
            retryFeeMillimes: millimes.nonnegative(),
            returnFeeMillimes: millimes.nonnegative(),
            travelFeeMillimes: millimes.nonnegative(),
          })
          .optional(),
        codeValueThresholdMillimes: millimes.nonnegative().nullable().optional(),
      })
      .optional(),
  })
  .nullable();

const draftShape = z.object({
  version: z.literal(VERSION),
  updatedAt: z.number(),
  expiresAt: z.number(),
  idempotencyKey: z.string().min(1),
  submitAttemptedAt: z.number().nullable(),
  pendingSubmit: z
    .object({
      fingerprint: z.string(),
      body: z.string().optional(),
      cause: z.enum(["server", "limited"]).optional(),
      owner: z.string().nullable().optional(),
    })
    .nullable(),
  sender: z.object({
    address: addressShape,
    name: z.string(),
    phone: z.string(),
    slot: slotShape,
    prefilledContact: z.string().optional(),
  }),
  recipient: z.object({
    address: addressShape,
    name: z.string(),
    phone: z.string(),
    instructions: z.string(),
    smsLanguage: z.enum(["fr", "ar", "en"]),
    save: z.boolean(),
  }),
  parcel: z.object({
    type: z.enum(["document", "small", "medium", "large"]).nullable(),
    count: z.string(),
    weights: z.array(z.string()).max(MAX_PARCELS),
    content: z.string(),
    declaredValueMillimes: millimes.nonnegative().nullable(),
    // Optional: a draft saved before this field is read as readable (it was checked by Continue).
    declaredValueInvalid: z.boolean().optional(),
    fragile: z.boolean(),
    packaging: z.boolean(),
  }),
  service: z.object({ code: serviceCode.nullable(), slot: slotShape }),
  quote: quoteShape,
  acceptedQuoteId: z.string().nullable(),
  previousTotalMillimes: millimes.nullable(),
  payment: z.enum(["cashPickup", "cashDelivery", "account"]).nullable(),
  termsAccepted: z.boolean(),
  freightPayerAccepted: z.boolean().optional(),
  verifiedPhone: z.string().nullable(),
  promoCode: z.string().nullable().optional(),
  promoNotice: z.enum(["invalid", "limited"]).nullable().optional(),
});

/**
 * A draft saved before the parcel count (PR 1b) has one `weightKg`. A one-parcel draft keeps it as
 * the weight of its parcel; its quote (priced the old way) is dropped, so W14 prices it again.
 * Any other old draft is not migrated: it fails the shape check and is cleared.
 */
function migrateWeights(value: unknown): unknown {
  if (typeof value !== "object" || value === null) return value;
  const draft = value as { parcel?: Record<string, unknown> };
  const parcel = draft.parcel;
  if (!parcel || typeof parcel.weightKg !== "string" || "weights" in parcel) return value;
  if (parcel.count !== "1") return value;
  const { weightKg, ...rest } = parcel;
  return {
    ...draft,
    parcel: { ...rest, weights: [weightKg], packaging: false },
    quote: null,
    acceptedQuoteId: null,
    previousTotalMillimes: null,
  };
}

/** v1 to v2: everything the customer typed is kept, only the version number moves. */
function migrateVersion(value: unknown): unknown {
  if (typeof value !== "object" || value === null) return value;
  return (value as { version?: unknown }).version === 1 ? { ...value, version: 2 } : value;
}

/**
 * ADM4: a quote saved before `surcharges` named its one surcharge in `surcharge`, its amount being the surcharge line. It is read as a list, so
 * a saved draft keeps its price.
 */
function migrateSurcharges(value: unknown): unknown {
  if (typeof value !== "object" || value === null) return value;
  const draft = value as { quote?: unknown };
  const quote = draft.quote;
  if (typeof quote !== "object" || quote === null || "surcharges" in quote) return value;
  const old = quote as {
    surcharge?: { code?: unknown; ceilingMillimes?: unknown };
    lines?: { surcharge?: { totalMillimes?: unknown } };
    api?: { surcharge?: unknown };
  };
  const amountMillimes = old.lines?.surcharge?.totalMillimes;
  const applied = old.api ? old.api.surcharge === true : Number(amountMillimes) > 0;
  const surcharges =
    applied && old.surcharge
      ? [
          {
            code: old.surcharge.code,
            amountMillimes,
            ceilingMillimes: old.surcharge.ceilingMillimes,
          },
        ]
      : [];
  return { ...draft, quote: { ...quote, surcharges } };
}

function migrate(value: unknown): unknown {
  return migrateSurcharges(migrateVersion(migrateWeights(value)));
}

/**
 * A quote that lacks a price line, or an API quote that lacks its announced fees (saved before they
 * existed), is dropped so W14 prices the order again; no value is invented for what is missing. Never while a submit waits for its answer: the
 * retry (R202, RV-35) must send the same quote, and the order may already exist on the server. The
 * screens skip a line the quote does not have (presentPriceLines).
 */
function dropIncompleteQuote(draft: OrderDraft): OrderDraft {
  if (draft.pendingSubmit) return draft;
  const lines = draft.quote?.lines as Record<string, unknown> | undefined;
  const unpriced = draft.quote?.api?.unpricedLines ?? [];
  const complete =
    PRICE_LINES.every((line) => lines?.[line] !== undefined || unpriced.includes(line)) &&
    !(draft.quote?.api && !draft.quote.api.announcedFees);
  if (!draft.quote || complete) return draft;
  return { ...draft, quote: null, acceptedQuoteId: null, previousTotalMillimes: null };
}

/**
 * GH-158: a draft written by the mock, opened on the API. An address with no délégation is not
 * confirmed and keeps its text only, and a mock quote is no price. A mock pin (outside Tunisia) goes;
 * a real pin with no délégation is kept (CMD-02). Never while a submit waits (R202).
 */
function dropMockAnswers(draft: OrderDraft): OrderDraft {
  if (draft.pendingSubmit || !usesApi("pricing")) return draft;
  const stale = (address: AddressDraft) =>
    (address.pin != null && !isMapPin(address.pin)) ||
    (!address.zoneId && !address.pin && (address.confirmed || address.zone != null));
  const reset = (address: AddressDraft): AddressDraft =>
    stale(address) ? { ...address, confirmed: false, pin: null, zone: null } : address;
  const mockQuote = draft.quote != null && !draft.quote.api;
  if (!mockQuote && !stale(draft.sender.address) && !stale(draft.recipient.address)) return draft;
  return {
    ...draft,
    sender: { ...draft.sender, address: reset(draft.sender.address) },
    recipient: { ...draft.recipient, address: reset(draft.recipient.address) },
    ...(mockQuote ? { quote: null, acceptedQuoteId: null, previousTotalMillimes: null } : {}),
  };
}

function isDraft(value: unknown): value is OrderDraft {
  return draftShape.safeParse(value).success;
}

const lockShape = z.object({ userId: z.string().min(1), until: z.number() });
type Lock = z.infer<typeof lockShape>;

/**
 * What the key holds, migrated and split from its lock. A corrupted, unknown-version or expired
 * draft, a broken lock and a lock that ran out are deleted and read as null.
 */
function readStored(
  at: number,
): { draft: OrderDraft; lock: Lock | null; asStored: boolean } | null {
  const stored = readJson(DRAFT_KEY);
  if (stored == null) return null;
  const migrated = migrate(stored);
  if (!isDraft(migrated) || at >= migrated.expiresAt) {
    removeKey(DRAFT_KEY);
    return null;
  }
  const { lock: raw, ...draft } = migrated as OrderDraft & { lock?: unknown };
  if (raw === undefined) return { draft: migrated, lock: null, asStored: migrated === stored };
  const lock = lockShape.safeParse(raw);
  if (!lock.success || at >= lock.data.until) {
    removeKey(DRAFT_KEY);
    return null;
  }
  return { draft, lock: lock.data, asStored: false };
}

/**
 * The saved draft, or null. A corrupted, unknown-version or expired draft is deleted and read as
 * null, so the flow starts again instead of breaking. A locked draft is read as null and kept.
 */
export function loadDraft(at: number = now()): OrderDraft | null {
  const found = readStored(at);
  if (!found || found.lock) return null;
  const value = dropMockAnswers(dropIncompleteQuote(found.draft));
  if (value !== found.draft || !found.asStored) writeJson(DRAFT_KEY, value);
  return value;
}

/** True while a locked draft waits for its account; with `key`, only if it is that attempt's. */
export function isDraftLocked(key?: string, at: number = now()): boolean {
  const found = readStored(at);
  return found?.lock != null && (key === undefined || found.draft.idempotencyKey === key);
}

/** The session expired: hides the draft until `userId` is back. A lock is never extended. */
export function lockDraft(userId: string, at: number = now()): void {
  const draft = loadDraft(at);
  if (draft) writeJson(DRAFT_KEY, { ...draft, lock: { userId, until: at + DRAFT_LOCK_MS } });
}

/** Somebody signed in: the owner gets a locked draft back as it was, anybody else deletes it. */
export function unlockDraft(userId: string, at: number = now()): void {
  const found = readStored(at);
  if (!found?.lock) return;
  if (found.lock.userId === userId) writeJson(DRAFT_KEY, found.draft);
  else removeKey(DRAFT_KEY);
}

/**
 * Saves a change. The 24 h window restarts on each edit, until a submit was attempted. A tab that
 * still holds a locked draft writes nothing; any other draft replaces the locked one.
 */
export function saveDraft(draft: OrderDraft, at: number = now()): OrderDraft {
  const next: OrderDraft = {
    ...draft,
    updatedAt: at,
    expiresAt: draft.submitAttemptedAt == null ? at + DRAFT_RETENTION_MS : draft.expiresAt,
  };
  if (!isDraftLocked(draft.idempotencyKey, at)) writeJson(DRAFT_KEY, next);
  return next;
}

/** The same content, whatever the order of the keys. */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  return Object.keys({ ...x, ...y }).every((key) => same(x[key], y[key]));
}

/**
 * First save of a new order. While another draft is locked, only a real change writes (and replaces
 * it): opening a step or sending an empty form is not a new order. Returns `base` when not written.
 */
export function startDraft(
  base: OrderDraft,
  change: (draft: OrderDraft) => OrderDraft,
  at: number = now(),
): OrderDraft {
  const next = change(base);
  if (isDraftLocked(undefined, at) && same(next, base)) return base;
  return saveDraft(next, at);
}

/** Applies an update to the saved draft (or a new one) and saves it. */
export function updateDraft(
  change: (draft: OrderDraft) => OrderDraft,
  at: number = now(),
): OrderDraft {
  const stored = loadDraft(at);
  return stored ? saveDraft(change(stored), at) : startDraft(emptyDraft(at), change, at);
}

/**
 * A step's edit (two tabs): applied to the latest saved draft, not to the copy the tab loaded.
 * Refused (null, nothing written) when the draft the tab shows was cleared or replaced elsewhere, or
 * waits for an order answer (R202): a stale tab never restores a used key or lifts the expiry freeze.
 */
export function editDraft(
  shownKey: string,
  change: (draft: OrderDraft) => OrderDraft,
  at: number = now(),
): OrderDraft | null {
  const stored = loadDraft(at);
  if (!stored || stored.idempotencyKey !== shownKey || stored.pendingSubmit) return null;
  return saveDraft(change(stored), at);
}

/**
 * After the order is validated, or on "Annuler". With `key`, only that attempt's draft, and not while
 * it is locked: a tab that shows the empty form, or a stale one, never removes a hidden draft.
 */
export function clearDraft(key?: string, at: number = now()): void {
  if (key !== undefined) {
    const found = readStored(at);
    if (!found || found.lock || found.draft.idempotencyKey !== key) return;
  }
  removeKey(DRAFT_KEY);
}

/** A side of the home form: the typed street, and on the API the picked délégation (GH-164). */
export type HomeSide = string | { text: string; zoneId?: string };

/**
 * "Voir le prix" on the home page (decision 3): a typed address replaces the draft's address and
 * clears its confirmed state and zone result; an empty side keeps what the draft had. A picked
 * délégation replaces it too, also with no street (the old one may be elsewhere). No zone answer is
 * handed over: W11 and W12 check it when they open.
 */
export function seedFromHome(
  departure: HomeSide,
  arrival: HomeSide,
  at: number = now(),
): OrderDraft {
  const replace = (address: AddressDraft, side: HomeSide): AddressDraft => {
    const { text, zoneId } = typeof side === "string" ? { text: side, zoneId: undefined } : side;
    const typed = text.trim();
    if (typed === "" && !zoneId) return address;
    const next = { ...emptyAddress(), text: typed, landmark: address.landmark };
    return zoneId ? { ...next, zoneId, confirmed: typed.length >= MIN_ADDRESS_TEXT } : next;
  };
  return updateDraft(
    (draft) => ({
      ...draft,
      sender: { ...draft.sender, address: replace(draft.sender.address, departure) },
      recipient: { ...draft.recipient, address: replace(draft.recipient.address, arrival) },
    }),
    at,
  );
}

/** FE-10: what the price simulator of /services asks, kept for the order. */
export type SimulatorChoice = {
  departureZoneId: string;
  arrivalZoneId: string;
  parcelType: ParcelTypeCode;
  /** The weight as typed ("2,5"), of the one parcel. */
  weight: string;
  service: ServiceCode;
};

/**
 * "Commander" under the simulator's price (FE-10): the délégations, the parcel and the offer go into
 * the draft. Nothing is confirmed: W11 and W12 still ask the street, and check the délégation when
 * they open. The street typed for the same délégation is kept, another one's is dropped. The price is
 * not kept: the order makes its own quote. Nothing changes while an order waits for its answer (R202).
 */
export function seedFromSimulator(choice: SimulatorChoice, at: number = now()): OrderDraft {
  const stored = loadDraft(at);
  if (stored?.pendingSubmit) return stored;
  const address = (current: AddressDraft, zoneId: string): AddressDraft =>
    current.zoneId === zoneId ? current : { ...emptyAddress(), zoneId };
  return updateDraft(
    (draft) => ({
      ...draft,
      sender: { ...draft.sender, address: address(draft.sender.address, choice.departureZoneId) },
      recipient: {
        ...draft.recipient,
        address: address(draft.recipient.address, choice.arrivalZoneId),
      },
      parcel: { ...draft.parcel, type: choice.parcelType, count: "1", weights: [choice.weight] },
      service: { code: choice.service, slot: null },
      quote: null,
      acceptedQuoteId: null,
      previousTotalMillimes: null,
      freightPayerAccepted: false,
    }),
    at,
  );
}

/** The phone the code was checked for stays verified only while the draft keeps that phone. */
export function withSenderPhone(draft: OrderDraft, phone: string): OrderDraft {
  const verifiedPhone =
    draft.verifiedPhone != null && draft.verifiedPhone === normalizePhone(phone)
      ? draft.verifiedPhone
      : null;
  return { ...draft, sender: { ...draft.sender, phone }, verifiedPhone };
}
