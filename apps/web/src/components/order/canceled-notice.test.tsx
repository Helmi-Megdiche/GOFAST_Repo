import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";
import fr from "@fastgo/i18n/messages/fr.json";
import { elementsOf, isElement, parseMarkup, textOf } from "@/test/markup";
import { CanceledNotice } from "./cancel-placed-order";

// The router helpers need a running Next; the notice does not use them.
vi.mock("@/i18n/navigation", () => ({ Link: () => null }));

const render = (cancel: Parameters<typeof CanceledNotice>[0]["cancel"]) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="fr" messages={fr} timeZone="Africa/Tunis">
      <CanceledNotice cancel={cancel} />
    </NextIntlClientProvider>,
  );

describe("S4: the canceled notice keeps the fee line on one line", () => {
  it("the flex column holds the title and ONE fee element, whose text is the whole sentence", () => {
    const tree = parseMarkup(
      render({ fee: "applies", feeMillimes: 8000, at: "2026-11-10T09:00:00Z" }),
    );
    const find = (nodes: typeof tree): (typeof tree)[number] | undefined => {
      for (const node of nodes) {
        if (!isElement(node)) continue;
        if (node.attrs.includes("flex-col")) return node;
        const inner = find(node.children);
        if (inner) return inner;
      }
      return undefined;
    };
    const column = find(tree);
    expect(column).toBeDefined();
    // Every child of the column is an element (no bare text or fragment becomes a flex item).
    expect(column && isElement(column) && column.children.every(isElement)).toBe(true);
    const items = column ? elementsOf(column) : [];
    expect(items.map((item) => (isElement(item) ? item.tag : ""))).toEqual(["b", "span"]);
    expect(textOf(items[1]!.children).replace(/[\s\u202f]+/g, " ")).toBe(
      "Frais d'annulation : 8,000 TND.",
    );
  });
});
