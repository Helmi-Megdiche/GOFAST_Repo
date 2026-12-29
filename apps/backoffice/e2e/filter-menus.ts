import type { Page } from "@playwright/test";
import { messages } from "@fastgo/i18n";

// BO4: the states and the dates of the order list are behind one small control each.

const t = messages.fr.backoffice.orders.list;

export const openStates = (page: Page) =>
  page.locator("main").getByRole("button", { name: t.statusLabel, exact: true }).click();
/** The control reads "Dates" while no date is applied. */
export const openDates = (page: Page) =>
  page.locator("main").getByRole("button", { name: t.dates, exact: true }).click();
