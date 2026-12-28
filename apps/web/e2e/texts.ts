import { test as base, expect } from "@playwright/test";

/**
 * Every spec imports `test` from here (api-mode specs through ./contract), not from @playwright/test:
 * lint refuses the other way. A text the page asks for and did not receive (src/i18n/client-messages.ts) shows its key
 * to the customer and next-intl logs it, nothing else fails. Here it fails the test, in every tab and context where JavaScript runs.
 */
const MISSING = /MISSING_MESSAGE[^\n]*/;

export const test = base.extend<{ noMissingText: void }>({
  noMissingText: [
    async ({ browser, context }, use) => {
      const missing = new Set<string>();
      const watch = (watched: typeof context) =>
        watched.on("console", (message) => {
          const found = MISSING.exec(message.text());
          if (found) missing.add(found[0]);
        });
      watch(context);
      // A context the test opens itself.
      browser.on("context", watch);
      await use();
      browser.off("context", watch);
      expect([...missing], "texts asked for but not sent to the page").toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };
