import type { Page } from "@playwright/test";

/**
 * The buttons, badges and links whose own text goes past an edge, by more than one pixel: sideways, or below when it
 * wraps in a height that is fixed. Our buttons and badges never break a line,
 * and a `whitespace-normal` without its `!` loses against that: the text then spills out and nothing else fails (X2, "Confirmer la
 * modification (19,000 TND)"). Text hidden for the eye and text cut on purpose (`truncate`) are left out. Only flex boxes are read: every
 * button and badge of packages/ui is one, and a plain link inside a sentence is not a box.
 */
export const spills = (page: Page): Promise<string[]> =>
  page.evaluate(() => {
    const boxes = document.querySelectorAll<HTMLElement>("button, a, .rounded-full, .rounded-md");
    return [...boxes].flatMap((box) => {
      const style = getComputedStyle(box);
      if (!/flex/.test(style.display) || style.overflowX !== "visible") return [];
      const edge = box.getBoundingClientRect();
      if (edge.width === 0) return [];
      const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const text = walker.currentNode;
        const parent = text.parentElement!;
        if (!text.textContent?.trim() || parent.closest(".sr-only, svg, .truncate")) continue;
        const range = document.createRange();
        range.selectNodeContents(text);
        const line = range.getBoundingClientRect();
        if (line.width <= 1 || getComputedStyle(parent).visibility === "hidden") continue;
        // The line box of a font is taller than its letters: half a line of tolerance above and below.
        const slack = parseFloat(getComputedStyle(parent).fontSize) / 2;
        if (
          line.left < edge.left - 1 ||
          line.right > edge.right + 1 ||
          line.top < edge.top - slack ||
          line.bottom > edge.bottom + slack
        )
          return [(box.textContent ?? "").trim().slice(0, 60)];
      }
      return [];
    });
  });
