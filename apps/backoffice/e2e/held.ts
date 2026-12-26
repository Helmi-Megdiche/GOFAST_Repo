import type { Page } from "@playwright/test";

/** Holds the answers to the matching requests until `release()`: what the person does meanwhile happens during the wait. */
export async function hold(page: Page, match: (url: URL) => boolean) {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  // The released request goes on to the routes set before this one, the fake API at the end.
  await page.route(match, async (route) => {
    await held;
    await route.fallback();
  });
  return () => release();
}

/** The names of the files the page hands over from now on. */
export function downloadsOf(page: Page): string[] {
  const names: string[] = [];
  page.on("download", (file) => names.push(file.suggestedFilename()));
  return names;
}
