import { describe, expect, it } from "vitest";
import ar from "@fastgo/i18n/ar";
import en from "@fastgo/i18n/en";
import fr from "@fastgo/i18n/fr";

// BO-01: a rule number of regles.md means nothing to the person reading a screen. No text of the back-office carries one, outside the
// audit log. Numbers that come with the data (an alert's `rule`) are checked on the screen, in checkPage and e2e/alerts.spec.ts.

const RULE = /\bR[1-9]\d{2}\b/;

function texts(node: unknown, path: string): [string, string][] {
  if (typeof node === "string") return [[path, node]];
  return Object.entries(node as Record<string, unknown>).flatMap(([key, value]) =>
    texts(value, `${path}.${key}`),
  );
}

describe.each(Object.entries({ fr, en, ar }))("%s", (_, catalog) => {
  it("BO-01 no back-office text outside the audit log carries a rule number", () => {
    const { audit, ...rest } = (catalog as { backoffice: Record<string, unknown> }).backoffice;
    expect(audit).toBeDefined();
    expect(texts(rest, "backoffice").filter(([, text]) => RULE.test(text))).toEqual([]);
  });
});
