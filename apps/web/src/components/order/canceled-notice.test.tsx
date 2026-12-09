import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";
import fr from "@fastgo/i18n/messages/fr.json";
import { CanceledNotice } from "./cancel-placed-order";

// The router helpers need a running Next; the notice does not use them.
vi.mock("@/i18n/navigation", () => ({ Link: () => null }));

const render = (cancel: Parameters<typeof CanceledNotice>[0]["cancel"]) =>
  renderToStaticMarkup(
    createElement(
      NextIntlClientProvider,
      { locale: "fr", messages: fr, timeZone: "Africa/Tunis" } as never,
      createElement(CanceledNotice, { cancel }),
    ),
  );

describe("S4: the canceled notice keeps the fee line on one line", () => {
  it("puts the title and one fee line in the flex column, not one item per fragment", () => {
    const html = render({ fee: "applies", feeMillimes: 8000, at: "2026-11-10T09:00:00Z" });
    const column =
      /<span class="flex flex-col gap-1">(.*?)<\/span><\/div>|<span class="flex flex-col gap-1">(.*)<\/span>/s.exec(
        html,
      );
    expect(column).not.toBeNull();
    const inner = (column![1] ?? column![2])!;
    // <b>title</b> then exactly one wrapper element for the whole sentence.
    expect(inner).toMatch(
      /^<b>[^<]*<\/b><span>.*Frais d&#x27;annulation[^<]*<bdi[^>]*>[^<]*<\/bdi>\.<\/span>$/s,
    );
  });
});
