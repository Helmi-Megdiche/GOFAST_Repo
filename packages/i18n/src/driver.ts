import * as ar from "./messages/ar.json";
import * as en from "./messages/en.json";
import * as fr from "./messages/fr.json";
import { withBrand } from "./brand";
import type { Locale } from "./locales";

/**
 * The texts of the driver app, in its three languages: the language changes without a network, so all three are in its script,
 * and a driver on a slow phone does not download the texts of the other apps (X1).
 * A group that is missing here does not compile in the app (its `Messages` type is this one).
 * Each group is named for each language on purpose: a helper that receives the whole catalogue would keep all of it in the script.
 */
const frTexts = withBrand({
  driverApp: fr.driverApp,
  install: fr.install,
  offers: fr.offers,
  placeholders: fr.placeholders,
  theme: fr.theme,
});

const enTexts: typeof frTexts = withBrand({
  driverApp: en.driverApp,
  install: en.install,
  offers: en.offers,
  placeholders: en.placeholders,
  theme: en.theme,
});

const arTexts: typeof frTexts = withBrand({
  driverApp: ar.driverApp,
  install: ar.install,
  offers: ar.offers,
  placeholders: ar.placeholders,
  theme: ar.theme,
});

export type DriverMessages = typeof frTexts;

export const messages: Record<Locale, DriverMessages> = { fr: frTexts, en: enTexts, ar: arTexts };
