/**
 * The data layer of the driver app: one interface per domain. The screens use these ports through `./index`, never an
 * adapter. The mock adapter is the default; an API adapter per domain exists behind `VITE_FG_API_DOMAINS` (see `api-domains.ts`). Functions return codes, ids,
 * epoch ms and ISO UTC dates: never display text.
 */
import type {
  FailureReason,
  MissionStatus,
  ParcelTypeCode,
  ProofLevel,
  ServiceCode,
} from "@fastgo/domain";

export type DriverSession = {
  driverId: string;
  firstName: string;
  deviceId: string;
  /** AL20: the number that reaches the logistics manager, `+216` and 8 digits. Null until it is set. */
  managerPhone: string | null;
};

export type DeviceStatus =
  | { known: false }
  /** `firstName` is all the public lookup gives (contract `DriverDeviceHint`: no id). It is empty when the lookup was rate limited (429). */
  | { known: true; driver: { firstName: string }; lockedUntil: number | null };

export type SignInResult =
  | { ok: true; session: DriverSession }
  /** No count: the server never tells how many tries are left (contract, `POST /v1/driver/sessions`). It still counts and locks. */
  | { ok: false; reason: "wrong" }
  | { ok: false; reason: "locked"; lockedUntil: number }
  | { ok: false; reason: "unknownDevice" | "badFormat" | "unavailable" };

/** AL20. `unknown`: no usable answer, the PIN may or may not have changed. `lockedUntil` is server time, as in `signIn`. */
export type ChangePinResult =
  | { ok: true }
  | { ok: false; reason: "locked"; lockedUntil: number }
  | {
      ok: false;
      reason:
        "wrong" | "unchanged" | "badFormat" | "busy" | "signedOut" | "unavailable" | "unknown";
    };

/** `ok: false`: the server did not confirm the end of the session (lost answer, 403, 5xx), so the driver is still signed in. */
export type SignOutResult = { ok: true } | { ok: false };

/** LIV-01 first launch: the SMS code asked for a number. The answer never tells whether a registration is open for it. */
export type SendCodeResult =
  | { ok: true; resendAt: number }
  /** A code was asked for too recently, or the number is locked: nothing new was sent. */
  | { ok: false; reason: "rateLimited"; retryAt: number }
  | { ok: false; reason: "badPhone" | "storage" | "unavailable" };

export type RegisterInput = { phone: string; code: string; pin: string };

export type RegisterResult =
  /** This phone is enrolled. No session is open: sign in with the PIN. */
  | { ok: true }
  | { ok: false; reason: "wrongCode"; attemptsLeft: number }
  | { ok: false; reason: "locked"; retryAt: number }
  /**
   * `busy`: the right code was spent but nothing was enrolled. `storage`: this phone cannot keep its device id, nothing was sent.
   * `unavailable`: no usable answer; the enrolment may or may not have happened.
   */
  | {
      ok: false;
      reason:
        | "expired"
        | "noCode"
        | "deviceTaken"
        | "busy"
        | "badPin"
        | "badPhone"
        | "storage"
        | "unavailable";
    };

/** LIV-01: known device and PIN, and the first launch that makes a device known (#189). Times are epoch ms of the server. */
export interface DriverAuthPort {
  deviceStatus(): Promise<DeviceStatus>;
  /** First launch: asks for the SMS code of this number (E.164). */
  sendRegistrationCode(phone: string): Promise<SendCodeResult>;
  /** First launch: enrols this phone with the SMS code and sets the PIN. */
  registerPhone(input: RegisterInput): Promise<RegisterResult>;
  /**
   * The API adapter sends `transport` (`signInTransport()` in `lib/platform.ts`): `bearer` in the Android app, `cookie`
   * in the iPhone PWA and the browser. With `cookie` it keeps nothing but the answer in memory: the httpOnly session cookie is the
   * session. With `bearer` it keeps the answer's `session_token` in memory and in the Android Keystore (a secure storage plugin),
   * never in localStorage or Preferences.
   */
  signIn(pin: string): Promise<SignInResult>;
  /** AL20: changes the signed-in driver's PIN. The PINs are never stored, logged or put in a URL or an error. */
  changePin(input: { current: string; next: string }): Promise<ChangePinResult>;
  /**
   * The valid session of this device, or null. Mock: read again from the stored device and driver every time (RV-19). API: the answer
   * of the server kept in memory, set by `restore` or `signIn` and cleared by any 401 or by `signOut`. #612: in the Android app a copy
   * in the Keystore gives it back when the app is reopened without network (`api/offline-copy.ts`).
   */
  currentSession(): DriverSession | null;
  /**
   * Asks the server who is signed in (once at app start, before the guard runs). Mock: `currentSession()`. API: `GET /v1/driver/session`;
   * a 401 clears the memory, a network error or a 5xx changes nothing (RV-31: a session is dropped only when the server says so).
   */
  restore(): Promise<DriverSession | null>;
  /**
   * Ends the session. The device id, the enrolment and the PIN count stay. The API adapter tells the server and leaves only on 204 or
   * 401 (already over); on a lost answer, a 403 or a 5xx the cookie may still be valid, so the session stays and the result is
   * `ok: false` (RV-31). The mock always answers `ok: true`.
   */
  signOut(): Promise<SignOutResult>;
  /** Calls `listener` when the session changes here or elsewhere (a sign-in, a sign-out, a 401, another tab). Returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
}

export type DutyState = { onDuty: boolean; since: string | null };

/**
 * `activeMission`: going off duty is refused while a mission is `accepted` or `arrived` (contract `PUT /v1/driver/duty`, 409 STATE_CONFLICT
 * on `on_duty`). Nothing was written. Any other failure (lost answer, 5xx, a busy database) is a plain error, never a refusal.
 */
export type DutyRefusal = "activeMission";

/** Thrown by `DutyPort.set` when the server refuses the change for a reason of the contract. */
export class DutyRefused extends Error {
  readonly reason: DutyRefusal;
  constructor(reason: DutyRefusal) {
    super(`duty refused: ${reason}`);
    this.name = "DutyRefused";
    this.reason = reason;
  }
}

/**
 * LIV-02: available or unavailable. Location is not part of D0. Both calls refuse a driver who is not the signed-in one (they throw).
 * `set` throws `DutyRefused` when the contract refuses; the API adapter never answers a default state when a read fails (RV-28).
 */
export interface DutyPort {
  get(driverId: string): Promise<DutyState>;
  set(driverId: string, onDuty: boolean): Promise<DutyState>;
}

export type MissionKind = "pickup" | "delivery";

/** One end of a mission. The text comes from the order (fixtures here); the coordinates are the only thing a navigation link carries. */
export type MissionStop = {
  /** Who to ask for. Null on the `delivery` stop while the mission is `proposed`: the name comes with `accepted` (AL05 shows none). */
  name: string | null;
  street: string;
  delegation: string;
  note: string | null;
  latitude: number | null;
  longitude: number | null;
  /** Latest time for this stop, ISO UTC, or null. */
  window: string | null;
  /**
   * SUI-03 (D2): the position the recipient shared through the link. Delivery stop only, from `accepted` on; null otherwise and when
   * none was shared. It does not replace `latitude`/`longitude` (the address pin, which R403 compares with the proof).
   */
  recipientPosition: RecipientPosition | null;
};

/** A position the recipient shared (SUI-03), with when (ISO UTC). */
export type RecipientPosition = {
  latitude: number;
  longitude: number;
  accuracyM: number;
  sharedAt: string;
};

/**
 * R402, contract `OfflineCheck`: what the phone gets to check the recipient's code without a network. Only on the parcels of an
 * `accepted` or `arrived` delivery mission of this driver, null when no attempt is left (R401). Never in the web storage and never
 * logged; the Android app's Keystore copy of the missions under way holds it (#612). In memory it is wiped at a verified proof, `deliveryFailed`, the end of the mission, sign-out and `validUntil`.
 */
export type OfflineCheck = {
  alg: "pbkdf2-sha256-t8";
  /** 16 random bytes, base64url without padding (decoded by `lib/delivery-proof.ts`). */
  salt: string;
  iterations: number;
  /** Two lowercase hex characters: the first byte of the derived key. */
  fingerprint: string;
  /** The wrong codes the phone may still refuse offline (R401 limit minus the server's count). */
  maxAttempts: number;
  /** ISO UTC, read against the server clock. */
  validUntil: string;
};

/**
 * LIV-07, R401, contract `AgentValidation`: the driver's request for an agent to validate the delivery of a parcel by phone, on this
 * delivery mission. `validatedAt` is null while the agent has not validated. ISO UTC.
 */
export type AgentValidation = { requestedAt: string; validatedAt: string | null };

export type AgentRefusal =
  /** No network: the request got no answer. */
  | "offline"
  /** 401: the session is over. */
  | "sessionEnded"
  /** 409: the mission is not `arrived`, or the parcel is not `in_transit`. */
  | "illegalMove"
  | "notFound"
  | "unavailable";

export type AgentAskResult =
  | { ok: true; validation: AgentValidation; serverNow: string }
  | { ok: false; reason: AgentRefusal; serverNow: string };

/** A mission for the screens: codes, ids, numbers and ISO dates. `kind` says which stop is the mission's step. */
export type Mission = {
  id: string;
  kind: MissionKind;
  status: MissionStatus;
  trackingCode: string;
  offer: ServiceCode;
  pickup: MissionStop;
  delivery: MissionStop;
  parcels: { count: number; size: ParcelTypeCode; weightGrams: number };
  /** The parcels one by one, for the scan (LIV-05). Empty while the contract omits them (a `proposed` offer). */
  items: {
    parcelId: string;
    barcode: string;
    /** #480: what this delivery mission already did with the parcel, as the server knows it. Null while to hand over, and on a pickup. */
    outcome: "delivered" | "failed" | null;
    offlineCheck: OfflineCheck | null;
    /** The request for an agent on this delivery mission, or null. */
    agentValidation: AgentValidation | null;
  }[];
  /** Cash to collect in millimes, or null. */
  cashMillimes: number | null;
  proofLevel: ProofLevel;
  /** SUI-08: a masked call to the person at this mission's stop can be asked now. */
  canCall: boolean;
  offeredAt: string;
  /** End of the acceptance delay, ISO UTC. Null: no delay is set, the offer does not expire (no countdown). */
  expiresAt: string | null;
  /** BO-15: the place of the mission in a round of the dispatcher. Absent when it is in none (and in rows saved before rounds). */
  round?: {
    roundId: string;
    name: string;
    /** The planned start. Absent in rows saved before the app kept it. */
    startAt?: string;
    position: number;
    stopCount: number;
  } | null;
};

export type MissionRefusal =
  /** Not signed in, or not this driver's mission (the two look the same: nothing is told about another driver's mission). */
  | "notFound"
  /** The refusal reason is empty, too short or too long. */
  | "invalidReason"
  /** The mission is `expired`, or `expiresAt` is set and has passed: it can no longer be accepted or refused. */
  | "expired"
  /** The mission is in any other state than `proposed` (and is not the replay of this answer). */
  | "notOffered"
  /** The driver is off duty (accept only). */
  | "offDuty"
  /** `arrived` only: `occurred_at` is before the acceptance or ahead of the server's skew (400 on `occurred_at`). */
  | "invalidTime"
  /** `arrived` only: the event id was already used for another mission, type or time (409 `eventReused`). */
  | "eventReused"
  /** `arrived` only: the mission thread refuses the move (409 `illegalMove`). The same event id can be sent again. */
  | "illegalMove"
  /** `pickedUp` only: a scanned barcode is not a parcel of this order (400 on `parcels`, `unknownBarcode`). Nothing was written. */
  | "unknownBarcode"
  /** `pickupFailed` only: the reason is `other` and the note is missing or blank (400 on `reason_note`, `required`). */
  | "reasonNoteRequired"
  /** `pickupFailed` only: the photo is unknown, of another mission or already used (400 on `photo_id`). Upload it again. */
  | "photoUsed"
  /** `pickedUp`, `pickupFailed`, `deliveryFailed`: another 400 the app does not map (for example a note over the server's maximum). Final: a retry gets the same answer. */
  | "invalidRequest"
  /** `deliveryFailed` only: a parcel is not one of this mission (400 on `parcels[i].parcel_id`, `unknownParcel`). Nothing was written. */
  | "unknownParcel"
  /** `deliveryFailed` only: a parcel is not `in_transit`, for example already handed over (409 on `parcels[i].status`, `illegalMove`). */
  | "parcelState"
  /** The mission events (`arrived`, `pickedUp`, `pickupFailed`, `deliveryFailed`): no network (the request did not get an answer: cut, timeout). Same event id on the retry. A 401 or a 5xx is `unavailable`, never this. */
  | "offline"
  /** Storage refused the write, or the answer was lost or unexpected: nothing is known to have changed, send it again. */
  | "unavailable";

/**
 * Every answer carries the server's time (`serverNow`, ISO UTC). The phone's clock can be wrong: the countdown and the expiry
 * are read against `expires_at` on the server's time, so the app keeps the offset of the last answer (`lib/server-clock.ts`).
 */
export type MissionResult =
  | {
      ok: true;
      mission: Mission;
      serverNow: string;
      /** `pickedUp` only (R304): the delivery is not offered to this driver, who keeps the parcels. Absent: nothing to say. */
      deliveryOffered?: false;
    }
  | { ok: false; reason: MissionRefusal; serverNow: string };

/** `MissionRefused` of the contract: the id and the new status only. */
export type RefuseResult =
  | { ok: true; refused: { id: string; status: "refused" }; serverNow: string }
  | { ok: false; reason: MissionRefusal; serverNow: string };

/** Why a photo was not stored (contract `POST /v1/missions/{id}/photos`). */
export type PhotoRefusal =
  | "notFound"
  /** 409 `illegalMove`: the mission was never accepted. */
  | "illegalMove"
  /** 200 `MissionPhotoNotStored`: the mission is over; nothing is stored. */
  | "missionEnded"
  /** 400 on `file` (`invalidType`, `tooLarge`). */
  | "invalidPhoto"
  /** 422 `infected`: the scan refused the file. */
  | "photoRefused"
  /** 503, a lost answer, or any other answer: send again with the same key. */
  | "unavailable";

export type PhotoResult =
  | { ok: true; photoId: string }
  /** `offline`: with `unavailable`, the request got no answer at all (cut, timeout). */
  | { ok: false; reason: PhotoRefusal; offline?: true };

/** The reason codes of `pickupFailed` are the contract's `FailureReasonCode` (`FAILURE_REASONS` of the domain). */
export type PickupFailure = {
  eventId: string;
  occurredAt: string;
  reasonCode: FailureReason;
  reasonNote?: string;
  photoId: string;
};

/** The proof of one parcel (contract `DeliveryProof`). The code is typed by the driver: memory only, never stored or logged. */
export type ProofInput =
  | { kind: "code"; code: string; checkedOffline: boolean; offlineFailedAttempts: number }
  | { kind: "photo"; photoId: string }
  | { kind: "signatureAndPhoto"; signaturePhotoId: string; photoId: string };

/** The driver's position at the action (contract `MissionPosition`). */
export type ProofPosition = { lat: number; lng: number; accuracyM: number };

/** Contract `ParcelProofRequest`. The phone makes `eventId`, `occurredAt` (the capture) and reuses them on a retry; `clientSentAt` is the time of the send. */
export type ProofRequest = {
  eventId: string;
  occurredAt: string;
  clientSentAt: string;
  position?: ProofPosition;
  proof: ProofInput;
};

/** Contract `ProofRejectReason`. */
export type ProofRejectReason =
  "codeInvalid" | "timeOutOfWindow" | "clockUntrusted" | "missionEnded" | "stateChanged";

export type ProofRefusal =
  /** 422 `codeInvalid` on `proof.code` (online): `attemptsLeft` from `details.attempts_left`, null when the server gives none. */
  | "codeInvalid"
  /** 422 `agentRequired` (R401 gate): the parcel goes to an agent; no more entry. The phone drops a queued item on this answer. */
  | "agentRequired"
  /** 422 `proofKindNotAllowed` on `proof.kind`: the level does not take this kind. */
  | "proofKindNotAllowed"
  /** 400 `required` on `position`: a `photo` proof needs the position. */
  | "positionRequired"
  /** 400 on `proof.photo_id` or `proof.signature_photo_id`: unknown, of another mission, already used or sent twice. Upload again. */
  | "photoUsed"
  | "illegalMove"
  | "eventReused"
  | "invalidTime"
  /** Another 400 the app does not map. Final. */
  | "invalidRequest"
  | "notFound"
  /** No network: the request got no answer (fetch threw, cut, timeout). Only this runs the R402 offline check; send again with the same `eventId`. */
  | "offline"
  /** 401, 5xx or any other answer: the server did answer (or is unreachable for another reason than the phone's network); nothing is known to have changed; send again with the same `eventId`. Not an offline check. */
  | "unavailable";

/**
 * `ok`: 200 `ProofResult`. `status: "rejected"` is an offline proof the server refused (the parcel stays `in_transit`, an agent alert goes out,
 * the phone does not resend it): `reason` says why. `missionStatus` is `finished` once every parcel is settled.
 */
export type ProofOutcome =
  | {
      ok: true;
      status: "verified" | "rejected";
      reason: ProofRejectReason | null;
      missionStatus: MissionStatus;
      serverNow: string;
    }
  | { ok: false; reason: "codeInvalid"; attemptsLeft: number | null; serverNow: string }
  | { ok: false; reason: Exclude<ProofRefusal, "codeInvalid">; serverNow: string };

/** Contract `FailedParcel`: each parcel has its own photo (a photo is usable once). */
export type FailedParcel = {
  parcelId: string;
  reasonCode: FailureReason;
  reasonNote?: string;
  photoId: string;
  /** The wrong codes the phone refused offline for this parcel (R401). */
  offlineFailedAttempts: number;
};

/** Contract `MissionEventDeliveryFailed` (R501, R502). */
export type DeliveryFailure = {
  eventId: string;
  occurredAt: string;
  position?: ProofPosition;
  parcels: FailedParcel[];
};

export type MissionRead = { missions: Mission[]; serverNow: string };

/**
 * LIV-03 and LIV-04. Both writes refuse a driver who is not the signed-in one. Accept and refuse replay by state, like the contract:
 * a mission already accepted (or refused) by this driver answers ok again and nothing is written, whatever the time or the duty.
 */
export interface MissionPort {
  /** The driver's live missions: `proposed` (not expired), `accepted`, `arrived`. No refused, expired or finished one. Oldest offer first. */
  list(driverId: string): Promise<MissionRead>;
  /** The `proposed` missions of `list`, oldest first. Empty while off duty. */
  offers(driverId: string): Promise<MissionRead>;
  accept(missionId: string): Promise<MissionResult>;
  /**
   * The driver is at the stop (`arrived` event, LIV-05). The phone makes `eventId` (a uuid) and `occurredAt` (ISO UTC) at the time of
   * the tap and reuses them on a retry: the server replays by event. No other event type exists yet (P1c).
   */
  arrived(
    missionId: string,
    event: { eventId: string; occurredAt: string },
  ): Promise<MissionResult>;
  /**
   * LIV-05, R502: the scan is done (`pickedUp` event; the mission must be a `pickup` mission `arrived`). `barcodes` are the codes
   * scanned (at least one); the parcels not scanned are cancelled by the server (regles.md line 53). The mission is `finished` in the answer.
   * Same `eventId` and `occurredAt` on a retry: the server replays by event.
   */
  pickedUp(
    missionId: string,
    event: { eventId: string; occurredAt: string; barcodes: string[] },
  ): Promise<MissionResult>;
  /** R502: the photo of a failed pickup. One `idempotencyKey` per chosen photo, reused on a retry. */
  uploadPhoto(missionId: string, file: Blob, idempotencyKey: string): Promise<PhotoResult>;
  /** R502: the pickup failed (`pickupFailed` event, the mission must be `arrived`). `photoId` comes from `uploadPhoto` and is usable once. */
  pickupFailed(missionId: string, failure: PickupFailure): Promise<MissionResult>;
  /**
   * LIV-06, LIV-07, R401, R402: the delivery proof of one parcel (`POST /v1/parcels/{id}/proofs`; the mission must be `arrived`). The phone makes
   * `eventId` and `occurredAt` once and reuses them on a retry: the server replays by event. `unavailable` means send the same request again.
   */
  submitProof(missionId: string, parcelId: string, request: ProofRequest): Promise<ProofOutcome>;
  /**
   * LIV-07, R401: asks an agent to validate the delivery by phone (`POST /v1/parcels/{id}/validation-requests`; the mission must be
   * `arrived`). Asking twice answers the first request.
   */
  requestAgentValidation(missionId: string, parcelId: string): Promise<AgentAskResult>;
  /** R501, R502: the delivery failed for these parcels (`deliveryFailed` event, delivery mission `arrived`). Photos come from `uploadPhoto`, one per parcel. */
  deliveryFailed(missionId: string, failure: DeliveryFailure): Promise<MissionResult>;
  refuse(missionId: string, reason: string): Promise<RefuseResult>;
  /** Mock only (the real server does it): moves every `proposed` mission whose `expiresAt` is set and at or before `now` (server time) to `expired`. Returns their ids. */
  expireDue(now: number): Promise<string[]>;
}

/* ------------------------------------------------------------------------------------------------------------------------------
 * Cash (LIV-08, LIV-09, FIN-06; R304, R701 to R705). Contract: `cash-sessions*.yaml`, `mission-cash.yaml`.
 * ---------------------------------------------------------------------------------------------------------------------------- */

export type CashSegment = "b2b" | "b2c";
export type CashKind = "freight" | "cod";
export type CashSessionStatus =
  "open" | "declared" | "counted" | "gapPending" | "escalated" | "closed";
export type CashCeilingLevel = "ok" | "warn" | "reached";

/** Contract `MissionCashReason` (PROVISIONAL list). */
export type MissionCashReason = "paidLess" | "paidMore" | "noChange" | "other";
export const MISSION_CASH_REASONS: readonly MissionCashReason[] = [
  "paidLess",
  "paidMore",
  "noChange",
  "other",
];

export type CashTotals = {
  total: number;
  b2b: number;
  b2c: number;
  cod: number;
  freight: number;
};

export type CashCeiling = {
  heldMillimes: number;
  ceilingMillimes: number;
  state: CashCeilingLevel;
};

/** Contract `CashEntry`: one collection of a mission, a line of the session. */
export type CashEntry = {
  id: string;
  missionId: string;
  trackingCode: string;
  parcelId: string | null;
  segment: CashSegment;
  kind: CashKind;
  expectedMillimes: number;
  collectedMillimes: number;
  reason: string | null;
  collectedAt: string;
};

export type CashReceipt = { number: string; party: "driver" | "cashier"; issuedAt: string };

/** Contract `CashSession` / `CashSessionDetail` (the detail has the entries; the list has none, `entries` is empty there). */
export type CashSession = {
  id: string;
  status: CashSessionStatus;
  openedAt: string;
  /** ISO UTC, or null when nothing was collected. */
  handoverDueAt: string | null;
  late: boolean;
  expected: CashTotals;
  /** Only for an `open` session. */
  ceilings: { b2b: CashCeiling; b2c: CashCeiling } | null;
  declaredMillimes: number | null;
  declaredAt: string | null;
  countedMillimes: number | null;
  countedAt: string | null;
  countedBy: { id: string; name: string } | null;
  countReason: string | null;
  gapMillimes: number | null;
  driverConfirmedAt: string | null;
  driverAgreed: boolean | null;
  driverReason: string | null;
  /** Until when the driver may answer a counted gap before it can be settled without them; null otherwise (GH-466). */
  driverAnswerDueAt: string | null;
  /** The gap was decided because the driver had not answered in time; stays true when they answer later (GH-466). */
  settledWithoutDriver: boolean;
  receipts: CashReceipt[];
  entries: CashEntry[];
};

/** Contract `MissionCash`. */
export type MissionCashRecord = {
  missionId: string;
  sessionId: string;
  expectedMillimes: number;
  collectedMillimes: number;
  reason: MissionCashReason | null;
  reasonNote: string | null;
  enteredAt: string;
};

export type CashRefusal =
  /** 404: unknown, or another driver's. */
  | "notFound"
  /** 409 `notFinished` (enter), `notOpen` (declare, enter), `alreadyEntered`, `notCounted` (confirm). Final. */
  | "notFinished"
  | "notOpen"
  | "alreadyEntered"
  | "notCounted"
  /** 422 `noCash`. Final. */
  | "noCash"
  /** 422 `reasonRequired` (a gap or a disagreement without a reason) or 400 `required` on `reason_note`. Final. */
  | "reasonRequired"
  /** 409 KEY_REUSED, or another 400. Final. */
  | "invalidRequest"
  /** The request got no answer (cut, timeout): send again with the same key. */
  | "offline"
  /** 401, 5xx or an answer the app cannot read: nothing is known to have changed, send again with the same key. */
  | "unavailable";

export type CashResult<T> = { ok: true; value: T } | { ok: false; reason: CashRefusal };

/**
 * The driver's own cash. Reads throw when they fail (never an empty answer instead of an error, RV-28). Writes carry an idempotency
 * key made once by the caller and reused on every retry: the server replays by key.
 */
export interface CashPort {
  /** The driver's sessions, newest first, with no entries. `statuses` empty: all. */
  sessions(statuses?: CashSessionStatus[]): Promise<CashSession[]>;
  /** The driver's gaps settled without them that they can still answer (GH-466), newest first. */
  settledUnanswered(): Promise<CashSession[]>;
  /** One session with its entries. Null when it is not this driver's. */
  session(sessionId: string): Promise<CashSession | null>;
  /** R702: the driver says how much they hand over. */
  declare(
    sessionId: string,
    declaredMillimes: number,
    idempotencyKey: string,
  ): Promise<CashResult<CashSession>>;
  /** R702: the driver agrees with the count or not; the two receipts come with the answer. */
  confirm(
    sessionId: string,
    answer: { agree: boolean; reason?: string },
    idempotencyKey: string,
  ): Promise<CashResult<CashSession>>;
  /** LIV-08, AL12: `collectedMillimes` null is "received as expected". */
  enterMissionCash(
    missionId: string,
    entry: {
      collectedMillimes: number | null;
      reason?: MissionCashReason;
      reasonNote?: string;
    },
    idempotencyKey: string,
  ): Promise<CashResult<MissionCashRecord>>;
}

/** LIV-02, R305: one position kept on the phone. `occurredAt` is the sample's own time (phone clock), ISO UTC. */
export type PositionItem = {
  eventId: string;
  occurredAt: string;
  lat: number;
  lng: number;
  accuracyM: number;
};

/**
 * `ok`: the server processed the batch. `unavailable`: lost answer or 5xx, keep and retry. `invalid`: 400 on these items (indexes in the
 * batch): drop them only. `conflict`: 409 `eventReused`, the batch is refused. `ended`: 401 or 403, stop sending.
 */
export type PositionSendResult =
  | { kind: "ok"; recorded: number; ignored: number }
  | { kind: "unavailable" }
  /** `ahead`: refused only because its time is too far after the server's. */
  | { kind: "invalid"; indexes: number[]; ahead?: boolean }
  | { kind: "conflict" }
  | { kind: "ended" };

/** `POST /v1/positions`. Only the signed-in driver sends. Never throws for a network or server problem. */
export interface PositionPort {
  send(driverId: string, items: PositionItem[]): Promise<PositionSendResult>;
}

/** LIV-11, screens AL18 and AL19 (contract `driver-planning.yaml`). Days are Africa/Tunis calendar days (`YYYY-MM-DD`). No amount anywhere. */
export type PlanningZone = { id: string; name: string; nameAr: string; nameEn: string };

/** Counts of one month, never percentages. `week` is Monday to today, null when the month is not the current one. */
export type DriverHistory = {
  month: string;
  firstMonth: string;
  lastMonth: string;
  week: { from: string; to: string; missions: number; succeeded: number } | null;
  missions: number;
  succeeded: number;
  deliveriesTimed: number;
  deliveriesOnTime: number;
  ratings: number;
  starsTotal: number;
  /** The days with a mission, newest first. */
  days: { day: string; missions: number; succeeded: number }[];
};

export type HistoryMission = {
  missionId: string;
  trackingCode: string;
  kind: MissionKind;
  zone: PlanningZone | null;
  /** ISO UTC. */
  doneAt: string;
  succeeded: boolean;
};

export type HistoryDay = { day: string; items: HistoryMission[] };

export const PLANNING_STATES = ["working", "off", "leave", "unavailable", "unplanned"] as const;
export type PlanningState = (typeof PLANNING_STATES)[number];

export type PlanningDay = {
  day: string;
  state: PlanningState;
  /** `HH:MM`, Africa/Tunis. */
  shift: { startTime: string; endTime: string; zones: PlanningZone[] } | null;
  unavailable: boolean;
  rounds: { id: string; name: string; startAt: string; stopCount: number }[];
};

/** The next 14 days, today first. */
export type Planning = { days: PlanningDay[] };

export type ActivityRefusal =
  /** The request got no answer (cut, timeout). */
  | "offline"
  /** 401, or nobody is signed in. */
  | "sessionEnded"
  /** A month or a day outside the history, or an unavailable day outside the 14 days of the planning. */
  | "outOfRange"
  | "unavailable";

export type ActivityResult<T> = { ok: true; value: T } | { ok: false; reason: ActivityRefusal };

/** ZC8 (GES-03, AL20): the driver's vehicle and papers (contract `DriverOwnVehicle`). The server applies the rules (R302). */
export type VehicleKind = "scooter" | "moto" | "voiture" | "utilitaire_leger";
export const PAPER_KINDS = ["licence", "insurance", "inspection"] as const;
export type PaperKind = (typeof PAPER_KINDS)[number];
export type PaperState = "ok" | "expired" | "missing";
export type OwnPaper = {
  paper: PaperKind;
  state: PaperState;
  /** The last valid day (Africa/Tunis, `YYYY-MM-DD`). Null when missing. */
  until: string | null;
  /** Days from today to `until`: 0 on the last valid day, negative once ended. */
  daysLeft: number | null;
  toRenew: boolean;
  blocksMissions: boolean;
};
export type OwnVehicle = {
  /** Null: no vehicle, which refuses every assignment. */
  vehicle: { kind: VehicleKind | null; plate: string | null } | null;
  /** Licence, insurance, inspection, in this order. */
  papers: OwnPaper[];
};

/** The signed-in driver's own history, planning and vehicle, never another's. Nothing throws for a network or server problem. */
export interface ActivityPort {
  /** Without a month: the current one. */
  history(month?: string): Promise<ActivityResult<DriverHistory>>;
  historyDay(day: string): Promise<ActivityResult<HistoryDay>>;
  planning(): Promise<ActivityResult<Planning>>;
  /** The whole list of the days the driver cannot work: it replaces the previous one. Replay by state. */
  setUnavailableDays(days: string[]): Promise<ActivityResult<Planning>>;
  /** ZC8. Never kept on the phone. */
  vehicle(): Promise<ActivityResult<OwnVehicle>>;
}

/** ESP-07 (XC4): the chat with the person who ordered, during a delivery (contract `MissionChat`). No name, phone or account of theirs. */
export type ChatMessage = {
  id: string;
  from: "customer" | "driver";
  text: string;
  /** ISO UTC. */
  sentAt: string;
};
export type MissionChat = {
  state: "open" | "closed";
  /** The customer's messages the driver has not read. */
  unread: number;
  /** Oldest first; empty once closed. */
  messages: ChatMessage[];
};
export type ChatRefusal = "failed" | "tooMany" | "chatFull" | "chatClosed";
export type ChatSendResult =
  { ok: true; id: string; sentAt: string } | { ok: false; reason: ChatRefusal };

export interface ChatPort {
  /** Null: the chat could not be read (lost answer, ended session, unexpected shape). */
  read(missionId: string): Promise<MissionChat | null>;
  /** `key` is the Idempotency-Key: the same for a retry of the same text. Nothing is queued: `failed` is never sent later by itself. */
  send(missionId: string, text: string, key: string): Promise<ChatSendResult>;
  /** The customer's messages up to `upTo` are read. False: not stored, ask again. */
  markRead(missionId: string, upTo: string): Promise<boolean>;
}

/** SUI-08: what asking for a masked call came to. */
export type CallRefusal =
  "failed" | "tooMany" | "callClosed" | "callLimit" | "noPhone" | "callNotStarted" | "callUnknown";
export type CallResult = "ringing" | CallRefusal;

export interface CallPort {
  /** Asks for a masked call with the person at the mission's stop: the driver's phone rings first. `key`: the Idempotency-Key. */
  call(missionId: string, key: string): Promise<CallResult>;
}
