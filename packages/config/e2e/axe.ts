import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import axeCore from "axe-core";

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

/** WCAG 2.0 to 2.2, A and AA, plus the text that has the very colour of its background. */
export async function axe(page: Page): Promise<AxeFinding[]> {
  const results = await new AxeBuilder({ page, axeSource })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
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
