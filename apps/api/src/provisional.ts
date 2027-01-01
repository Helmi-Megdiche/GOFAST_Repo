import {
  CAMPAIGN_HOURS,
  MAX_ATTACHMENT_BYTES,
  MAX_DRIVER_APPLICATION_BYTES,
  MAX_PDF_PAGES,
  NEW_ACCOUNT_LIMITS,
} from "@fastgo/domain";

/**
 * Values GOFAST has not confirmed yet (docs/spec/reponses-gofast.md). Each one is read from the
 * settings in the end (admin-editable); until then this file is the only place they live, and the
 * PR lists them. Nothing here is a business decision.
 */
export const PROVISIONAL = {
  /**
   * SUI-03 (GH-38), R503 (docs/spec/reponses-gofast.md, 6 Nov 2026, PROVISIONAL): the windows a recipient may pick after a failed delivery,
   * those of the day in Tunis time. The answer and keeping times are the order's own (settings, 0192). The pure rule is
   * `recipientSlotOffer` (packages/domain).
   */
  recipientSlotWindows: [
    { start: "08:00", end: "10:00" },
    { start: "10:00", end: "12:00" },
    { start: "12:00", end: "14:00" },
    { start: "14:00", end: "16:00" },
    { start: "16:00", end: "20:00" },
  ],
  /** Customer session, sliding (days). */
  customerSessionDays: 30,
  /** A customer session never lives longer than this, even when used every hour (days). */
  customerSessionMaxDays: 90,
  /** Staff session (hours). */
  staffSessionHours: 12,
  /** GH-205: driver session (hours), fixed: one shift, the PIN each day. Team decision #189 (like staff), not in the cahier. */
  driverSessionHours: 12,
  /**
   * BO-11, LIV-01 (team decision #189), PROVISIONAL, admin-editable later: how long a driver's phone registration stays open, the wrong
   * SMS codes (over all the codes sent) that close it, and the calls of `createDriver` and `openDriverPhoneRegistration` together that one
   * person may make in a rolling hour. The values are in the contract of those routes.
   */
  driverRegistrationHours: 72,
  driverRegistrationMaxWrongCodes: 10,
  driverStaffWrites: { limit: 20, windowMs: 60 * 60_000 },
  /**
   * MER5 (PRO-02), GOFAST answers of 6 Nov, "Import": the largest file of an order import (10 MB) and its most data lines,
   * the header and the empty lines not counted.
   */
  importMaxBytes: 10 * 1024 * 1024,
  /** PRO-02, PROVISIONAL: how far back an import line is compared with the company's orders (`already_ordered`). */
  importDuplicateHours: 24,
  importMaxLines: 1000,
  /**
   * MER5 review S2 (technical cap, provisional, #189): imports per merchant user, dry runs included; each one may write 1 000 quotes
   * and report lines and send 1 000 SMS.
   */
  orderImportsPerUser: { limit: 30, windowMs: 60 * 60_000 },
  /**
   * MER6 (PRO-01), provisional (#189): team invites per company in a rolling hour, refused ones included, so the route cannot be used to
   * probe many phones or e-mails. The value is in the contract of `inviteTeamMember`.
   */
  teamInvitesPerCompany: { limit: 20, windowMs: 60 * 60_000 },
  /** SEC2 (PRO-01), PROVISIONAL, security pass 31 Dec 2026, cahier silent: how long a team invitation can be accepted. The value is in the contract. */
  teamInvitationDays: 7,
  /** SEC2, PROVISIONAL, security pass 31 Dec 2026, cahier silent: the invitation SMS one phone gets, whatever the companies. In the contract too. */
  teamInvitationSmsPerPhone: { limit: 3, windowMs: 24 * 60 * 60_000 },
  /** SEC2, PROVISIONAL, security pass 31 Dec 2026, cahier silent: the longest company name an SMS shows. */
  smsCompanyNameMax: 40,
  /** XA3 (PRO-07), PROVISIONAL (cahier silent): requests of the partner routes per company and key mode, reads and replays included. */
  partnerRequests: { limit: 60, windowMs: 60_000 },
  /** XC8 (PRO-08), PROVISIONAL (cahier silent): requests of the Shopify page per shop. */
  shopifyRequests: { limit: 120, windowMs: 60_000 },
  /** XA3, PROVISIONAL: wrong keys from one address before the next wrong one is a 429; a working key is never refused for it. */
  partnerMisses: { limit: 20, windowMs: 15 * 60_000 },
  /** XA3, PROVISIONAL: working API keys of one company (revoked ones do not count). */
  apiKeysPerCompany: 10,
  /** XA3, PROVISIONAL: test orders kept per company, listed to the merchant, and the days before they are erased. */
  testOrdersKept: 200,
  testOrdersListed: 20,
  testOrderDays: 30,
  // XA4 (PRO-07, cahier silent): signed webhooks. At most this many per company, live and test together; the timeout of one send (under the
  // 8 s hard limit of shutdown.ts); the wait before each new try (8 tries in all); the rows of one claim, in all and per webhook (one
  // after a failure); the sends in flight at once in one worker; the days an
  // event is kept.
  webhooksPerCompany: 5,
  webhookTimeoutMs: 7_000,
  webhookRetrySeconds: [60, 300, 1_800, 7_200, 18_000, 36_000, 86_400],
  webhookBatch: 50,
  webhookBatchPerHook: 10,
  webhooksInFlight: 200,
  webhookDaysKept: 30,
  /**
   * ESP-06 (#239): the window of the claims cap, customers only (staff on the phone are not limited). The number of claims is the setting
   * `claims_per_hour`.
   */
  claimsWindowMs: 60 * 60_000,
  /**
   * ADM5 (DR33), provisional, a team choice (not in the cahier): how long the link of a staff invitation works, and the invitations one admin
   * may send in a rolling hour. Both values are in the contract of `createStaffUser`.
   */
  staffInvitationHours: 72,
  staffInvitationsPerAdmin: { limit: 20, windowMs: 60 * 60_000 },
  /**
   * CMD-10 (XA2), a team choice (not in the cahier): wrong promo codes one caller (account, else IP) may try before a quote with a code
   * is closed to them until the window ends. The values are in the contract of `createQuote`.
   */
  promoMissesPerCaller: { limit: 10, windowMs: 15 * 60_000 },
  /**
   * SUI-07, PROVISIONAL (cahier silent): the WhatsApp try of a notice. The provider drops the message `validSeconds` after the
   * send; the SMS leaves `marginSeconds` later; the report is asked every `checkEverySeconds`; a call is given up after
   * `timeoutMs`.
   */
  whatsapp: { validSeconds: 300, marginSeconds: 60, checkEverySeconds: 30, timeoutMs: 10_000 },
  /**
   * SEC3 (R104, CMD-06), PROVISIONAL, security pass 31 Dec 2026, cahier silent: until operations approve its contract, a company places at most
   * `companyOrders` orders per window; an account with no delivered order has at most `waitingOrders` that nobody confirmed yet; a private
   * customer or such a company sends at most `recipientOrders` per window to one phone. The figures stand in `@fastgo/domain`: a page names them. Phone orders of staff are neither limited nor counted.
   */
  newAccounts: {
    companyOrders: NEW_ACCOUNT_LIMITS.companyOrders,
    waitingOrders: NEW_ACCOUNT_LIMITS.waitingOrders,
    recipientOrders: NEW_ACCOUNT_LIMITS.recipientOrders,
    windowMs: NEW_ACCOUNT_LIMITS.windowHours * 3_600_000,
  },
  /** Most parcels in one order. */
  maxParcelsPerOrder: 10,
  /** List pages. */
  pageSize: 20,
  maxPageSize: 100,
  /** BO-14: the days of past orders a price simulation looks at, today included (mockup A25), and the most orders it lists. */
  priceSimulationDays: 30,
  priceSimulationItems: 50,
  /** Digits of an SMS code, also of the Google link code. */
  codeLength: 6,
  /** How long an Idempotency-Key is kept (hours). */
  idempotencyHours: 24,
  /**
   * GH-25 B1: wrong second-factor codes in a row (after the right password) that lock a back-office account until an admin
   * resets it. Not in the cahier; NIST SP 800-63B asks for a cap. A question for GOFAST.
   */
  staffCodeFailuresBeforeLock: 10,
  /**
   * GH-27 (team decision, provisional, #189): how long an ALTCHA challenge of the contact form can be answered (minutes). Short: a
   * solved challenge is good for one request only, and the form asks for a new one when it is sent.
   */
  captchaTtlMinutes: 10,
  /**
   * GH-27 (team decision, provisional, #189): the largest number of an ALTCHA challenge. The browser tries half of it on average
   * (50 000 SHA-256, well under a second on a phone); raise it if spam gets through.
   */
  captchaMaxNumber: 100_000,
  /**
   * GH-27 (team decision, provisional, #189): per IP, new captcha challenges, and contact forms that reach the captcha check.
   * Review M6: Tunisian mobile carriers put many people behind one IPv4 (CGNAT), so these per-IP values (and `multipartReadsPerIp`
   * below) may refuse a real person on a busy evening: GOFAST can raise them (listed in #189 with the other provisional values).
   */
  captchaChallengesPerIp: { limit: 30, windowMs: 10 * 60_000 },
  contactRequestsPerIp: { limit: 10, windowMs: 60 * 60_000 },
  /**
   * GH-27 review S1 (a), (b), (c) (technical caps, not business rules, provisional, #189; source: the review of 14 Dec 2026, S1):
   * - `multipartMaxInFlight`: multipart bodies read or handled at the same time by one api process (12 x about 10 MB held at most; an import file is 10 MB at most and its xlsx sheet 10 MB once inflated);
   * - `claimUploadsMaxInFlight`: claim uploads (GH-413) have their own slots, outside the count above: 8 x 5 MB held at most. A slot
   *   is kept through the virus scan, so a slow clamd fills these and never closes the contact form;
   * - `multipartReadDeadlineMs`: a body must arrive within this time, else the request is destroyed (a 5 MB file in 60 s is
   *   about 85 kbit/s, a poor mobile link);
   * - `multipartReadsPerIp`: multipart POSTs per IP before the body is read, valid or not. Higher than `contactRequestsPerIp`
   *   (10 per hour) so the service's own 400-then-429 order holds for normal use.
   */
  multipartMaxInFlight: 12,
  claimUploadsMaxInFlight: 8,
  multipartReadDeadlineMs: 60_000,
  multipartReadsPerIp: { limit: 60, windowMs: 60 * 60_000 },
  /**
   * #241, PROVISIONAL (technical cap): how many of the `multipartMaxInFlight` slots one address may hold on the contact form. Not 1:
   * carriers put many people behind one address.
   */
  contactReadsMaxInFlightPerIp: 4,
  /**
   * GH-221 (P2a, BO-04, DR12): customer lookups by phone (`findCustomer`), per staff user, so the route cannot be used to list accounts.
   * Provisional, admin-editable: not in the cahier, no GOFAST answer yet (counted with the other provisional values in #189).
   */
  customerLookupsPerStaff: { limit: 30, windowMs: 10 * 60_000 },
  /**
   * BO-04 (R102): SMS codes a staff member may send to callers of the phone order, and codes they may try. The phone's own limits stay.
   * Provisional, admin-editable: not in the cahier, no GOFAST answer yet.
   */
  customerPhoneCodesPerStaff: { limit: 20, windowMs: 10 * 60_000 },
  customerPhoneTriesPerStaff: { limit: 60, windowMs: 10 * 60_000 },
  /**
   * GH-230 (LIV-06, R401, R402), provisional, admin-editable, [À FIXER] with GOFAST. Every delivery code value below is unsourced by the cahier:
   * - `proofCodeLimit`: wrong delivery codes (R401 "codes faux répétés") after which only an agent can settle the parcel. Helmi, 15 Dec 2026;
   * - `deliveryCodeDays`: how long a delivery code lives (team choice);
   * - `offlineCheckHours`: how long the phone may check a code offline after a read (the length of a driver session);
   * - `offlineIterations`: PBKDF2 rounds of the offline fingerprint (not yet timed on a cheap phone).
   */
  proofCodeLimit: 5,
  deliveryCodeDays: 7,
  offlineCheckHours: 12,
  /**
   * BO-01, R208: after how long an unanswered price after weighing alerts the agents. Provisional: the cahier gives no delay.
   */
  weightPriceSilenceHours: 24,
  /** BO-01, GES-04, PROVISIONAL (cahier silent): how long the money of the dashboard is served again before the next read. */
  dashboardMoneyKeptMs: 60_000,
  /**
   * RA7 (R407 `proofMissing`), PROVISIONAL: the cahier gives no delay. "Après la fin de la mission" cannot be seen by the server while the phone
   * has no network, and a driver cannot go off duty with a live mission, so the time since his arrival stands for it.
   */
  proofMissingMinutes: 60,
  offlineIterations: 100_000,
  /**
   * GH-38 (SUI-02, R406), provisional, a team choice (not GOFAST): the hard cap of a recipient link, in days from the tracking SMS. The cahier rule
   * (the link closes 24 h after the end of the delivery) is enforced by `core.recipient_link` whatever this says.
   */
  recipientLinkDays: 30,
  /** ADM7 (DR35), PROVISIONAL (team choice): the longest period the audit filters are computed over, in days, like the accounting export. */
  auditFiltersMaxDays: 366,
  /** BOR9 (A29), PROVISIONAL (team choice): the longest period of one orders report, in days, both ends included. */
  reportMaxPeriodDays: 366,
  /** BOR9 (A29), PROVISIONAL (team choice): the customers listed by name in the orders report; the others are counted together. */
  reportCustomers: 100,
  /**
   * XB4 (A29), PROVISIONAL (team choice): the satisfaction report is cut into weeks for a period of at most this many days (a quarter), else into
   * months.
   */
  reportWeeklyMaxDays: 92,
  /** XB4 (BO-17, T31), PROVISIONAL (team choice): the most cells of one report PDF, so that one file does not hold the process for long. */
  reportPdfMaxCells: 20_000,
  /** The same, in characters over all the cells: the time to lay a text out grows with its length. A real report is under 70,000. */
  reportPdfMaxCharacters: 100_000,
  /**
   * BOR7 (BO-10, A10 "Proche du plafond"), Helmi's decision of 22 Dec 2026 (the cahier gives no value): a company is near its limit from this
   * percentage of it. The value is in the contract of `CustomerCreditState`.
   */
  customerNearLimitPercent: 80,
  /** LIVE1 (#438), PROVISIONAL (team choice): the live sockets one person may hold open on one `ws` process. */
  liveSocketsPerUser: 20,
  /**
   * ADM5 (#438), PROVISIONAL (team choice): when each try of an invitation e-mail is due, in seconds since the row was created. The n-th entry
   * counts once n tries have failed; after the last one the row is closed.
   */
  invitationTryAfterSeconds: [0, 30, 120, 600, 1800, 3600, 7200],
  /** CMD-06, PROVISIONAL (team choice): when each try of an order's confirmation e-mail is due, as for an invitation. */
  orderEmailTryAfterSeconds: [0, 30, 120, 600, 1800, 3600, 7200, 21600],
  /**
   * E-mail limit, PROVISIONAL (team choice). The part of the day's limit each kind may fill, as [numerator, denominator]: what is left is
   * kept for the kinds above, so a sign-in code is the last to wait.
   */
  // FE-06: `receipt` (the contact form's acknowledgement) fills what the notices may fill, and `emailReceiptShare` of the limit by itself.
  emailShare: {
    code: [1, 1],
    invitation: [5, 6],
    notice: [2, 3],
    receipt: [2, 3],
    // BO-18, PROVISIONAL (team choice): campaigns stop at half of the day's limit (150 of 300), so an offer never takes the last places
    // of the order notices (200).
    campaign: [1, 2],
  },
  /**
   * FE-06, PROVISIONAL (team choice): the most receipts of the day's limit (50 of 300). The public form needs no account: without a cap of
   * their own, one sender could use the places of the order confirmations.
   */
  emailReceiptShare: [1, 6],
  /** BO-18 (YB1), PROVISIONAL (team choice): the most campaign e-mails of the day's limit (50 of 300), all campaigns together. */
  emailCampaignShare: [1, 6],
  /** BO-18 (YB1), PROVISIONAL (team choice): campaign messages leave from `from` o'clock (included) to `to` (excluded), Africa/Tunis. */
  campaignHours: CAMPAIGN_HOURS,
  /** BO-18 (YB1), PROVISIONAL (team choice): after this many SMS failures in a row, a pass sends no more SMS; its e-mails go on. */
  campaignSmsFailuresInARow: 3,
  /**
   * BO-18 (#603), PROVISIONAL (team choice): the pause of the campaign SMS once the provider takes none, doubled after each probe that
   * fails: 10, 20, 40 then 60 minutes.
   */
  campaignSmsPause: { firstMs: 10 * 60_000, maxMs: 60 * 60_000 },
  /** BO-18 (YB1), PROVISIONAL (team choice): calls of the public way out per IP. Wide: carriers share addresses between subscribers. */
  offerOptOutPerIp: { limit: 30, windowMs: 15 * 60_000 },
  /** BO-18, PROVISIONAL (team choice): one-click calls per IP. Very wide: a mail provider sends those of all its users, and far fewer campaign e-mails leave in a day. */
  offerOneClickPerIp: { limit: 600, windowMs: 15 * 60_000 },
  /**
   * FE-06, PROVISIONAL (team choice): anyone can type anyone's address on the contact form, so one address gets at most this many receipts;
   * the ticket always opens.
   */
  contactReceiptsPerAddress: { limit: 3, windowMs: 24 * 60 * 60_000 },
  /** FE-06, PROVISIONAL (team choice): a receipt still waiting after this time is dropped, so a flood never leaves a queue behind it. */
  contactReceiptMaxAgeMs: 24 * 60 * 60_000,
  /**
   * PROVISIONAL (team choice): how long no e-mail is tried after a failure (ms). `refusedMs` when the provider has no quota or refuses the
   * account; else `firstMs`, doubling with each failure in a row, up to `maxMs`, where staff are alerted. A code never waits more than
   * `firstMs`.
   */
  emailPause: { refusedMs: 5 * 60_000, firstMs: 30_000, maxMs: 15 * 60_000 },
  /**
   * #733, PROVISIONAL (team choice, not in the cahier): the part of the day's SMS ceiling (`SMS_DAILY_LIMIT`) that may be filled when
   * each kind asks. Codes to accounts may use all of it, the other codes what `smsReserve` leaves; notices (tracking, recipient, slot, weight,
   * reminders) stop before, campaigns earlier.
   */
  smsShare: {
    code: [1, 1],
    newPhoneCode: [1, 1],
    callerCode: [1, 1],
    notice: [5, 6],
    campaign: [1, 2],
  },
  /**
   * SEC1 (R102), PROVISIONAL, security pass 31 Dec 2026, cahier silent: the most codes of the day's ceiling asked without an
   * account (sign-up, guest order, Google phone step, account or not on that phone; an app sign-in with an unknown phone): 60 %. The public route needs no account, so it must not use the whole day.
   */
  smsOwnShare: { newPhoneCode: [3, 5] },
  /**
   * SEC1 (R102), PROVISIONAL, security pass 31 Dec 2026, cahier silent: the part of the day's ceiling kept for codes to existing accounts,
   * rounded up (50 of 500). Every other SMS stops at the rest.
   */
  smsReserve: [1, 10],
  /** #733, PROVISIONAL (team choice): the pause after a failed SMS, as `emailPause`. */
  smsPause: { refusedMs: 5 * 60_000, firstMs: 30_000, maxMs: 15 * 60_000 },
  /**
   * GH-62 (BO-11, FE-05): the public driver application. Provisional, admin-editable: no figure in the cahier or in GOFAST's answers.
   * - `driverApplicationStartsPerIp`: captcha answers turned into an upload token, per IP (10 in 24 hours, SEC8: security pass 31 Dec
   *   2026, cahier silent);
   * - `driverApplicationSendsPerIp`: applications sent, per IP;
   * - `driverApplicationUploadsMaxInFlight`: document uploads read or scanned at once by one api process, outside the shared slots;
   * - `driverApplicationUploadsMaxInFlightPerIp`: how many of them one address may hold, so that it cannot hold them all; Tunisian
   *   carriers share addresses between subscribers, so not 1;
   * - `driverApplicationMaxStoredUploads`: files stored for one application, replaced ones included (the SQL repeats it, 0213);
   * - `driverApplicationMaxStoredBytes`: what the files it holds now weigh in all, replaced ones not counted (SEC8, the same pass; the SQL repeats it, 0213).
   */
  driverApplicationStartsPerIp: { limit: 10, windowMs: 24 * 60 * 60_000 },
  driverApplicationSendsPerIp: { limit: 30, windowMs: 60 * 60_000 },
  driverApplicationUploadsMaxInFlight: 8,
  driverApplicationUploadsMaxInFlightPerIp: 3,
  driverApplicationMaxStoredUploads: 30,
  driverApplicationMaxStoredBytes: MAX_DRIVER_APPLICATION_BYTES,
  /**
   * SEC10 (FE-05, ESP-06, FE-06), PROVISIONAL, security pass 31 Dec 2026, cahier silent: a PDF sent by somebody outside staff (driver
   * application, claim, contact form) is stored as a rebuilt copy that holds its pages only: no action, form or annotation. What a form,
   * a signature or a note shows is drawn on its page. Links, bookmarks and tags are lost, and every layer is shown. Refused with `pdfRefused`
   * (its message says to send a printed copy or a photo): an encrypted PDF, one that cannot be read, a form without the drawings of its
   * fields, a text or a drawing added over a page without its appearance, one past a limit:
   * - `maxPages`: the papers asked for are a few pages; a contract or a bank statement fits. The refusal says it to the sender;
   * - `maxBytes`: the copy, the same as for a file (the database takes no more either). So a PDF of almost 5 MB is refused when its copy is a
   *   few bytes over;
   * - `timeoutMs`, `heapMb`, `partBytes` (one part once inflated): technical caps on the program that makes the copy. A file of 50 pages
   *   and 30,000 objects takes 1 s;
   * - `atOnce`, `waiting`, by api process, and `perIp`, how many of these places one address may hold, running or waiting, on the three
   *   routes together (an IPv6 address counts by its /64): past them 429 with `retryAfterSeconds`. Together fewer
   *   than the upload places of each route (8), which a PDF keeps while it waits: a photo always finds one.
   */
  pdfCopy: {
    maxPages: MAX_PDF_PAGES,
    maxBytes: MAX_ATTACHMENT_BYTES,
    timeoutMs: 4_000,
    heapMb: 128,
    partBytes: 16 * 1024 ** 2,
    atOnce: 2,
    waiting: 4,
    perIp: 2,
    retryAfterSeconds: 5,
  },
  /**
   * RB4 (BO-11), PROVISIONAL (cahier silent): a driver's paper is "to renew" this many days before its last valid day (A12 "Sous 30 jours").
   * The contract states it (`DriverPaperRenewal`).
   */
  paperRenewalDays: 30,
  /**
   * RB4 (BO-11), PROVISIONAL (cahier silent): the days, today included, of a driver's performance and cash gaps (A13 "30 j"). The contract
   * states it (`DriverPerformance`, `DriverCash`).
   */
  driverPageDays: 30,
  /** LIV-11 (AL19), PROVISIONAL (cahier silent): the days of a driver's planning, today included. The contract states it (`DriverPlanning`). */
  planningDays: 14,
  /** ESP-07, PROVISIONAL (cahier silent): the days after the end of an order during which its sender can rate the delivery. */
  ratingDays: 30,
  /** ESP-07, PROVISIONAL (cahier silent): the latest ratings of a driver the staff page reads. The contract states it (`DriverRatings`). */
  driverRatingsShown: 20,
  /** ESP-07 (XC4), PROVISIONAL (cahier silent): the days a chat message is kept after it was sent. The contract states it. */
  chatKeepDays: 30,
  /** ESP-07, PROVISIONAL (cahier silent): the messages one side may write during one delivery. The contract states it. */
  chatMaxMessages: 100,
  /** ESP-07, PROVISIONAL (cahier silent): the messages one account may send in a minute. The contract states it. */
  chatPerMinute: 20,
  /** SUI-08, PROVISIONAL (cahier silent): the masked calls one side asks during one mission; one that did not start does not count. */
  callMaxPerMission: 5,
  /** SUI-08, PROVISIONAL (cahier silent): the masked calls one account asks in a minute. The contract states it. */
  callPerMinute: 3,
  /** SUI-08, PROVISIONAL (cahier silent): the longest a call lasts, given to the provider. The contract states it. */
  callMaxSeconds: 600,
  /** SUI-08, PROVISIONAL (cahier silent): the days the trace of a call (never a number) is kept. */
  callKeepDays: 30,
  /** SUI-08, PROVISIONAL: technical. The wait for the telephony provider before the outcome is "unknown". */
  callProviderTimeoutMs: 10_000,
  /** ZB7, PROVISIONAL (cahier silent): the internal notes one order takes. The contract states it. */
  orderNotesMax: 100,
  /**
   * #497, PROVISIONAL (cahier silent): technical values, not business ones. The bytes the public may leave in the object store before a
   * new file is refused (503), by area, so that a flood in one never closes another. Assumed: the real size of the store is not known
   * until staging. Soft ceilings (uploads in flight can pass them by a few files, bounded by the slots).
   * - `driverApplications`: the files of applications nobody has decided (draft or received), and replaced ones not erased yet;
   * - `claimUploads`: claim files uploaded and not sent;
   * - `contact`: files of the contact form of the last 24 hours.
   */
  publicUploadCeilings: {
    driverApplications: 10 * 1024 ** 3,
    claimUploads: 5 * 1024 ** 3,
    contact: 1024 ** 3,
  },
  /** #497: from this share of a ceiling the worker warns. */
  publicUploadsWarnRatio: 0.8,
  /**
   * BO-15 (XA6), PROVISIONAL (mockups A01 and A06, "sans livreur depuis 10 min"): minutes an order automatic dispatch finds no driver for
   * waits before logistics is alerted (`noDriverFound`).
   */
  noDriverAlertMinutes: 10,
  /** BO-15 (A07), PROVISIONAL (cahier silent): how many days ahead a round may be planned. The 50 stops of a round are the contract's. */
  roundDaysAhead: 30,
  /** GES-09: the pickups listed per due recurring round, the most stops the contract lets a round have. */
  roundStops: 50,
  /**
   * FIN-07 (XA1), PROVISIONAL (team choice, cahier silent): the reminders of an unpaid invoice leave only between these hours in Tunis,
   * from the first one (included) to the second (excluded).
   */
  invoiceReminderHours: { from: 9, to: 18 },
  /**
   * FE-13, PROVISIONAL (cahier silent): the browsers an account keeps for notifications, and how long after its moment a notification is
   * still worth showing (seconds). "The driver has arrived" hours later would be wrong; "delivered" stays true for a day.
   */
  pushMaxSubscriptions: 10,
  pushLifeSeconds: { departure: 3600, arrived: 3600, delivered: 86_400 },
  /**
   * SUI-06, PROVISIONAL (cahier silent): the driver's point is given to the customer and the recipient only when the phone's estimate of the
   * error is at most this many metres. How old it may be is `driver_presence_seconds`.
   */
  driverViewMaxAccuracyM: 1000,
  /**
   * T59, PROVISIONAL (technical value, cahier silent): the seconds in the Retry-After of the 503 while Redis is down. Longer than the
   * 1 s the client library waits at most before it tries to reconnect (auth/redis.ts).
   */
  redisRetryAfterSeconds: 5,
  /**
   * #32, PROVISIONAL (team choice): the new errors of one app a process names in a day; the others share one id, as each new id
   * is an e-mail to the team.
   */
  newErrorsPerDay: 20,
  /** #32, PROVISIONAL (team choice): the same for what browsers and apps report. Lower: anyone can invent errors, and the mails have a daily limit. */
  newClientErrorsPerDay: 5,
  /** #32, PROVISIONAL (team choice): error reports of browsers and apps per IP. */
  clientErrorsPerIp: { limit: 30, windowMs: 15 * 60_000 },
  /** Session cookie name. */
  cookieName: "session",
} as const;
