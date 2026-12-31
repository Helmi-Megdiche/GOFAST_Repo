import { mockCallDriver } from "./call";
import { ORDER_SPACES } from "../account/order-space";
import { NEWS_ORDERS, newsOf } from "./news";
import { startMockApplication, submitMockApplication, uploadMockDocument } from "./driver";
import { getInvoice, companyDue, listInvoices, pageInvoices } from "./invoices";
import type { DriverApplicationPort } from "./ports";
import { mockCompany, mockContract, saveMockCompany } from "./company";
import { AuthRequiredError } from "../api/errors";
import { requireMoneyReader } from "./company-money";
import {
  acceptInvitation,
  archivePickupPoint,
  changeMemberRole,
  currentMember,
  inviteMember,
  listPickupPoints,
  listTeam,
  openInvitations,
  removeTeamMember,
  savePickupPoint,
  setDefaultPickupPoint,
} from "./team";
import { createApiKey, listApiKeys, listTestOrders, revokeApiKey } from "./api-keys";
import { createWebhook, deleteWebhook, listWebhooks } from "./webhooks";
import {
  normalizePhone,
  packagingPriced,
  BILLING_ADDRESS_MAX_LENGTH,
  isTaxNumber,
} from "@fastgo/domain";
import { getQuote } from "./pricing";
import { checkPoint, checkZone } from "./zones";
import {
  claimOrderPhone,
  createAccount,
  findById,
  isVerifiedPhoneForSession,
  returnBalanceMillimes,
  sessionFor,
} from "./accounts";
import { setNewPassword, signIn } from "./auth";
import { EXAMPLE_PRICE_TABLE } from "./fixtures/pricing";
import {
  answerWeightPrice,
  rateOrder,
  getDashboard,
  getOrderDetail,
  getOrderCopy,
  listOrders,
  listPricesToAnswer,
  listAccountOrders,
  orderHistory,
} from "./account-orders";
import { cancelOrder } from "./cancel";
import { listLabelOrders, printLabels } from "./labels";
import { cancelOption, mockCancelOffer, mockCancelRecord } from "./cancel-option";
import { readTable } from "./mock-db";
import { ACCOUNT_ORDERS, type AccountOrder } from "./order-model";
import { activePickupMission } from "./states";
import { mockRecurringPort } from "./recurring";
import { createOrder, findOrderByKey, getOrderConfirmation, getOrderSlip } from "./orders";
import { lookupRecipientLink, updateRecipientLink } from "./recipient-links";
import { lookupTracking } from "./tracking";
import { mockOrderChat, mockSendChatMessage } from "./chat";
import { mockOrderDriver, mockRecipientDriver } from "./delivery-driver";
import { submitContact } from "./contact";
import { readHeadOffice } from "./head-office";
import { FIXTURE_PASSWORD } from "./fixtures/accounts";
import { consumeVerification, isTargetVerified, sendCode, verifyCode } from "./otp";
import {
  addRecipient,
  editRecipient,
  listAddresses,
  removeAddress,
  removeRecipient,
  saveAddress,
  updateAddress,
} from "./address-book";
import { loadAddressBook } from "./address-book-reader";
import {
  createClaim,
  getClaim,
  getClaimContext,
  listClaims,
  postClaimMessage,
  openClaimFile,
  reopenClaim,
  uploadClaimFile,
} from "./claims";
import type {
  AddressBookPort,
  ApiKeysPort,
  WebhooksPort,
  MerchantPort,
  AuthPort,
  ClaimsPort,
  OrderAccountPort,
  OrdersPort,
  LabelsPort,
  PricingPort,
  QuoteAnswer,
  ProfilePort,
  PushPort,
  RecurringPort,
  HomePort,
  InvoicesPort,
  ContactPort,
  HeadOfficePort,
} from "./ports";
import {
  memberRow,
  getProfile,
  saveLocaleIfSignedIn,
  setAccountLocale,
  setNotifications,
  updateName,
  attachEmail,
} from "./profile";
import { closeAccount, closeBlocker } from "./close-account";
import { clearSessionCopy, getSession, setSession, signOut, type Session } from "./session";

export function createMockOrders(): OrdersPort {
  return {
    kind: "mock",
    keyLifetimeMs: null,
    prepare: () => undefined,
    createOrder: (request, key) => createOrder(request, key),
    findOrderByKey,
    listOrders,
    listNews: async (session) =>
      newsOf(
        listAccountOrders(session)
          .slice(0, NEWS_ORDERS)
          .map(({ code }) => ({ code, history: orderHistory(code) })),
        Date.now(),
      ),
    async getConfirmation(session, code) {
      const confirmation = await getOrderConfirmation(code);
      if (!confirmation) return null;
      const slip = await getOrderSlip(code);
      const row = readTable<AccountOrder>(ACCOUNT_ORDERS)[confirmation.code];
      // The cancel block is for the signed-in owner only, like the account page.
      const own = row && session && row.ownerAccountId === session.accountId ? row : null;
      return {
        ...confirmation,
        slipHref: slip ? () => slip.href : null,
        status: row?.status ?? "received",
        cancelOffer: own ? mockCancelOffer(cancelOption(own, activePickupMission(own.code))) : null,
        cancel: mockCancelRecord(own?.cancel ?? null),
      };
    },
    getOrderDetail,
    getOrderCopy,
    getOrderDriver: (session, code) => mockOrderDriver(session, code),
    callDriver: (session, code) => mockCallDriver(session, code),
    getOrderChat: (session, code) => mockOrderChat(session, code),
    sendOrderChatMessage: (session, code, text, key) =>
      mockSendChatMessage(session, code, text, key),
    // The mock's driver never writes: nothing to mark.
    readOrderChat: async () => undefined,
    cancelOrder,
    answerWeightPrice,
    rateOrder,
    listPricesToAnswer,
    lookupTracking,
    lookupRecipientLink,
    getRecipientLinkDriver: (token) => mockRecipientDriver(token),
    updateRecipientLink,
  };
}

export function createMockLabels(): LabelsPort {
  return { kind: "mock", listToLabel: listLabelOrders, print: printLabels };
}

export function createMockPricing(): PricingPort {
  return {
    kind: "mock",
    packagingPriced: (service, parcelType) =>
      packagingPriced(EXAMPLE_PRICE_TABLE, service, parcelType),
    // The mock screens read their example fixtures directly: they have no catalog of délégations.
    async loadCatalog() {
      return null;
    },
    forgetCatalog() {},
    // No map on the mock (FE-10 is shown on the API only).
    loadOutlines: async () => null,
    checkZone: (address) => (address.pin ? checkPoint(address.pin) : checkZone(address.text)),
    // The mock field has its own search (data/addresses).
    searchAddresses: async () => ({ status: "unavailable" }),
    async quote(ask, at) {
      const result = await getQuote(ask.input, ask.departure.zone, ask.arrival.zone, at);
      if (result.status === "ok") return result;
      const sides: Extract<QuoteAnswer, { status: "zoneRefused" }>["sides"] = {};
      for (const side of ["departure", "arrival"] as const) {
        const status = ask[side].zone?.status;
        if (status !== "in-zone")
          sides[side] = status === "out-of-zone" ? "outOfZone" : "addressUnconfirmed";
      }
      return { status: "zoneRefused", sides };
    },
  };
}

/** The mock server of the auth screens: today's modules behind the port, behaviour unchanged. */
export function createMockAuth(): AuthPort {
  return {
    kind: "mock",
    googleAvailable: true,
    googleClientId: null,
    rememberMe: true,
    // The mock has a chooser of its own (lib/data/google.ts); this call is never made.
    googleSession: async () => ({ status: "unavailable" }),
    signIn,
    sendCode: (phone, purpose) => sendCode({ channel: "sms", value: phone }, purpose),
    verifyCode: (phone, purpose, code) =>
      verifyCode({ channel: "sms", value: phone }, code, purpose),
    // The SMS code proves the phone only. The proof id is an api notion: the mock has none.
    async signUp(input) {
      const phone = normalizePhone(input.phone);
      const target = { channel: "sms", value: phone ?? input.phone } as const;
      if (!phone || !isTargetVerified(target, "signUp")) return { status: "notVerified" };
      // The typed e-mail is never attached here: it is confirmed later (no e-mail enumeration).
      const created = createAccount({
        kind: input.kind,
        name: input.name,
        phone,
        email: null,
        locale: input.locale,
      });
      if (created.status === "phoneTaken") return { status: "phoneTaken" };
      if (created.status !== "created") return { status: "notVerified" };
      if (input.kind === "merchant") {
        saveMockCompany(created.account.id, {
          ...(input.taxNumber ? { taxNumber: input.taxNumber } : {}),
          ...(input.billingAddress ? { billingAddress: input.billingAddress } : {}),
        });
      }
      consumeVerification(target, "signUp");
      const session = sessionFor(created.account);
      setSession(session);
      return { status: "created", session };
    },
    openTeamInvitations: async (phone) => openInvitations(phone),
    acceptTeamInvitation: async (input) => acceptInvitation(input),
    resetPassword: (phone, _checkId, password) => setNewPassword(phone, password),
    async signOut() {
      signOut();
      return { ok: true };
    },
    async refreshSession() {
      return getSession();
    },
  };
}

/**
 * The mock address book behind AddressBookPort (GH-20 20-e): same results as the api adapter. The book
 * screen never dedups recipients (the api does not); the order-flow save in orders.ts does.
 */
export function createMockAddressBook(): AddressBookPort {
  const gone = { status: "notFound" } as const;
  const missing = (input: { label?: string; text?: string }) => {
    const fields: string[] = [];
    if (!input.label?.trim()) fields.push("label");
    if (!input.text?.trim()) fields.push("text");
    return fields;
  };
  return {
    kind: "mock",
    list: loadAddressBook,
    async createAddress(session, input) {
      const fields = missing(input);
      if (fields.length > 0) return { status: "invalid", fields };
      const result = saveAddress(session, input);
      return result.status === "saved" ? { status: "ok", value: result.address } : gone;
    },
    async updateAddress(session, id, input) {
      const fields = missing(input);
      if (fields.length > 0) return { status: "invalid", fields };
      if (updateAddress(session, id, input).status !== "ok") return gone;
      const row = listAddresses(session).find((entry) => entry.id === id);
      return row ? { status: "ok", value: row } : gone;
    },
    async deleteAddress(session, id) {
      return removeAddress(session, id).status === "ok" ? { status: "ok", value: null } : gone;
    },
    async createRecipient(session, input) {
      const result = addRecipient(session, input);
      return result.status === "ok" ? { status: "ok", value: result.recipient } : result;
    },
    async updateRecipient(session, id, input) {
      const result = editRecipient(session, id, input);
      return result.status === "ok" ? { status: "ok", value: result.recipient } : result;
    },
    async deleteRecipient(session, id) {
      return removeRecipient(session, id).status === "ok" ? { status: "ok", value: null } : gone;
    },
  };
}

const hasVerifiedEmail = (
  account: { email: string | null; emailVerified?: boolean } | null | undefined,
) => account?.email != null && account.emailVerified !== false;

/** The mock stores no password: every account has the fixture one, except those made with Google. */
const hasPassword = (session: Session) => !findById(session.accountId)?.google;
const phoneOf = (session: Session) => findById(session.accountId)?.phone ?? "";

/** The mock profile: everything is offered, the data is the fixture accounts (mock only). */
export function createMockProfile(): ProfilePort {
  return {
    kind: "mock",
    emailAvailable: true,
    googleAvailable: true,
    closeAvailable: true,
    addressBookAvailable: true,
    invoicesAvailable: true,
    claimsAvailable: true,
    get: async (session) => ({
      ...(await getProfile(session)),
      phoneVerified: findById(session.accountId)?.phoneVerified ?? false,
      emailVerified: hasVerifiedEmail(memberRow(session) ?? findById(session.accountId)),
      passwordSet: hasPassword(session),
    }),
    sendEmailCode: (_session, email) =>
      sendCode({ channel: "email", value: email }, "emailConfirm"),
    async confirmEmail(session, email, code) {
      const checked = await verifyCode({ channel: "email", value: email }, code, "emailConfirm");
      if (checked.status !== "ok") return checked;
      const attached = await attachEmail(session, email);
      if (attached.status === "attached") return { status: "ok" };
      if (attached.status === "emailTaken") return { status: "emailTaken" };
      // The account was closed in another tab: the same path as a lost session.
      if (attached.status === "notFound") throw new AuthRequiredError();
      return { status: "noCode" };
    },
    updateName,
    setNotifications: (session, changes) => setNotifications(session, changes),
    setLocale: setAccountLocale,
    saveLocaleIfSignedIn,
    closeBlocker,
    sendClosingCode: async (session) =>
      hasPassword(session)
        ? { status: "otherProof" }
        : sendCode({ channel: "sms", value: phoneOf(session) }, "accountClose"),
    // As the api: what holds the closing back is said first, and uses up neither a try nor a code.
    async closeAccount(session, proof) {
      if (closeBlocker(session)) return closeAccount(session);
      if (hasPassword(session)) {
        if (!("password" in proof)) return { status: "otherProof" };
        if (proof.password !== FIXTURE_PASSWORD) return { status: "wrongPassword" };
      } else {
        if (!("phoneCode" in proof)) return { status: "otherProof" };
        const target = { channel: "sms", value: phoneOf(session) } as const;
        const checked = await verifyCode(target, proof.phoneCode, "accountClose");
        if (checked.status === "wrong") {
          return { status: "wrongCode", attemptsLeft: checked.attemptsLeft };
        }
        if (checked.status === "locked") return { status: "wait", retryAt: checked.retryAt };
        if (checked.status === "expired") return { status: "codeExpired" };
        if (checked.status !== "ok") return { status: "noCode" };
      }
      return closeAccount(session);
    },
  };
}

export function createMockInvoices(): InvoicesPort {
  return {
    kind: "mock",
    list: listInvoices,
    page: (session, query) => pageInvoices(session, query, ORDER_SPACES.merchant.pageSize),
    companyDue,
    get: getInvoice,
  };
}

export function createMockHome(): HomePort {
  return { kind: "mock", getDashboard };
}

export function createMockOrderAccount(): OrderAccountPort {
  return {
    kind: "mock",
    phoneState: async (draftPhone) =>
      isVerifiedPhoneForSession(draftPhone) ? "verified" : "needsCode",
    signedInUser: async () => getSession()?.userId ?? null,
    returnBalanceMillimes: async (accountId) => returnBalanceMillimes(accountId),
    // BO-10: the mock has no suspension.
    suspended: async () => false,
    claimPhone: claimOrderPhone,
  };
}

/** The mock claims behind ClaimsPort (ESP-06): today's functions, behaviour unchanged. */
export function createMockClaims(): ClaimsPort {
  return {
    kind: "mock",
    messageProblem: () => null,
    list: listClaims,
    get: getClaim,
    context: getClaimContext,
    create: createClaim,
    postMessage: postClaimMessage,
    reopen: reopenClaim,
    uploadAttachment: uploadClaimFile,
    openAttachment: openClaimFile,
  };
}

/** FE-12: the head office kept on this device, none by default. */
export function createMockHeadOffice(): HeadOfficePort {
  return { read: async () => readHeadOffice() };
}

/**
 * FE-06. The mock server of the contact form: submitContact and the mock captcha behind the port. The
 * Idempotency-Key is an api notion (the mock opens a ticket on every call).
 */
export function createMockContact(): ContactPort {
  return {
    kind: "mock",
    async submit(input) {
      const result = await submitContact({
        ...input,
        attachment: input.attachment
          ? { name: input.attachment.name, sizeBytes: input.attachment.size }
          : null,
        captchaToken: input.captcha,
      });
      // the mock sends no e-mail
      if (result.status === "created") return { ...result, receiptEmail: false };
      if (result.code === "captcha-failed") return { status: "captchaFailed" };
      return {
        status: "invalid",
        fields:
          result.code === "attachment-too-large"
            ? { attachment: "attachmentTooLarge" }
            : { trackingCode: "trackingInvalid" },
        other: false,
      };
    },
  };
}

// A person removed in another tab: the mock's version of the api's ended session (401).
// It also keeps the session's role in step with the stored one, as GET /v1/me does on the api.
function requireMember(session: Session): void {
  const row = currentMember(session);
  if (!row) {
    // With the event, as a 401 on the api: the account guard is what leaves for sign-in.
    clearSessionCopy();
    throw new AuthRequiredError();
  }
  if (row.role !== session.role) setSession({ ...session, role: row.role });
}

/** H5: the company and its team are for its admins; the stored role decides (RV-19). */
function requireAdmin(session: Session): void {
  requireMember(session);
  requireMoneyReader({ ...session, role: currentMember(session)?.role ?? null });
}

export function createMockMerchant(): MerchantPort {
  return {
    kind: "mock",
    async getCompany(session) {
      requireAdmin(session);
      return mockCompany(session);
    },
    async updateCompany(session, changes) {
      requireAdmin(session);
      const { taxNumber, billingAddress } = changes;
      const fields = [
        ...(taxNumber && !isTaxNumber(taxNumber) ? ["tax_number"] : []),
        ...(billingAddress && billingAddress.length > BILLING_ADDRESS_MAX_LENGTH
          ? ["billing_address"]
          : []),
      ];
      if (fields.length > 0) return { status: "invalid", fields };
      saveMockCompany(session.accountId, changes);
      return { status: "ok", value: mockCompany(session) };
    },
    async getContract(session) {
      requireAdmin(session);
      return mockContract(session);
    },
    async accountAllowed(session) {
      requireMember(session);
      return session.contract === "validated";
    },
    async listMembers(session) {
      requireAdmin(session);
      return listTeam(session);
    },
    async inviteMember(session, input) {
      requireMember(session);
      return inviteMember(session, input);
    },
    async changeRole(session, id, role) {
      requireMember(session);
      const result = changeMemberRole(session, id, role);
      // One's own new role reaches the session at once.
      if (result.status === "ok" && id === session.userId) setSession({ ...session, role });
      return result;
    },
    async removeMember(session, id) {
      requireMember(session);
      return removeTeamMember(session, id);
    },
    async listPoints(session) {
      requireMember(session);
      return listPickupPoints(session);
    },
    async createPoint(session, input) {
      requireMember(session);
      return savePickupPoint(session, null, input);
    },
    async updatePoint(session, id, input) {
      requireMember(session);
      return savePickupPoint(session, id, input);
    },
    async deletePoint(session, id) {
      requireMember(session);
      return archivePickupPoint(session, id);
    },
    async setDefaultPoint(session, id) {
      requireMember(session);
      return setDefaultPickupPoint(session, id);
    },
  };
}

/** PRO-07 (P08). Same removed-member rule as the merchant screens. */
export function createMockApiKeys(): ApiKeysPort {
  return {
    kind: "mock",
    async listKeys(session) {
      requireMember(session);
      return listApiKeys(session);
    },
    async createKey(session, input) {
      requireMember(session);
      return createApiKey(session, input);
    },
    async revokeKey(session, id) {
      requireMember(session);
      return revokeApiKey(session, id);
    },
    async listTestOrders(session) {
      requireMember(session);
      return listTestOrders(session);
    },
  };
}

/** PRO-07 (P08). Same removed-member rule as the merchant screens. */
export function createMockWebhooks(): WebhooksPort {
  return {
    kind: "mock",
    async listWebhooks(session) {
      requireMember(session);
      return listWebhooks(session);
    },
    async createWebhook(session, input) {
      requireMember(session);
      return createWebhook(session, input);
    },
    async deleteWebhook(session, id) {
      requireMember(session);
      return deleteWebhook(session, id);
    },
  };
}

/** W08 (FE-05): the mock server of the driver application behind the port. */
export function createMockDriverApplication(): DriverApplicationPort {
  return {
    kind: "mock",
    start: startMockApplication,
    upload: uploadMockDocument,
    submit: ({ token, vehicle }) => submitMockApplication(token, vehicle),
  };
}

export function createMockPush(): PushPort {
  const none = async () => {
    throw new Error("no push without the API");
  };
  return { available: false, publicKey: async () => null, save: none, remove: none };
}

export function createMockRecurring(): RecurringPort {
  return mockRecurringPort();
}
