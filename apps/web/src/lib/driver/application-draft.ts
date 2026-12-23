import {
  DRIVER_DOCUMENTS,
  DRIVER_VEHICLES,
  type DriverDocumentCode,
  type VehicleCode,
} from "../data/driver";

/**
 * What survives a reload of W08 (FE-05): a phone that opens its camera often reloads the page.
 * ONE key of sessionStorage, never localStorage. Never a file, a file name or a preview.
 */
export const DRAFT_KEY = "fg-driver-application";

export type ApplicationDraft = {
  token: string | null;
  expiresAt: string | null;
  /** The papers the server holds under this token. */
  stored: DriverDocumentCode[];
  fullName: string;
  phone: string;
  vehicle: VehicleCode;
  /** An application may be recorded already: its fields are then locked. */
  maybeSent: boolean;
};

/** `expired`: the token ran out, so the papers are gone; what was typed is still there. */
export type RestoredDraft = ApplicationDraft & { expired: boolean };

export type DraftStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** sessionStorage, or null where reading it throws (blocked cookies, private mode). */
export function sessionStore(): DraftStore | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

const isText = (value: unknown): value is string => typeof value === "string";

function parse(raw: string, now: Date): RestoredDraft | null {
  const d = JSON.parse(raw) as Partial<ApplicationDraft> | null;
  if (!d || !isText(d.fullName) || !isText(d.phone)) return null;
  if (!(DRIVER_VEHICLES as readonly unknown[]).includes(d.vehicle)) return null;
  const known = (kind: unknown) => (DRIVER_DOCUMENTS as readonly unknown[]).includes(kind);
  if (!Array.isArray(d.stored) || !d.stored.every(known)) return null;
  const had = isText(d.token) && d.token !== "" ? d.token : null;
  const lasts = isText(d.expiresAt) && Date.parse(d.expiresAt) > now.getTime();
  const token = lasts ? had : null;
  return {
    token,
    expiresAt: token ? d.expiresAt! : null,
    stored: token ? d.stored : [],
    fullName: d.fullName,
    phone: d.phone,
    vehicle: d.vehicle!,
    maybeSent: token !== null && d.maybeSent === true,
    expired: had !== null && !lasts,
  };
}

/** The draft, or null. An unreadable one is removed; one whose token ran out keeps its text only. */
export function readDraft(store: DraftStore | null, now: Date): RestoredDraft | null {
  try {
    const raw = store?.getItem(DRAFT_KEY);
    if (raw == null) return null;
    let draft: RestoredDraft | null = null;
    try {
      draft = parse(raw, now);
    } catch {
      // not JSON
    }
    if (!draft) removeDraft(store);
    return draft;
  } catch {
    return null;
  }
}

export function writeDraft(store: DraftStore | null, draft: ApplicationDraft): void {
  // Field by field: nothing else a caller holds can slip in.
  const { token, expiresAt, stored, fullName, phone, vehicle, maybeSent } = draft;
  try {
    store?.setItem(
      DRAFT_KEY,
      JSON.stringify({ token, expiresAt, stored, fullName, phone, vehicle, maybeSent }),
    );
  } catch {
    // full or blocked: the form works without a draft
  }
}

export function removeDraft(store: DraftStore | null): void {
  try {
    store?.removeItem(DRAFT_KEY);
  } catch {
    // blocked
  }
}
