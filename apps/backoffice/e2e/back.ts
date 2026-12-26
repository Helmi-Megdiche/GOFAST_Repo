import { expect, type Page } from "@playwright/test";

/**
 * Presses the browser's own Back button `presses` times with nothing in between, the first one opening a question (#668). Chrome lets a page
 * hold one such Back per click or key press; `history.back()` can always be held, so it proves nothing here. Playwright's own calls count as
 * a gesture: until the last press, everything goes through a session that makes none.
 */
export async function pressBack(page: Page, presses: number): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  const run = async (expression: string) => {
    const { result, exceptionDetails } = await cdp.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: false,
    });
    expect(exceptionDetails).toBeUndefined();
    return result.value as unknown;
  };
  const until = (condition: string) =>
    run(`new Promise((done) => {
      const look = () => (${condition} ? done(true) : requestAnimationFrame(look));
      look();
    })`);
  await run(`{
    window.backs = [];
    window.seeBack ??= (e) => window.backs.push(e.cancelable);
    navigation.addEventListener("navigate", window.seeBack);
  }`);
  // The entry with the edit: an unheld Back leaves it, and the page has to come back to it.
  const { currentIndex, entries } = await cdp.send("Page.getNavigationHistory");
  const target = entries[currentIndex - 1]!.id;
  const home = await run("navigation.currentEntry.key");
  await cdp.send("Page.navigateToHistoryEntry", { entryId: target });
  await until(`window.backs.length > 0 && document.querySelector("dialog[open]")`);
  expect(await run("window.backs.splice(0)"), "the first Back is held").toEqual([true]);
  for (let press = 1; press < presses; press++) {
    await cdp.send("Page.navigateToHistoryEntry", { entryId: target });
    await until("window.backs.length > 0");
    expect(await run("window.backs[0]"), "the browser let the page hold this Back").toBe(false);
    // Left alone, the page would now be gone for good: the checks of the caller say so.
    await run(`new Promise((done) => {
      const end = performance.now() + 2000;
      const look = () =>
        navigation.currentEntry.key === ${JSON.stringify(home)} || performance.now() > end
          ? done(true)
          : requestAnimationFrame(look);
      look();
    })`);
    await run("window.backs.splice(0)");
  }
  await cdp.detach();
}
