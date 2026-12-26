import type { Page } from "@playwright/test";

/**
 * The day of the tests that compare a screen with "today" (CI7): the page and the fixtures read it, never the real date, so a run is
 * the same at midnight, on 1 January and in a year. Call `onToday(page)` before the page opens; the timers of the page keep running.
 */
export const TODAY = "2026-12-23";
export const TODAY_AT = `${TODAY}T10:00:00Z`;
export const onToday = (page: Page) => page.clock.setFixedTime(TODAY_AT);
