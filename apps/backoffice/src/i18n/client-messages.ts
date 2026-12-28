import type { Messages } from "next-intl";

/**
 * The groups of texts the back office shows in the browser. Everything in the provider is written into the HTML of every page, so the
 * texts of the website, the phone apps, the e-mails and the PDFs stay on the server, which reads the whole catalogue.
 * `client-messages.test.ts` fails when a component asks for a group that is not here, or when none asks for one that is.
 */
export const BROWSER_GROUPS = [
  "account",
  "apiErrors",
  "backoffice",
  "claims",
  "common",
  "forms",
  "languageSwitcher",
  "offers",
  "order",
  "orders",
  "parcelLabels",
  "parcels",
  "placeholders",
  "recurring",
  "team",
  "theme",
  "zones",
] as const satisfies readonly (keyof Messages)[];

export type ClientMessages = Pick<Messages, (typeof BROWSER_GROUPS)[number]>;

/** The texts sent to the browser with every page. */
export const clientMessages = (messages: Messages): ClientMessages =>
  Object.fromEntries(
    BROWSER_GROUPS.map((group) => [group, messages[group]]),
  ) as unknown as ClientMessages;
