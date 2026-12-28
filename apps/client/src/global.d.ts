import type { Locale } from "@fastgo/i18n";
import type { ClientMessages } from "@fastgo/i18n/client";

// Typed message keys and locale, checked at compile time. A group of texts the app does not carry is an error here, not a key on the screen.
declare module "use-intl" {
  interface AppConfig {
    Locale: Locale;
    Messages: ClientMessages;
  }
}
