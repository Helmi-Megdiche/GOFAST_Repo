import type { Page } from "@playwright/test";

/** The text colours that contrast.test.ts (packages/ui) holds against the moving background of the website. Keep the two lists the same. */
const HELD = ["ink", "muted", "orange-dark", "danger", "success"];

/**
 * The texts that stand on the moving background itself (`.bk`, website only) in another colour than those of `HELD`. axe reads the page
 * without that background, so nothing else would say that such a colour has no limit of its own.
 */
export const bareTexts = (page: Page): Promise<string[]> =>
  page.evaluate((held) => {
    if (!document.querySelector(".bk")) return [];
    const probe = document.body.appendChild(document.createElement("span"));
    const allowed = held.map((name) => {
      probe.style.color = `var(--fg-${name})`;
      return getComputedStyle(probe).color;
    });
    probe.remove();
    const covered = (element: Element | null): boolean => {
      if (!element || element === document.body) return false;
      const { backgroundColor, backgroundImage, opacity } = getComputedStyle(element);
      const opaque = !/^rgba\(|\/|transparent/.test(backgroundColor);
      // Faded on purpose (a control that waits): axe and WCAG leave those out too.
      return (
        opaque || backgroundImage !== "none" || opacity !== "1" || covered(element.parentElement)
      );
    };
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const found = new Set<string>();
    while (walker.nextNode()) {
      const text = walker.currentNode;
      const parent = text.parentElement!;
      if (!text.textContent?.trim() || parent.closest(".sr-only, script, style, noscript"))
        continue;
      if (!parent.checkVisibility({ visibilityProperty: true })) continue;
      const { color } = getComputedStyle(parent);
      if (!allowed.includes(color) && !covered(parent))
        found.add(`${text.textContent.trim().slice(0, 40)} (${color})`);
    }
    return [...found];
  }, HELD);
