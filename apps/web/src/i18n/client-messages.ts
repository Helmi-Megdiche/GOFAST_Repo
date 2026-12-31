import type { Messages } from "next-intl";

/**
 * Groups of texts no page of the website shows in the browser: they belong to the other apps, to the API, or to
 * server components only (which read the whole catalogue and never need the provider). Everything in the provider is
 * written into the HTML of every page, so these three quarters of the catalogue stay on the server.
 * A page that does show one of them wraps itself in its own provider, like /dev/ui.
 * `client-messages.test.ts` fails when browser code asks for a group listed here.
 */
export const SERVER_ONLY_GROUPS = [
  "apiEmail",
  "apiPdf",
  "apiPush",
  "apiSms",
  "backoffice",
  "clientApp",
  "devUi",
  "driverApp",
  "shopifyApp",
  "woocommercePlugin",
] as const satisfies readonly (keyof Messages)[];

type ServerOnly = (typeof SERVER_ONLY_GROUPS)[number];
export type ClientMessages = Omit<Messages, ServerOnly>;

const serverOnly: ReadonlySet<string> = new Set(SERVER_ONLY_GROUPS);

/** The texts sent to the browser with every page. */
export const clientMessages = (messages: Messages): ClientMessages =>
  Object.fromEntries(
    Object.entries(messages).filter(([group]) => !serverOnly.has(group)),
  ) as unknown as ClientMessages;
