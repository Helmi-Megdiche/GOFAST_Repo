import type { Response } from "@playwright/test";
import { loadContractChecker } from "@fastgo/contract/check";
import { expect, test as base } from "./texts";

/**
 * Api-mode specs import `test` and `expect` from here, not from @playwright/test (#183 change 2).
 * Every `/v1` answer the page receives, each one a spec's `route.fulfill`, is checked against
 * `packages/contract` after the test: unknown route, a status the operation never gives, or a body
 * off its schema fails the test with the list of problems.
 *
 * A spec that sends a broken answer on purpose (to test how the page survives it) marks it with
 * `offContract("why")` in the fulfill headers. Use it only for that, never to quiet a stale mock:
 * fix the mock instead.
 */

export const OFF_CONTRACT = "x-fg-off-contract";

/** Fulfill headers for an answer the API never gives, sent on purpose. */
export const offContract = (reason: string) => ({ [OFF_CONTRACT]: reason });

const contract = loadContractChecker();

/** How long a body read may take. After a navigation Playwright can leave `body()` pending for good. */
const BODY_READ_MS = 2_000;

const bodyOf = async (response: Response): Promise<unknown> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const raw = await Promise.race([
    response.body(),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("body not readable")), BODY_READ_MS);
    }),
  ]).finally(() => clearTimeout(timer));
  const text = raw.toString("utf8");
  if (text === "") return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
};

export const test = base.extend<{ contractCheck: void }>({
  contractCheck: [
    async ({ context }, use) => {
      const pending: Promise<string[]>[] = [];
      // On the context, not the page: a second tab opened by the test is checked too.
      context.on("response", (response) => {
        const url = new URL(response.url());
        if (!url.pathname.startsWith("/v1/")) return;
        if (response.headers()[OFF_CONTRACT]) return;
        const method = response.request().method();
        pending.push(
          bodyOf(response).then(
            (body) => contract.problems({ method, url: url.href, status: response.status(), body }),
            // The body could not be read (the page navigated away): the route and status still have to fit.
            () =>
              contract
                .problems({ method, url: url.href, status: response.status(), body: undefined })
                .filter((p) => !p.endsWith("none sent")),
          ),
        );
      });
      await use();
      const problems = [...new Set((await Promise.all(pending)).flat())];
      expect(problems, "fake /v1 answers not allowed by packages/contract").toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };
