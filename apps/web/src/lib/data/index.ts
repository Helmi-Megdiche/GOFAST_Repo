import { isLocale, type Locale } from "@fastgo/i18n";
import { createApiClient, UPLOAD_TIMEOUT_MS } from "../api/client";
import { usesApi } from "../api/domains";
import { createApiAuth } from "../api/auth";
import { createApiOrders } from "../api/orders";
import { createApiRecurring } from "../api/recurring";
import { createApiLabels, LABELS_TIMEOUT_MS } from "../api/labels";
import { createApiPricing } from "../api/pricing";
import { SEARCH_TIMEOUT_MS } from "@fastgo/ui/address";
import { createApiProfile } from "../api/profile";
import { createApiPush } from "../api/push";
import { createApiAddressBook } from "../api/address-book";
import { createApiInvoices } from "../api/invoices";
import { createApiHeadOffice } from "../api/head-office";
import { createApiHome } from "../api/home";
import { createApiMerchant } from "../api/team";
import { createApiApiKeys } from "../api/api-keys";
import { createApiWebhooks } from "../api/webhooks";
import { createApiMoney } from "../api/merchant-money";
import { createApiImport, IMPORT_TIMEOUT_MS } from "../api/order-import";
import { ServerError } from "../api/errors";
import { createMockMoney } from "./merchant-money";
import { createMockImport } from "./order-import";
import { createApiClaims } from "../api/claims";
import { createApiOfferOptOut } from "../api/offer-opt-outs";
import { createMockOfferOptOut } from "./offer-opt-outs";
import { createApiOrderAccount } from "../api/order-account";
import { contactClient, createApiContact } from "../api/contact";
import { createApiDriverApplication, driverClient } from "../api/driver-application";
import {
  createMockAddressBook,
  createMockApiKeys,
  createMockWebhooks,
  createMockClaims,
  createMockAuth,
  createMockContact,
  createMockHeadOffice,
  createMockDriverApplication,
  createMockHome,
  createMockInvoices,
  createMockMerchant,
  createMockOrderAccount,
  createMockOrders,
  createMockLabels,
  createMockPricing,
  createMockProfile,
  createMockPush,
  createMockRecurring,
} from "./mock-adapters";
import type {
  AddressBookPort,
  ApiKeysPort,
  WebhooksPort,
  AuthPort,
  ClaimsPort,
  ContactPort,
  HeadOfficePort,
  DriverApplicationPort,
  HomePort,
  InvoicesPort,
  LabelsPort,
  MerchantMoneyPort,
  MerchantPort,
  OfferOptOutPort,
  OrderAccountPort,
  OrderImportPort,
  OrdersPort,
  PricingPort,
  ProfilePort,
  PushPort,
  RecurringPort,
} from "./ports";

/** The page language: <html lang> in the browser, undefined on the server (the client then sends no Accept-Language of its own). */
function pageLocale(): Locale | undefined {
  if (typeof document === "undefined") return undefined;
  const lang = document.documentElement.lang;
  return isLocale(lang) ? lang : undefined;
}

// One api adapter per language, so its list cache lives as long as the screen does (S6).
const apiOrders = new Map<string, OrdersPort>();

/** `flag` is NEXT_PUBLIC_API_DOMAINS. Empty or unset: mock. An unknown name throws. */
export function ordersPort(
  flag: string | undefined = process.env.NEXT_PUBLIC_API_DOMAINS,
  locale: Locale | undefined = pageLocale(),
): OrdersPort {
  if (!usesApi("orders", flag)) return createMockOrders();
  const key = locale ?? "";
  let port = apiOrders.get(key);
  if (!port) {
    port = createApiOrders(createApiClient({ locale }));
    apiOrders.set(key, port);
  }
  return port;
}

/** CMD-11: the recurring orders. Under `orders`; the api adapter holds nothing. */
export function recurringPort(
  flag: string | undefined = process.env.NEXT_PUBLIC_API_DOMAINS,
  locale: Locale | undefined = pageLocale(),
): RecurringPort {
  return usesApi("orders", flag)
    ? createApiRecurring(createApiClient({ locale }))
    : createMockRecurring();
}

/** MER8 (P09): the parcel labels. Under `orders`; the api adapter holds nothing. */
export function labelsPort(
  flag: string | undefined = process.env.NEXT_PUBLIC_API_DOMAINS,
  locale: Locale | undefined = pageLocale(),
): LabelsPort {
  return usesApi("orders", flag)
    ? createApiLabels(createApiClient({ locale, timeoutMs: LABELS_TIMEOUT_MS }))
    : createMockLabels();
}

const apiProfiles = new Map<string, ProfilePort>();

/** The client space profile (C09) and the capabilities of the `account` flag. One api adapter per language. */
export function profilePort(
  flag: string | undefined = process.env.NEXT_PUBLIC_API_DOMAINS,
  locale: Locale | undefined = pageLocale(),
): ProfilePort {
  if (!usesApi("account", flag)) return createMockProfile();
  const key = locale ?? "";
  let port = apiProfiles.get(key);
  if (!port) {
    port = createApiProfile(createApiClient({ locale }));
    apiProfiles.set(key, port);
  }
  return port;
}

/** IP02: web push. Under `account`; the api adapter holds nothing. */
export function pushPort(
  flag: string | undefined = process.env.NEXT_PUBLIC_API_DOMAINS,
  locale: Locale | undefined = pageLocale(),
): PushPort {
  return usesApi("account", flag) ? createApiPush(createApiClient({ locale })) : createMockPush();
}

const apiBooks = new Map<string, AddressBookPort>();

/** The address book (C08, saved pickers). Under `account`; the api adapter holds no rows (R902). */
export function addressBookPort(
  flag: string | undefined = process.env.NEXT_PUBLIC_API_DOMAINS,
  locale: Locale | undefined = pageLocale(),
): AddressBookPort {
  if (!usesApi("account", flag)) return createMockAddressBook();
  const key = locale ?? "";
  let port = apiBooks.get(key);
  if (!port) {
    port = createApiAddressBook(createApiClient({ locale }));
    apiBooks.set(key, port);
  }
  return port;
}

/** ESP-05 (C04, C05): the invoices. Under `account`; the api adapter holds nothing. */
export function invoicesPort(
  flag: string | undefined = process.env.NEXT_PUBLIC_API_DOMAINS,
  locale: Locale | undefined = pageLocale(),
): InvoicesPort {
  return usesApi("account", flag)
    ? createApiInvoices(createApiClient({ locale }), locale)
    : createMockInvoices();
}

const apiClaims = new Map<string, ClaimsPort>();

/** The claims (C06, C07, ESP-06). Under `account`; the api adapter holds no rows. */
export function claimsPort(
  flag: string | undefined = process.env.NEXT_PUBLIC_API_DOMAINS,
  locale: Locale | undefined = pageLocale(),
): ClaimsPort {
  if (!usesApi("account", flag)) return createMockClaims();
  const key = locale ?? "";
  let port = apiClaims.get(key);
  if (!port) {
    port = createApiClaims(createApiClient({ locale }), {
      uploads: createApiClient({ locale, timeoutMs: UPLOAD_TIMEOUT_MS }),
      // A 5 MB file read back on a slow link. The timeout covers the whole download, body included
      // (api/client.ts), so it is as long as the one of a 5 MB upload.
      files: createApiClient({ locale, timeoutMs: UPLOAD_TIMEOUT_MS }),
    });
    apiClaims.set(key, port);
  }
  return port;
}

/** MER6: the team and pickup points (P06, P07). Under `account`; the api adapter holds no rows. */
export function merchantPort(
  flag: string | undefined = process.env.NEXT_PUBLIC_API_DOMAINS,
  locale: Locale | undefined = pageLocale(),
): MerchantPort {
  return usesApi("account", flag)
    ? createApiMerchant(createApiClient({ locale }))
    : createMockMerchant();
}

/** PRO-07 (P08): the API keys and test orders. Under `account`; the api adapter holds nothing. */
export function apiKeysPort(
  flag: string | undefined = process.env.NEXT_PUBLIC_API_DOMAINS,
  locale: Locale | undefined = pageLocale(),
): ApiKeysPort {
  return usesApi("account", flag)
    ? createApiApiKeys(createApiClient({ locale }))
    : createMockApiKeys();
}

/** PRO-07 (P08): the webhooks. Under `account`; the api adapter holds nothing. */
export function webhooksPort(
  flag: string | undefined = process.env.NEXT_PUBLIC_API_DOMAINS,
  locale: Locale | undefined = pageLocale(),
): WebhooksPort {
  return usesApi("account", flag)
    ? createApiWebhooks(createApiClient({ locale }))
    : createMockWebhooks();
}

/** MER7: the money and figures of the merchant space. Under `account`; the api adapter holds no rows. */
export function merchantMoneyPort(
  flag: string | undefined = process.env.NEXT_PUBLIC_API_DOMAINS,
  locale: Locale | undefined = pageLocale(),
): MerchantMoneyPort {
  return usesApi("account", flag) ? createApiMoney(createApiClient({ locale })) : createMockMoney();
}

/** PRO-02: the order import. Under `account`, which needs `pricing`: the zones come from the catalog. */
export function orderImportPort(
  flag: string | undefined = process.env.NEXT_PUBLIC_API_DOMAINS,
  locale: Locale | undefined = pageLocale(),
): OrderImportPort {
  if (!usesApi("account", flag)) return createMockImport();
  return createApiImport(createApiClient({ locale, timeoutMs: IMPORT_TIMEOUT_MS }), async () => {
    const catalog = await pricingPort(flag).loadCatalog();
    if (!catalog) throw new ServerError(null);
    return catalog.zones;
  });
}

/** C01 (GH-149). Under `account`; the api adapter holds no state. */
export function homePort(
  flag: string | undefined = process.env.NEXT_PUBLIC_API_DOMAINS,
  locale: Locale | undefined = pageLocale(),
): HomePort {
  return usesApi("account", flag) ? createApiHome(createApiClient({ locale })) : createMockHome();
}

// One api adapter per page load, so the catalog is read once per funnel (GH-158). Nothing in it
// depends on the language: it carries the names in all three.
let apiPricing: PricingPort | undefined;

export function pricingPort(
  flag: string | undefined = process.env.NEXT_PUBLIC_API_DOMAINS,
): PricingPort {
  if (!usesApi("pricing", flag)) return createMockPricing();
  apiPricing ??= createApiPricing(
    createApiClient(),
    createApiClient({ timeoutMs: SEARCH_TIMEOUT_MS }),
  );
  return apiPricing;
}

/** The auth screens: sign-in, sign-up, phone code, password reset, sign-out. */
export function authPort(
  flag: string | undefined = process.env.NEXT_PUBLIC_API_DOMAINS,
  googleClientId: string | undefined = process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID,
): AuthPort {
  return usesApi("auth", flag)
    ? createApiAuth(createApiClient(), { googleClientId })
    : createMockAuth();
}

let shared: AuthPort | undefined;
/**
 * The one auth port of this page load. The api adapter keeps a little state (a reset that ended
 * "unavailable", Change A), so the screens share one instance. Tests that pick a flag use authPort.
 */
export function sharedAuthPort(): AuthPort {
  shared ??= authPort();
  return shared;
}

/** The account reads of the order flow (GH-125). Under `auth`; the api adapter holds no state. */
export function orderAccountPort(
  flag: string | undefined = process.env.NEXT_PUBLIC_API_DOMAINS,
  locale: Locale | undefined = pageLocale(),
): OrderAccountPort {
  return usesApi("auth", flag)
    ? createApiOrderAccount(
        createApiClient({ locale }),
        createApiClient({ locale, clearSessionOn401: false }),
      )
    : createMockOrderAccount();
}

/**
 * The public contact form (FE-06, GH-33). It has no session, so it follows `orders`: auth, orders and
 * pricing go together, which makes `orders` the flag of "the deployed API is used" (the public tracking
 * lookup is under it too). It needs neither the locale (no server text is ever shown) nor a cache.
 */
export function contactPort(
  flag: string | undefined = process.env.NEXT_PUBLIC_API_DOMAINS,
): ContactPort {
  return usesApi("orders", flag) ? createApiContact(contactClient()) : createMockContact();
}

/** FE-12: the address of the contact page. Public: it follows `orders`, like the contact form. */
export function headOfficePort(
  flag: string | undefined = process.env.NEXT_PUBLIC_API_DOMAINS,
): HeadOfficePort {
  return usesApi("orders", flag)
    ? createApiHeadOffice(createApiClient({ clearSessionOn401: false }))
    : createMockHeadOffice();
}

/** The way out of a campaign message (BO-18). No session: it follows `orders`, like the contact form. */
export function offerOptOutPort(
  flag: string | undefined = process.env.NEXT_PUBLIC_API_DOMAINS,
): OfferOptOutPort {
  return usesApi("orders", flag)
    ? createApiOfferOptOut(createApiClient())
    : createMockOfferOptOut();
}

/** The public driver application (W08, FE-05, BO-11). No session: it follows `orders`, like the contact form. */
export function driverApplicationPort(
  flag: string | undefined = process.env.NEXT_PUBLIC_API_DOMAINS,
): DriverApplicationPort {
  return usesApi("orders", flag)
    ? createApiDriverApplication(driverClient())
    : createMockDriverApplication();
}
