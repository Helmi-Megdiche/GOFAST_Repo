import type { CallResult } from "./call";
import type { NewsItem } from "./news";
import type { OrderChatView, SendChatResult } from "./chat";
import type { Pin } from "@fastgo/domain";
import type { AddressSearchAnswer } from "@fastgo/ui/address";
import type { components } from "@fastgo/contract";
import type { DriverDocumentCode, VehicleCode } from "./driver";
import type { CompanyChanges, CompanyContract, CompanyProfile } from "./company";
import type {
  ParcelTypeCode,
  PaymentCode,
  PriceInput,
  RecurringDay,
  ServiceCode,
  ZoneResult,
} from "@fastgo/domain";
import type { AddressDraft, DraftQuote } from "../order/draft";
import type { OrderRequest } from "../order/request";
import type { Locale } from "@fastgo/i18n";
import type { OrderDetailResult, WeightPriceDecision, WeightPriceResult } from "./account-orders";
import type { LabelFormat, LabelOrder, PrintResult } from "./labels";
import type { InvoiceResult, InvoicesPage, InvoicesSlice, InvoicesSliceQuery } from "./invoices";
import type { CancelAcceptance, CancelOffer, CancelRecord } from "./cancel-option";
import type { CancelResult } from "./cancel";
import type { CreateOrderResult } from "./orders";
import type { ListOptions, OrderRow, OrdersPage, OrdersQuery } from "./orders-page";
import type {
  RecipientLinkResult,
  RecipientLinkUpdate,
  RecipientUpdateResult,
} from "./recipient-links";
import type { TrackingResult } from "./tracking";
import type { OrderStatus } from "./states";
import type { SendResult as MockSendResult, VerifyResult as MockVerifyResult } from "./otp";
import type { RateOrderResult, RatingInput } from "./rating";
import type { DeliveryDriverView } from "./delivery-driver";
import type { Session } from "./session";
import type { ApiKey, ApiKeyInput, CreatedApiKey, TestOrder } from "./api-keys";
import type { CreatedWebhook, Webhook, WebhookInput } from "./webhooks";
import type { NotificationPrefs } from "./accounts";
import type { Profile } from "./profile";
import type { SavedAddress, SavedRecipient } from "./address-book";
import type {
  ClaimContext,
  ClaimResult,
  ClaimsPage,
  CreateClaimResult,
  NewClaim,
  PostMessageResult,
  OpenResult,
  ReopenResult,
  UploadResult,
} from "./claims";
import type { AttachmentMeta } from "./claim-model";
import type {
  MerchantResult,
  PickupPoint,
  PickupPointInput,
  TeamInvite,
  TeamMember,
  TeamRole,
} from "./team";
import type { ContactRequestType } from "./contact";
import type {
  CodPayoutDetail,
  CodPayoutPage,
  CreditBalance,
  MerchantDashboard,
  ReturnsAnalysis,
  Statement,
} from "./merchant-money";
import type { ImportRequest, ImportResult } from "./order-import";
import type { FormErrorCode } from "../forms/schemas";

/**
 * W16. `pickup` is null when the source does not give the window (api, #140). `cancelOffer` and
 * `cancel` are what the cancel block needs, so W16 reads the order once; `cancelOffer` is null when
 * there is no cancel block (mock: a guest, or another account's order).
 */
export type OrderConfirmation = {
  code: string;
  pickup: { startUtc: string; endUtc: string } | null;
  /** CMD-06: the slip in the page's language; null when there is none. */
  slipHref: ((locale: Locale) => string) | null;
  status: OrderStatus;
  cancelOffer: CancelOffer | null;
  cancel: CancelRecord | null;
};

/** C01 (ESP-03). Codes, millimes and ISO dates only. */
export type HomeDashboard = {
  /** First name only, for the greeting. */
  firstName: string;
  /** `etaUtc` absent or null: no time yet, the card says the sentence of the status. */
  inProgress: (OrderRow & {
    parcelCount: number;
    etaUtc?: string | null;
    etaFromUtc?: string | null;
  })[];
  /** The last three orders that ended (not canceled), newest first. */
  lastDeliveries: OrderRow[];
  /** All that the account owes, invoices and return fees included (ESP-03, R605). */
  amountDueMillimes: number;
};

export interface HomePort {
  readonly kind: "mock" | "api";
  /** Everything or a throw: NetworkError, AuthRequiredError or ServerError. */
  getDashboard(session: Session): Promise<HomeDashboard>;
}

export type OrderCopyAddressView = {
  text: string;
  landmark: string;
  pin: { x: number; y: number } | null;
  /** The délégation of the order; null when none is known (always on the mock). */
  zoneId: string | null;
};

/** CMD-11: no price, slot, promo code or payment. A text the order no longer has is empty. */
export type OrderCopyView = {
  sender: { name: string; phone: string; address: OrderCopyAddressView };
  recipient: {
    name: string;
    phone: string;
    address: OrderCopyAddressView;
    instructions: string;
    smsLanguage: "fr" | "ar" | "en";
  };
  parcel: {
    type: ParcelTypeCode;
    /** The declared weight of each parcel, never the measured one. */
    weightsG: number[];
    content: string;
    declaredValueMillimes: number | null;
    fragile: boolean;
    packaging: boolean;
    /** Cash on delivery of each parcel, 0 when none. */
    codMillimes: number[];
  };
  service: ServiceCode;
};

export type OrderCopyResult = { status: "found"; copy: OrderCopyView } | { status: "notFound" };

/**
 * CMD-11: a day of a recurring order. A waiting day past its pickup start reads "missed", or
 * "skipped" when the order was stopped before that start.
 */
export type RecurringPastDay = {
  day: string;
  startAt: string;
  state: "ordered" | "waiting" | "skipped" | "missed";
  reason: string | null;
  trackingNumber: string | null;
};

export type RecurringView = {
  id: string;
  /** Of the source order. */
  trackingNumber: string;
  recipientName: string;
  /** 1 Monday to 7 Sunday. */
  weekdays: number[];
  pickupStart: string;
  pickupEnd: string;
  service: ServiceCode;
  paymentMode: PaymentCode;
  agreedTotalMillimes: number;
  /** R205: the announced fees said yes to with that total. */
  agreedFees: { retryFeeMillimes: number; returnFeeMillimes: number; travelFeeMillimes: number };
  nextDay: RecurringDay | null;
  waiting: (RecurringDay & { reason: string })[];
  recentDays: RecurringPastDay[];
  stopped: boolean;
};

/** The finished order that is repeated. */
export type RepeatSource = {
  orderId: string;
  status: OrderStatus;
  copy: OrderCopyView;
};

export type RecurringCreateInput = {
  sourceOrderId: string;
  weekdays: number[];
  pickupStart: string;
  pickupEnd: string;
  paymentMode: PaymentCode;
  freightPayerAccepted: boolean;
  quoteId: string;
  acceptedTotalMillimes: number;
};

/** "requote": the price is not that one any more, nothing was written; "conflict": it changed meanwhile. */
export type RecurringWrite<T> =
  | { status: "ok"; value: T }
  | { status: "requote" }
  | { status: "refused"; reason: string }
  | { status: "conflict" };

/** CMD-11. Reads and writes throw NetworkError, AuthRequiredError or ServerError; a lost write is retried with its key. */
export interface RecurringPort {
  list(session: Session): Promise<RecurringView[]>;
  /** What the source order gives to each new one, for the price of a day. */
  getCopy(session: Session, id: string): Promise<OrderCopyView>;
  getSource(
    session: Session,
    code: string,
  ): Promise<{ status: "found"; source: RepeatSource } | { status: "notFound" }>;
  create(session: Session, input: RecurringCreateInput, key: string): Promise<RecurringWrite<null>>;
  stop(session: Session, id: string): Promise<RecurringWrite<null>>;
  skip(session: Session, id: string, day: string): Promise<RecurringWrite<null>>;
  /** The yes to a waiting day; `value` is the tracking number of its order. */
  orderDay(
    session: Session,
    id: string,
    day: string,
    price: { quoteId: string; acceptedTotalMillimes: number; freightPayerAccepted: boolean },
    key: string,
  ): Promise<RecurringWrite<string>>;
}

/** One interface per data domain, two adapters (mock and api). Components never import an adapter. */
export interface OrdersPort {
  readonly kind: "mock" | "api";
  /** The exact request body to store in the draft before the first send; undefined when none is needed. */
  prepare(request: OrderRequest): string | undefined;
  /** `body` is the stored bytes of a retry: re-sent unchanged. Throws NetworkError when the answer is lost. */
  /** `asGuest`: sent without the session cookie, to replay a guest's order after a sign-in (R202). */
  createOrder(
    request: OrderRequest,
    key: string,
    body?: string,
    asGuest?: boolean,
  ): Promise<CreateOrderResult>;
  /** Mock: the lookup by key. Api: only what this browser saw placed (there is no route; a replay settles it). */
  findOrderByKey(key: string): Promise<string | null>;
  /** How long the server remembers a key; null when it never forgets (mock). */
  readonly keyLifetimeMs: number | null;
  /** C02. Throws NetworkError, AuthRequiredError or ServerError. */
  /**
   * `fresh` asks the source again; the api adapter otherwise keeps the list it read for the screen.
   * `bounded` reads the query's period only (month, else the last 30 days), and a full tracking
   * number searched is found outside it.
   */
  listOrders(session: Session, query: OrdersQuery, options?: ListOptions): Promise<OrdersPage>;
  /** APP-04 (AC16): what happened to the newest orders. Throws NetworkError, AuthRequiredError or ServerError. */
  listNews(session: Session): Promise<NewsItem[]>;
  /**
   * CMD-06, W16. Null when there is no such order. Api: needs a session and throws like
   * getOrderDetail. Mock: reads this device's orders, so a guest has one too.
   */
  getConfirmation(session: Session | null, code: string): Promise<OrderConfirmation | null>;
  /** C03, by tracking number. Another account's order answers like an unknown one. */
  getOrderDetail(session: Session, code: string): Promise<OrderDetailResult>;
  /** CMD-11: what was typed for a past order, to order it again. Throws like getOrderDetail. */
  getOrderCopy(session: Session, code: string): Promise<OrderCopyResult>;
  /**
   * CMD-08. Replay by state: no Idempotency-Key. `input` is what the dialog showed: the fee, and
   * the amount it named when the fee applies (RV-05, #152).
   */
  cancelOrder(session: Session, code: string, input: CancelAcceptance): Promise<CancelResult>;
  /**
   * R208, merchant space: accept or refuse the new price. `totalMillimes` is the total the screen
   * showed (RV-05). Replay by state: no Idempotency-Key.
   */
  answerWeightPrice(
    session: Session,
    code: string,
    decision: WeightPriceDecision,
    totalMillimes: number,
  ): Promise<WeightPriceResult>;
  /**
   * ESP-07: rates the delivery, once and for good. Replay by state: no Idempotency-Key.
   */
  rateOrder(session: Session, code: string, input: RatingInput): Promise<RateOrderResult>;
  /**
   * SUI-06: the driver of an order under way. Null when there is no such order for this account;
   * another refusal reads as none. A cut, a 429 or a 5xx throws: the read failed.
   */
  getOrderDriver(session: Session, code: string): Promise<DeliveryDriverView | null>;
  /**
   * SUI-08: asks for a masked call with the driver: this person's phone rings first. `key` is the Idempotency-Key of this request.
   * Never throws.
   */
  callDriver(session: Session, code: string, key: string): Promise<CallResult>;
  /**
   * ESP-07: the chat with the driver of one order. Null and refusals as getOrderDriver; another
   * refusal reads as a closed chat with nothing in it.
   */
  getOrderChat(session: Session, code: string): Promise<OrderChatView | null>;
  /** Writes to the driver. `key` is the Idempotency-Key of this text. Never throws. */
  sendOrderChatMessage(
    session: Session,
    code: string,
    text: string,
    key: string,
  ): Promise<SendChatResult>;
  /** Marks the driver's messages read up to `upTo`. Replay by state. Throws when it was not done. */
  readOrderChat(session: Session, code: string, upTo: string): Promise<void>;
  /** R208: the tracking numbers of the orders whose new price waits for the merchant (P01). */
  listPricesToAnswer(session: Session): Promise<string[]>;
  /** SUI-01, public. Never throws: a failure is `unavailable`. */
  lookupTracking(code: string): Promise<TrackingResult>;
  /** SUI-02, public, the token is the proof. Never throws: a failure is `unavailable`. */
  lookupRecipientLink(token: string): Promise<RecipientLinkResult>;
  /** SUI-06, public, the token is the proof. As getOrderDriver; null for a dead link. */
  getRecipientLinkDriver(token: string): Promise<DeliveryDriverView | null>;
  /** SUI-03, public, the token is the proof. Replay by state, no Idempotency-Key. Never throws: a failure is `unavailable`. */
  updateRecipientLink(token: string, update: RecipientLinkUpdate): Promise<RecipientUpdateResult>;
}

/**
 * MER8 (PRO-06, P09): the parcel labels of the company. Under `orders`. 401, 5xx and a cut throw
 * AuthRequiredError, ServerError and NetworkError. Nothing is cached here.
 */
export interface LabelsPort {
  readonly kind: "mock" | "api";
  /** The orders not picked up yet that still have a parcel to collect, newest first. */
  listToLabel(session: Session): Promise<LabelOrder[]>;
  /** GET /v1/parcel-labels: one page per parcel still to collect, at most 50 orders. */
  print(
    session: Session,
    orderIds: string[],
    locale: Locale,
    format: LabelFormat,
  ): Promise<PrintResult>;
}

/** What the funnel needs from GET /v1/services. A null amount is one GOFAST has not set. */
export type Terms = {
  quoteValidityMinutes: number;
  claimReportDelayHours: number;
  claimAnswerHours: number;
  /** FE-02: express, hours after the pickup; standard, 1 is the day of the pickup. Null: an older API does not say. */
  promiseExpressHours: number | null;
  promiseStandardDays: number | null;
};

export type Catalog = {
  offers: {
    code: ServiceCode;
    fromMillimes: number | null;
    packagingMillimes: number | null;
    cutoffTime: string | null;
  }[];
  parcelTypes: { code: ParcelTypeCode; maxWeightG: number | null; maxSideCm: number | null }[];
  /** FE-03: the objects not carried, in the three languages. Null while not set. */
  forbiddenObjects: Record<Locale, string> | null;
  declaredValueFeeMillimes: number | null;
  fragileFeeMillimes: number | null;
  retryFeeMillimes: number | null;
  returnFeeMillimes: number | null;
  /** R505: the travel fee of a pickup made impossible by the customer. */
  failedPickupFeeMillimes: number | null;
  /** ZA4: the times the pages announce, as set today. */
  terms: Terms;
  /** The délégations of the picker (api). */
  zones: { id: string; name: string; nameAr: string; nameEn: string; governorate: string }[];
};

export type QuoteAsk = {
  input: PriceInput;
  departure: AddressDraft;
  arrival: AddressDraft;
  declaredValueMillimes: number | null;
  /** R207: the start of the pickup slot chosen (ISO); it decides the night surcharge. Null: none chosen yet. */
  pickupStartAt: string | null;
  /** CMD-10: the promo code to price with. The API computes the discount. */
  promoCode?: string | null;
};

export type ZoneSide = "departure" | "arrival";

export type QuoteAnswer =
  | { status: "ok"; quote: DraftQuote }
  | {
      status: "zoneRefused";
      sides: Partial<Record<ZoneSide, "outOfZone" | "addressUnconfirmed">>;
    }
  /** `fields`: service, fragile, packaging or surcharge. */
  | { status: "priceUnavailable"; fields: string[] }
  | { status: "parcelsRefused"; reason: "tooManyParcels" | "tooHeavy" }
  /** CMD-10: 422 promoInvalid, one answer for every cause. Only for an ask with a code. */
  | { status: "promoRefused" }
  /** CMD-10: 429 for an ask with a code (too many wrong codes). A price without one may still be had. */
  | { status: "promoLimited" }
  /** 429 for an ask without a code: the visitor must wait. */
  | { status: "limited" }
  /** 5xx, a cut or an answer with no meaning here: no amount is shown. */
  | { status: "unavailable" };

/** "limited": 429, the visitor must wait. "unavailable": any other answer with no meaning here. */
export type ZoneAnswer = ZoneResult | { status: "limited" } | { status: "unavailable" };

/** FE-10 (W05): a served délégation and its shape for the public map. Display only (R201). */
export type ZoneOutline = {
  id: string;
  name: string;
  nameAr: string;
  nameEn: string;
  governorate: string;
  governorateAr: string;
  governorateEn: string;
  /** A GeoJSON MultiPolygon ([lng, lat]); null while the zone has none. */
  outline: number[][][][] | null;
};

export interface PricingPort {
  readonly kind: "mock" | "api";
  /** Api: false until the catalog is read, so nothing is offered without a known price. */
  packagingPriced(service: ServiceCode, parcelType: ParcelTypeCode): boolean;
  /** Read once and kept; null when it cannot be read (the next call tries again). */
  loadCatalog(): Promise<Catalog | null>;
  forgetCatalog(): void;
  /** Api: a good answer is kept for the page load; null when it cannot be read. Mock: null. */
  loadOutlines(): Promise<ZoneOutline[] | null>;
  checkZone(address: Pick<AddressDraft, "text" | "pin" | "zoneId">): Promise<ZoneAnswer>;
  /** CMD-02. Never throws. */
  searchAddresses(text: string, signal: AbortSignal): Promise<AddressSearchAnswer>;
  /** `at` is this device's time of the request (R205). */
  quote(ask: QuoteAsk, at: number): Promise<QuoteAnswer>;
}

/** The code purposes of the auth port: sign-up, password reset, the order code, joining a company... */
export type AuthPurpose = "signUp" | "reset" | "order" | "googlePhone" | "appSignIn" | "teamJoin";

/** One wait for every 429 (countdown message): retryAt is an ISO time. */
export type AuthWait = { status: "wait"; retryAt: string };
/** 5xx, network cut or timeout: nothing is known to have changed. */
export type AuthUnavailable = { status: "unavailable" };

export type SignInResult =
  | { status: "ok"; session: Session; locale: Locale }
  | { status: "invalidCredentials" }
  | AuthWait
  | AuthUnavailable;

export type AuthSendResult = MockSendResult | AuthWait | AuthUnavailable;

/** On the api, "ok" carries the proof (phone_check_id) that sign-up and reset must send. */
export type AuthVerifyResult =
  | { status: "ok"; checkId?: string }
  | Exclude<MockVerifyResult, { status: "ok" }>
  | AuthUnavailable;

export type SignUpInput = {
  kind: "customer" | "merchant";
  name: string;
  phone: string;
  password: string;
  locale: Locale;
  /** PRO-01, FIN-01: a merchant's, printed on the invoices; absent when not given. */
  taxNumber?: string;
  billingAddress?: string;
};

export type SignUpResult =
  | { status: "created"; session: Session }
  | { status: "phoneTaken" }
  | { status: "tooShort" }
  | { status: "tooEasy" }
  | { status: "notVerified" }
  /** 400 on the tax number or the billing address: no account. */
  | { status: "companyRefused" }
  | AuthWait
  | AuthUnavailable;

/** SEC2 (PRO-01): a company that invited the phone just proved. */
export type TeamInvitation = {
  id: string;
  companyName: string;
  role: TeamRole;
  /** ISO time. */
  expiresAt: string;
};

export type OpenInvitationsResult =
  | { status: "ok"; invitations: TeamInvitation[] }
  /** R101: the phone has an account; it joins nothing. */
  | { status: "phoneTaken" }
  | { status: "notVerified" }
  | AuthWait
  | AuthUnavailable;

export type AcceptInvitationInput = {
  invitationId: string;
  phone: string;
  password: string;
  locale: Locale;
};

export type AcceptInvitationResult =
  | { status: "created"; session: Session }
  /** Canceled, expired or already accepted. */
  | { status: "gone" }
  | { status: "phoneTaken" }
  | { status: "tooShort" }
  | { status: "tooEasy" }
  | { status: "notVerified" }
  | AuthWait
  | AuthUnavailable;

/**
 * ESP-09 (#222): one call of POST /v1/sessions/google. The ID token is the caller's, held in memory only.
 * A new person adds `phone`, `phoneCheckId` and `termsAccepted`; a known e-mail adds `linkCode` on the second call.
 */
export type GoogleSessionInput = {
  credential: string;
  locale: Locale;
  phone?: string;
  phoneCheckId?: string;
  termsAccepted?: boolean;
  linkCode?: string;
};
export type GoogleSessionResult =
  | { status: "ok"; session: Session; locale: Locale }
  /** 422 phone_check_id phoneRequired: a new person, the phone comes next. */
  | { status: "phoneRequired" }
  /** 422 credential linkCodeRequired: the code was sent by SMS to the phone of the existing account. */
  | { status: "linkCodeRequired" }
  | { status: "linkWrong"; attemptsLeft: number }
  | { status: "linkExpired" }
  | { status: "linkNoCode" }
  | { status: "otherGoogleAccount" }
  | { status: "termsRequired" }
  | { status: "phoneTaken" }
  /** 422 phone_check_id invalid: the proof is spent, expired or for another phone. */
  | { status: "phoneCheckInvalid" }
  /** The phone cannot be normalized to E.164: nothing was sent. */
  | { status: "phoneInvalid" }
  /** 403: a staff or driver account. */
  | { status: "forbidden" }
  /** 401: the token is refused (expired, wrong audience, e-mail not verified). */
  | { status: "invalidCredential" }
  /** 503: Google's keys cannot be read. */
  | { status: "providerUnavailable" }
  | AuthWait
  | AuthUnavailable;

export type ResetResult =
  | { status: "ok" }
  | { status: "tooShort" }
  | { status: "tooEasy" }
  | { status: "notVerified" }
  /** A retry after "unavailable" got 422: the first call may have changed the password. */
  | { status: "maybeChanged" }
  | AuthWait
  | AuthUnavailable;

/**
 * GH-125: the account reads of the order flow (sender phone, R605 balance), selected by `auth`.
 * "signedOut" and "unavailable" are api answers: the mock says "needsCode" to a guest.
 */
export type PhoneState = "verified" | "needsCode" | "signedOut" | "unavailable";

export interface OrderAccountPort {
  readonly kind: "mock" | "api";
  /** Whether the draft's sender phone is already the signed-in account's verified phone. */
  phoneState(draftPhone: string): Promise<PhoneState>;
  /** The user of the live session, null for none, undefined when it could not be read. */
  signedInUser(): Promise<string | null | undefined>;
  /**
   * R605: the unpaid return fees, in millimes. null: no private customer is signed in, or they could
   * not be read, so nothing is shown.
   */
  returnBalanceMillimes(accountId: string | null): Promise<number | null>;
  /**
   * BO-10, BOR8: whether the signed-in customer (or their company) is suspended. Only an early notice
   * before the form: the server stays the one that refuses. False when it cannot be read.
   */
  suspended(): Promise<boolean>;
  /** CMD-03, after the right order code (R101). */
  claimPhone(input: { name: string; phone: string }): "ok" | "accountExists";
}

export type SignOutResult = { ok: boolean };

export interface AuthPort {
  readonly kind: "mock" | "api";
  /** Mock: the account chooser. Api: true only when NEXT_PUBLIC_GOOGLE_CLIENT_ID is set (ESP-09); no mock session mixes with a cookie. */
  readonly googleAvailable: boolean;
  /** The OAuth client id of the Google button (api only, NEXT_PUBLIC_GOOGLE_CLIENT_ID). Null: no button. */
  readonly googleClientId: string | null;
  /** The "remember me" box: the api slides the session itself, so it is hidden there. */
  readonly rememberMe: boolean;
  signIn(identifier: string, password: string): Promise<SignInResult>;
  sendCode(phone: string, purpose: AuthPurpose): Promise<AuthSendResult>;
  verifyCode(phone: string, purpose: AuthPurpose, code: string): Promise<AuthVerifyResult>;
  /** `checkId` is the proof from verifyCode (api); undefined on mock. */
  signUp(input: SignUpInput, checkId: string | undefined): Promise<SignUpResult>;
  resetPassword(phone: string, checkId: string | undefined, password: string): Promise<ResetResult>;
  /** SEC2 (PRO-01): the live invitations of the phone proved with purpose `teamJoin`. Spends nothing. */
  openTeamInvitations(phone: string, checkId: string | undefined): Promise<OpenInvitationsResult>;
  /** SEC2 (PRO-01, R101): makes the person's account in the company that invited them, and signs them in. */
  acceptTeamInvitation(
    input: AcceptInvitationInput,
    checkId: string | undefined,
  ): Promise<AcceptInvitationResult>;
  /** Api only (ESP-09): the Google ID token for a session. The mock never calls it: its chooser is separate. */
  googleSession(input: GoogleSessionInput): Promise<GoogleSessionResult>;
  /**
   * R101, RV-31: `ok` only when the server says the session is over (204 or 401). Otherwise the person
   * is still signed in and nothing on this device is erased.
   */
  signOut(): Promise<SignOutResult>;
  /** Api: GET /v1/me, keeps the copy in step. Mock: the stored session. */
  refreshSession(): Promise<Session | null>;
}

/**
 * GH-20 (20-e): the address book (C08, saved pickers). 400 gives the field names, 404 is a row that
 * is gone (another tab), 403 a staff role. 401, 5xx and a cut throw AuthRequiredError, ServerError
 * and NetworkError. Nothing is cached here: a row never outlives the call that read it.
 */
export type BookResult<T> =
  | { status: "ok"; value: T }
  | { status: "invalid"; fields: string[] }
  | { status: "notFound" }
  | { status: "forbidden" };
/** `pin` (CMD-02): a value replaces it, null removes it; omitted, it stays only with the same text. */
export type AddressInput = {
  label: string;
  text: string;
  landmark: string;
  pin?: Pin | null;
  zoneId?: string | null;
};
/** `locale` is sent only when given: the stored language stays otherwise. */
export type RecipientInput = {
  name: string;
  phone: string;
  address: string;
  landmark: string;
  locale?: Locale;
  pin?: Pin | null;
  zoneId?: string | null;
};

export interface AddressBookPort {
  readonly kind: "mock" | "api";
  /** Both lists or a throw: one failed call never shows as an empty list (RV-28). */
  list(session: Session): Promise<{ addresses: SavedAddress[]; recipients: SavedRecipient[] }>;
  createAddress(session: Session, input: AddressInput): Promise<BookResult<SavedAddress>>;
  updateAddress(
    session: Session,
    id: string,
    input: AddressInput,
  ): Promise<BookResult<SavedAddress>>;
  deleteAddress(session: Session, id: string): Promise<BookResult<null>>;
  createRecipient(session: Session, input: RecipientInput): Promise<BookResult<SavedRecipient>>;
  updateRecipient(
    session: Session,
    id: string,
    input: RecipientInput,
  ): Promise<BookResult<SavedRecipient>>;
  deleteRecipient(session: Session, id: string): Promise<BookResult<null>>;
}

/** GH-20 (20-d): the profile screens (C09). `phoneVerified` is `me.phone_verified` on the api (RV-28). */
export type PortProfile = Profile & {
  phoneVerified: boolean;
  emailVerified: boolean;
  /** ESP-02: false for an account made with a phone code or with Google. It says which proof the closing asks for. */
  passwordSet: boolean;
};
/** ESP-02, R105: who is closing the account. The password, or the SMS code when the account has no password. */
export type CloseProof = { password: string } | { phoneCode: string };
/** ESP-01: "emailTaken" (R101) is said only after the right code. */
export type EmailConfirmResult = AuthVerifyResult | { status: "emailTaken" };
/**
 * Why the closing is refused (R105). The api says it when the closing is confirmed. `openClaim`: a claim the person
 * opened, or one on an order of theirs, is not resolved yet. `lastAdmin` (MER6): the only admin of a company that still has members. The mock never returns `openClaim` or `lastAdmin`.
 */
export type CloseBlocker = "activeOrder" | "amountDue" | "openClaim" | "lastAdmin";
/**
 * What closing the account came to. `closed`: the account is erased and the session ended here.
 * `refused`: a rule says not now. `notAllowed` (mock): another tab closed it first. `forbidden` (api 403):
 * this session may not close an account. `signedOut` (api 401): the session was already gone, so
 * nothing says it was closed now, and the order draft goes with the copy. A network cut or a server
 * error throws and clears nothing, once GET /v1/me has shown the account still exists. `unknown`
 * (api): the DELETE got no readable answer and the check failed too; nothing is cleared.
 */
export type CloseOutcome =
  | { status: "closed" }
  | { status: "refused"; reason: CloseBlocker }
  | { status: "notAllowed" }
  | { status: "forbidden" }
  | { status: "signedOut" }
  | { status: "unknown" }
  /** The proof was refused: nothing was closed. */
  | { status: "wrongPassword" }
  | { status: "wrongCode"; attemptsLeft: number }
  | { status: "codeExpired" }
  | { status: "noCode" }
  /** The account got or lost its password since the page read it: the other proof is asked. */
  | { status: "otherProof" }
  | AuthWait;
export type ProfileWrite = { status: "ok" } | { status: "notFound" } | { status: "forbidden" };

export interface ProfilePort {
  readonly kind: "mock" | "api";
  /**
   * Capabilities. A screen with no API route is hidden on the api adapter and says so; it never
   * renders mock data as a fact (RV-28). #122 turns the address book on.
   */
  readonly emailAvailable: boolean;
  readonly googleAvailable: boolean;
  readonly closeAvailable: boolean;
  readonly addressBookAvailable: boolean;
  readonly invoicesAvailable: boolean;
  readonly claimsAvailable: boolean;
  /** Throws NetworkError, AuthRequiredError or ServerError. */
  get(session: Session): Promise<PortProfile>;
  updateName(session: Session, name: string): Promise<ProfileWrite | { status: "invalidName" }>;
  /** ESP-01: a code to the address to add. 401 throws AuthRequiredError. */
  sendEmailCode(session: Session, email: string): Promise<AuthSendResult>;
  /** ESP-01: the right code stores the address, verified. 401 throws AuthRequiredError. */
  confirmEmail(session: Session, email: string, code: string): Promise<EmailConfirmResult>;
  /**
   * BO-18: only the flags the person changed; the others are not written. `notifications`: what is held
   * after the write, when the adapter is told.
   */
  setNotifications(
    session: Session,
    changes: Partial<NotificationPrefs>,
  ): Promise<ProfileWrite | { status: "ok"; notifications?: NotificationPrefs }>;
  /** R902 / RV-17: the language of the person, not of the company. */
  setLocale(session: Session, locale: Locale): Promise<ProfileWrite>;
  /** The header switcher: silent, never throws. */
  saveLocaleIfSignedIn(locale: Locale): Promise<void>;
  /** Read when the close dialog opens. The mock reads its tables; the api has none and answers null: the server decides at confirm. */
  closeBlocker(session: Session): CloseBlocker | "notAllowed" | null;
  /** ESP-02: a code to the phone of an account without a password. 401 throws AuthRequiredError. */
  sendClosingCode(session: Session): Promise<AuthSendResult | { status: "otherProof" }>;
  /** R105. Only `closed` clears the session and the draft. Throws NetworkError or ServerError, with nothing cleared. */
  closeAccount(session: Session, proof: CloseProof): Promise<CloseOutcome>;
}

/**
 * ESP-06 (GH-33): the client's claims (C06, C07). Like the others: codes, ISO dates and states, never
 * text. 401 throws AuthRequiredError, a cut NetworkError, any other unexpected answer ServerError.
 * RV-28: what the api does not carry is never shown as a mock default.
 */
export interface ClaimsPort {
  readonly kind: "mock" | "api";
  /** What is wrong with a message before it is sent (api: over the cap). The blank case is the form's own. */
  messageProblem(message: string): "tooLong" | null;
  /** GET /v1/tickets, one page; `cursor` is the `nextCursor` of the page before. */
  list(session: Session, cursor?: string): Promise<ClaimsPage>;
  /** GET /v1/tickets/{ref}. A claim that is not hers is `notFound`. */
  get(session: Session, ref: string): Promise<ClaimResult>;
  /** What C07 needs to open (`commande`, `facture`). */
  context(
    session: Session,
    query: { commande: string | null; facture: string | null },
  ): Promise<ClaimContext>;
  /** POST /v1/tickets with an Idempotency-Key. */
  create(session: Session, input: NewClaim, key: string): Promise<CreateClaimResult>;
  /** POST /v1/tickets/{ref}/messages with an Idempotency-Key. */
  postMessage(
    session: Session,
    ref: string,
    input: { message: string; attachments: AttachmentMeta[] },
    key: string,
  ): Promise<PostMessageResult>;
  /** POST /v1/tickets/{ref}/reopen (replay by state: no key). */
  reopen(session: Session, ref: string): Promise<ReopenResult>;
  /**
   * POST /v1/ticket-attachments: one file, before the message that sends it. The same key on a retry
   * (RV-39). Every answer is a result but 401, which throws AuthRequiredError.
   */
  uploadAttachment(session: Session, file: File, key: string): Promise<UploadResult>;
  /** GET /v1/tickets/{ref}/attachments/{id}: the bytes. 401 throws AuthRequiredError. */
  openAttachment(session: Session, ref: string, id: string): Promise<OpenResult>;
}

/**
 * What the contact form sends (FE-06). `captcha` is the mock token or, on the api, the ALTCHA payload
 * (base64) the widget made. `attachment` is the chosen file itself: the api adapter sends its bytes.
 */
export type ContactSubmission = {
  type: ContactRequestType;
  name: string;
  phone: string;
  email: string;
  trackingCode: string;
  message: string;
  attachment: File | null;
  captcha: string;
  /** R904: the language of the page; the receipt e-mail is written in it. */
  locale: "fr" | "ar" | "en";
};

/** The form fields a refusal can point at (the form state's names, not the api's). */
export type ContactField =
  "type" | "name" | "phone" | "email" | "trackingCode" | "message" | "attachment" | "captchaToken";

export type ContactResult =
  /** `receiptEmail`: the reference was also sent by e-mail (FE-06). */
  | { status: "created"; ticketId: string; receivedAtUtc: string; receiptEmail: boolean }
  /**
   * 400, 413 and the tracking code of the 422. `fields` carries a message code for the fields that have
   * one; `other` is true when a refusal has none (the form says "check the form").
   */
  | { status: "invalid"; fields: Partial<Record<ContactField, FormErrorCode>>; other: boolean }
  /** 422 `captcha`: the answer is spent or wrong. The widget asks for a new challenge. */
  | { status: "captchaFailed" }
  /** 429. `retryAfterSeconds` is the Retry-After header, null when missing or unreadable. */
  | { status: "wait"; retryAfterSeconds: number | null }
  /** 409: the key was used with another content. The caller takes a new key. */
  | { status: "keyReused" }
  /** 503, 500, any answer with no meaning here, or a lost answer: the key and the captcha answer are kept. */
  | { status: "unavailable" };

/** FE-12: the head office, as an approved setting gives it. */
export type HeadOffice = components["schemas"]["HeadOffice"];
export interface HeadOfficePort {
  /** GET /v1/head-office. Null while no address is set, and when it cannot be read. Never throws. */
  read(): Promise<HeadOffice | null>;
}

export interface ContactPort {
  readonly kind: "mock" | "api";
  /**
   * POST /v1/contact-requests. Public: no session. `key` is the Idempotency-Key of this attempt: the
   * caller keeps it for a retry and takes a new one after `created`. Never throws.
   */
  submit(input: ContactSubmission, key: string): Promise<ContactResult>;
}

/**
 * MER6 (PRO-01, PRO-03, EX12): the merchant team (P07) and pickup points (P06). Under `account`.
 * The refusals are results; 401, 5xx and a cut throw AuthRequiredError, ServerError and
 * NetworkError. Nothing is cached here.
 */
/** PRO-07 (screen P08): the API keys of the company and its test orders. */
export interface ApiKeysPort {
  readonly kind: "mock" | "api";
  listKeys(session: Session): Promise<ApiKey[]>;
  /** No Idempotency-Key: never call it again after a lost answer (the key may exist). */
  createKey(session: Session, input: ApiKeyInput): Promise<MerchantResult<CreatedApiKey>>;
  revokeKey(session: Session, id: string): Promise<MerchantResult<null>>;
  listTestOrders(session: Session): Promise<TestOrder[]>;
}

/** PRO-07 (screen P08): the webhooks of the company. */
export interface WebhooksPort {
  readonly kind: "mock" | "api";
  listWebhooks(session: Session): Promise<Webhook[]>;
  /** No Idempotency-Key: never call it again after a lost answer (the webhook may exist). */
  createWebhook(session: Session, input: WebhookInput): Promise<MerchantResult<CreatedWebhook>>;
  deleteWebhook(session: Session, id: string): Promise<MerchantResult<null>>;
}

export interface MerchantPort {
  readonly kind: "mock" | "api";
  /** PRO-01: the company of the signed-in member. */
  getCompany(session: Session): Promise<CompanyProfile>;
  /** PRO-01, FIN-01: the company's admins only. Only what is given changes; null removes it. */
  updateCompany(session: Session, changes: CompanyChanges): Promise<MerchantResult<CompanyProfile>>;
  /** R104: the approved contract, else whether a draft waits for GOFAST. H5: the company's admins only. */
  getContract(session: Session): Promise<CompanyContract>;
  /** R104: whether the company has a validated contract, asked now, never its terms. Any member (H5). */
  accountAllowed(session: Session): Promise<boolean>;
  listMembers(session: Session): Promise<TeamMember[]>;
  /** POST /v1/me/team with an Idempotency-Key (R202). */
  inviteMember(
    session: Session,
    input: TeamInvite,
    key: string,
  ): Promise<MerchantResult<TeamMember>>;
  changeRole(session: Session, id: string, role: TeamRole): Promise<MerchantResult<TeamMember>>;
  removeMember(session: Session, id: string): Promise<MerchantResult<null>>;
  listPoints(session: Session): Promise<PickupPoint[]>;
  createPoint(session: Session, input: PickupPointInput): Promise<MerchantResult<PickupPoint>>;
  updatePoint(
    session: Session,
    id: string,
    input: PickupPointInput,
  ): Promise<MerchantResult<PickupPoint>>;
  deletePoint(session: Session, id: string): Promise<MerchantResult<null>>;
  /** Makes the point the company's default one; repeating it answers the same (PRO-03, P06). */
  setDefaultPoint(session: Session, id: string): Promise<MerchantResult<null>>;
}

/**
 * MER7: the figures (P01), COD payouts (P04, P05), outstanding balance and monthly statements
 * (PRO-05) of the company. 401 throws AuthRequiredError, a cut NetworkError, any other unexpected
 * answer ServerError.
 */
export interface MerchantMoneyPort {
  readonly kind: "mock" | "api";
  dashboard(session: Session): Promise<MerchantDashboard>;
  /** PRO-09: the returns by reason, city and product; `from` and `to` are Tunis days, both included. */
  returnsAnalysis(session: Session, period: { from: string; to: string }): Promise<ReturnsAnalysis>;
  creditBalance(session: Session): Promise<CreditBalance>;
  /** One page, newest first. */
  payouts(session: Session, cursor?: string): Promise<CodPayoutPage>;
  /** Null: unknown, or another company's (EX11). */
  payout(session: Session, id: string): Promise<CodPayoutDetail | null>;
  /** Every monthly invoice of the company. */
  statements(session: Session): Promise<Statement[]>;
  /** Null when there is no file to give (mock). */
  payoutPdfHref(id: string, locale: Locale): string | null;
  invoicePdfHref(id: string, locale: Locale): string | null;
}

/** PRO-02: the order import (P02, P03). */
export interface OrderImportPort {
  readonly kind: "mock" | "api";
  /** The délégations of the pickup. Throws when the catalog cannot be read. */
  zones(): Promise<Catalog["zones"]>;
  /**
   * `key` is the idempotency key. A thrown NetworkError or ServerError means the answer is unknown:
   * the same key and the same request are sent again (R202).
   */
  send(session: Session, request: ImportRequest, key: string): Promise<ImportResult>;
}

/** W08 (FE-05, BO-11): a paper refused for what it is. Picking another file is the way out. */
export type PaperRefusal = "tooLarge" | "badType" | "pdfRefused" | "infected";

export type ApplicationStartResult =
  | { status: "started"; token: string; expiresAt: string }
  | { status: "captchaFailed" }
  | { status: "wait"; retryAfterSeconds: number | null }
  | { status: "unavailable" };

export type DocumentUploadResult =
  | { status: "stored" }
  | { status: "refused"; reason: PaperRefusal }
  /** The application's token is gone: a new captcha is needed. */
  | { status: "expired" }
  | { status: "tooManyUploads" }
  | { status: "wait"; retryAfterSeconds: number | null }
  | { status: "unavailable" };

export type DriverApplicationSubmission = {
  token: string;
  fullName: string;
  /** As typed. */
  phone: string;
  vehicle: VehicleCode;
};

export type DriverApplicationField = "fullName" | "phone" | "vehicle";

export type ApplicationSubmitResult =
  | { status: "created"; reference: string }
  | {
      status: "invalid";
      fields: Partial<Record<DriverApplicationField, FormErrorCode | "invalid">>;
    }
  | { status: "missing"; documents: DriverDocumentCode[] }
  | { status: "expired" }
  | { status: "wait"; retryAfterSeconds: number | null }
  /** A definite refusal the form has no words for: nothing was recorded by this request. */
  | { status: "rejected" }
  /** A cut, a timeout or a 5xx: the application may or may not be recorded. */
  | { status: "unavailable" };

export interface DriverApplicationPort {
  readonly kind: "mock" | "api";
  /** POST /v1/driver-application-uploads: a solved captcha gives the upload token. Never throws. */
  start(captcha: string): Promise<ApplicationStartResult>;
  /** One file per call; the same kind again replaces it. Never throws. */
  upload(token: string, kind: DriverDocumentCode, file: File): Promise<DocumentUploadResult>;
  /** The same token again, after success, answers the same reference and ignores the rest. Never throws. */
  submit(input: DriverApplicationSubmission): Promise<ApplicationSubmitResult>;
}

/** IP02 (FE-13, #177): the browser's push subscription. There is no push without the API. */
export interface PushPort {
  readonly available: boolean;
  /** The server's public VAPID key; null when notifications are off. */
  publicKey(): Promise<string | null>;
  save(subscription: components["schemas"]["PushSubscriptionInput"]): Promise<void>;
  remove(endpoint: string): Promise<void>;
}

/** ESP-05 (C04, C05): the account's invoices and issued credit notes. Readers only: an invoice never changes (R602). */
export interface InvoicesPort {
  readonly kind: "mock" | "api";
  /** Throws NetworkError, AuthRequiredError or ServerError. */
  list(session: Session): Promise<InvoicesPage>;
  /** A company's invoices, one page of 25, newest first (/pro/factures). */
  page(session: Session, query: InvoicesSliceQuery): Promise<InvoicesSlice>;
  /** The sum still due on every unpaid or partly paid invoice; never a partial sum. */
  companyDue(session: Session): Promise<number>;
  /** By invoice number or credit note number; another account's answers like a missing one. */
  get(session: Session, number: string): Promise<InvoiceResult>;
}

export type OfferOptOutResult = "done" | "unknown" | "wait" | "unavailable";

export interface OfferOptOutPort {
  /** POST /v1/offer-opt-outs (BO-18): no more offers for the person of this link. Public: no session. Never throws. */
  stop(token: string): Promise<OfferOptOutResult>;
}
