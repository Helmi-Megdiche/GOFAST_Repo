# Twenty screens against the charter (T34)

Compared on 23 December 2026, in French, on production builds with example data: each screen beside its mockup of `docs/ui/screenshots`. Web and back-office at 1440 px, recipient page and driver app at 360 px. T34 asks about the graphic charter: colours, fonts, logo, radii, components, and text that can be read. A gap is major when it breaks the charter. Content of the mockup that is not on the screen is listed too, because it is not a charter gap and would be lost otherwise. Read by Claude on screenshots; GOFAST has not signed it.

**Result: one major gap, fixed (#504, #506). The content gap that weighed most, A19 without customer name and due date, is closed by RA17.**

| # | Screen | Major gap | Smaller gaps and missing content |
|---|---|---|---|
| 1 | Main, home | No | No locate button in the "Départ" field |
| 2 | W04 tracking | No | The date is written in full beside the time |
| 3 | W05 zones | No | The coverage map draws the délégations without streets (#163); the list under it is ours |
| 4 | W11 order, sender | No | None |
| 5 | W14 order, service | No | Added since by XA2 (CMD-10): the promo code field |
| 6 | W18 sign-in | No | None |
| 7 | C01 client home | No | Side menu, not a top menu; the last deliveries are cards, not a table |
| 8 | C02 orders | No | Side menu; no export |
| 9 | C05 invoice | No | Side menu; the download button is white, orange in the mockup; no El Fatoora QR |
| 10 | P01 merchant home | No | Side menu |
| 11 | D1 recipient link | **Yes, fixed:** the arrival time, the number and the status were white on white | No logo at the top; no "Je ne serai pas là" (the spec wins) |
| 12 | A01 dashboard | No | Longer page; bars, not lines, for the orders per hour; "À traiter maintenant" is a card with tiles, not an orange band; no "Voir la carte" |
| 13 | A02 orders | No | Added since by ZB1: "Sans livreur", and lists for the zone and the offer; by ZB7: the selection boxes and "Imprimer les étiquettes". No driver column |
| 14 | A06 dispatch | No | The queue table scrolls sideways inside its card at 1440 px; longer driver cards; no "Mode de secours" and no "attendent depuis plus de 10 min" warning. The map was blank in the test, which loads no tiles or drivers |
| 15 | A09 incidents | No | Two tabs, not one list with a side panel and its photo; the "Remises ratées" tab was not compared |
| 16 | A19 invoices | No | Added since by RA17: customer name, due date, overdue mark and filter, El Fatoora state, summary tiles, CSV export. Left out: "Relancer"; the automatic reminders of FIN-07 are sent by the worker and listed on A20 (XA1) |
| 17 | A22 cash | No | No export |
| 18 | AL04 missions | No | The logo bar is kept above "En service"; no "Gains" tab (L2) |
| 19 | AL09 delivery | No | No map; no call button. The example had no cash to collect, so the amount card was not compared |
| 20 | AL16 cash | No | The held amount is smaller than in the mockup |

Every back-office screen: no search and no "Nouvelle commande" in the top bar, no counters in the menu, the active entry is orange (white in the mockup), and the language is in the user menu. Everywhere: no dark-mode button (L2), and the logo still reads FASTGO (GOFAST has not sent the new one).
