import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import axeCore from "axe-core";
import { bareTexts } from "./bare-text";
import { spills } from "./spills";

/** The accessibility check of the three e2e suites. One copy: three copies had drifted apart (#504, #515). */

export type AxeFinding = { id: string; impact: string | null | undefined; nodes: string[] };

const ICON_FONT_SKIP = "vChild.props.nodeName === '#text' && !_isIconLigature(vChild)";

/**
 * axe leaves out of the contrast check every text it takes for an icon font: one whose letters join into another shape. Arabic letters
 * always join, so most Arabic text was never checked at all. Our icons are SVG, so that guess is switched off.
 */
export function withArabicText(source: string): string {
  if (source.split(ICON_FONT_SKIP).length !== 2)
    throw new Error(
      "axe-core has changed: find where color-contrast skips icon ligatures, or Arabic text is not checked any more (packages/config/e2e/axe.ts)",
    );
  return source.replace(ICON_FONT_SKIP, "vChild.props.nodeName === '#text'");
}

const axeSource = withArabicText(axeCore.source);

/** No transitions, and the running ones at their end, or axe would read a colour on its way (a button that has just been enabled). */
async function stopTransitions(page: Page): Promise<void> {
  await page.evaluate(() => {
    if (document.adoptedStyleSheets.some((sheet) => "axe" in sheet)) return;
    const still = Object.assign(new CSSStyleSheet(), { axe: true });
    // The website's moving background (.bk) goes too: axe reads no contrast over a gradient, so every text on the page would be skipped.
    // Its limits are in packages/ui/src/styles/contrast.test.ts, for each moment of the animation.
    still.replaceSync(
      "*, *::before, *::after { transition: none !important } .bk { display: none !important }",
    );
    document.adoptedStyleSheets.push(still);
  });
}

const setMode = (page: Page, mode: string) =>
  page.evaluate((theme) => {
    document.documentElement.dataset.theme = theme;
  }, mode);

/**
 * WCAG 2.0 to 2.2, A and AA, plus the text that has the very colour of its background. The colours are read twice, in light and in dark
 * (ESP-07, T35): a finding of the second reading ends with "(other mode)". The page is given back in its own mode.
 * On the website, also the texts on the moving background in a colour that has no limit there (./bare-text.ts).
 * Also the buttons and badges whose text goes past their edge ("text-spills", ./spills.ts): every page of every suite comes here.
 */
export async function axe(page: Page): Promise<AxeFinding[]> {
  await stopTransitions(page);
  const findings = await read(page, (builder) =>
    builder.withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]),
  );
  const spilled = await spills(page);
  if (spilled.length > 0) findings.push({ id: "text-spills", impact: "serious", nodes: spilled });
  const bare = async (id: string) => {
    const nodes = await bareTexts(page);
    if (nodes.length > 0) findings.push({ id, impact: "serious", nodes });
  };
  await bare("text-on-the-background");
  // No data-theme: a page of the check's own test, not one of our apps (theme.spec.ts of each app checks that it is there).
  const theme = await page.evaluate(() => document.documentElement.dataset.theme);
  if (!theme) return findings;
  await setMode(page, theme === "dark" ? "light" : "dark");
  const other = await read(page, (builder) => builder.withRules(["color-contrast"]));
  await bare("text-on-the-background (other mode)");
  await setMode(page, theme);
  return [
    ...findings,
    ...other.map((finding) => ({ ...finding, id: `${finding.id} (other mode)` })),
  ];
}

async function read(page: Page, rules: (builder: AxeBuilder) => AxeBuilder): Promise<AxeFinding[]> {
  const results = await rules(new AxeBuilder({ page, axeSource })).analyze();
  // #504: axe files a text with the very colour of its background (1:1) under `incomplete`, so nobody would see it.
  const invisible = results.incomplete
    .flatMap((rule) => (rule.id === "color-contrast" ? rule.nodes : []))
    .filter((node) => node.any.some((check) => check.data?.messageKey === "equalRatio"));
  const targets = (nodes: typeof invisible) =>
    nodes.map((node) => node.target.join(" ")).slice(0, 5);
  return [
    ...results.violations.map((violation) => ({
      id: violation.id,
      impact: violation.impact,
      nodes: targets(violation.nodes),
    })),
    ...(invisible.length > 0
      ? [{ id: "color-contrast-1-to-1", impact: "serious", nodes: targets(invisible) }]
      : []),
  ];
}
