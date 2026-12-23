# Twenty screens against the charter (T34)

Compared on 23 December 2026, in French, on production builds with example data: each screen beside its mockup of `docs/ui/screenshots`. Web and back-office at 1440 px, recipient page and driver app at 360 px. Checked: colours, fonts, logo, radii, components, order of the blocks, and whether everything can be read. A gap is major when it breaks the charter or hides something the person needs. Read by Claude on screenshots; GOFAST has not signed it.

**Result: one major gap, fixed (#504, #506). No other major gap.**

| # | Screen | Major gap | Minor gaps |
|---|---|---|---|
| 1 | Main, home | No | No locate button in the "Départ" field |
| 2 | W04 tracking | No | The date is written in full beside the time |
| 3 | W05 zones | No | No coverage map (#163); the served cities are listed |
| 4 | W11 order, sender | No | None |
| 5 | W14 order, service | No | No promo code (L2) |
| 6 | W18 sign-in | No | None |
| 7 | C01 client home | No | Side menu, not a top menu; the last deliveries are cards, not a table |
| 8 | C02 orders | No | Side menu; no export |
| 9 | C05 invoice | No | Side menu; the download button is white, orange in the mockup; no El Fatoora QR |
| 10 | P01 merchant home | No | Side menu |
| 11 | D1 recipient link | **Yes, fixed:** the arrival time, the number and the status were white on white | No logo at the top; no "Je ne serai pas là" (the spec wins) |
| 12 | A01 dashboard | No | Bars, not lines, for the orders per hour; no search or "Nouvelle commande" in the top bar |
| 13 | A02 orders | No | Same top bar; no labels button |
| 14 | A06 dispatch | No | Longer driver cards; the queue table scrolls sideways inside its card |
| 15 | A09 incidents | No | Two tabs, not one list with a side panel |
| 16 | A19 invoices | No | No totals above the list |
| 17 | A22 cash | No | None |
| 18 | AL04 missions | No | The logo bar is kept above "En service"; no "Gains" tab (L2) |
| 19 | AL09 delivery | No | No map; no call button |
| 20 | AL16 cash | No | The held amount is smaller than in the mockup |

Everywhere: no dark-mode button (L2), and the logo still reads FASTGO (GOFAST has not sent the new one).
